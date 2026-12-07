use crate::{State, auth, config::read, core::*, files, identity, realtime};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use p256::ecdsa::{Signature, VerifyingKey, signature::Verifier};
use serde_json::Value;
use sqlx::PgConnection;
use std::time::{Duration, Instant};

pub struct Jwks {
    keys: Vec<Value>,
    loaded: Instant,
}

pub fn client(timeout: u64) -> reqwest::ClientBuilder {
    reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(timeout))
}

fn parts(token: &str) -> Result<(&str, Value, Value, Signature)> {
    if token.len() > 8192 {
        return Err(AUTH);
    }
    let (input, signature) = token.rsplit_once('.').ok_or(AUTH)?;
    let (header, claims) = input.split_once('.').ok_or(AUTH)?;
    let decode = |s| -> Result<Value> {
        serde_json::from_slice(&B64.decode(s).map_err(|_| AUTH)?).map_err(|_| AUTH)
    };
    let signature =
        Signature::from_slice(&B64.decode(signature).map_err(|_| AUTH)?).map_err(|_| AUTH)?;
    Ok((input, decode(header)?, decode(claims)?, signature))
}

fn verify(token: &str, keys: &[Value], issuer: &str, nonce: &str, now: i64) -> Result {
    let (input, header, claims, signature) = parts(token)?;
    let kid = header["kid"].as_str().ok_or(AUTH)?;
    let key = keys
        .iter()
        .find(|key| key["kid"] == kid && key["kty"] == "EC" && key["crv"] == "P-256")
        .ok_or(AUTH)?;
    if header["alg"] != "ES256"
        || issuer.is_empty()
        || claims["iss"] != issuer
        || claims["aud"] != "npc-chat"
        || claims["nonce"] != nonce
        || claims["exp"]
            .as_f64()
            .is_none_or(|exp| exp.fract() != 0.0 || exp <= now as f64)
        || claims["sub"].as_str().is_none_or(str::is_empty)
        || !claims["name"].is_string()
        || !matches!(claims["status"].as_str(), Some("active" | "inactive"))
        || !claims["is_admin"].is_boolean()
    {
        return Err(AUTH);
    }
    let mut point = vec![4];
    for field in ["x", "y"] {
        let coord = B64
            .decode(key[field].as_str().ok_or(AUTH)?)
            .map_err(|_| AUTH)?;
        if coord.len() != 32 {
            return Err(AUTH);
        }
        point.extend(coord);
    }
    VerifyingKey::from_sec1_bytes(&point)
        .map_err(|_| AUTH)?
        .verify(input.as_bytes(), &signature)
        .map_err(|_| AUTH)?;
    Ok(claims)
}

pub(crate) async fn insert_erp_account(
    db: &mut PgConnection,
    erp: &str,
    name: &str,
    department_key: Option<&str>,
    department_name: Option<&str>,
    role: &str,
    status: &str,
) -> Result<Option<Value>> {
    Ok(sqlx::query_scalar(
        "INSERT INTO chat_accounts
        (id,erp_user_id,display_name,department_key,department_name,role,status,lock_source,profile_source)
        VALUES($1,$2,$3,$4,$5,$6,$7,CASE WHEN $7='locked' THEN 'erp' END,'erp')
        ON CONFLICT(erp_user_id) DO NOTHING
        RETURNING to_jsonb(chat_accounts)",
    )
    .bind(id())
    .bind(erp)
    .bind(name)
    .bind(department_key)
    .bind(department_name)
    .bind(role)
    .bind(status)
    .fetch_optional(db)
    .await?)
}

pub(crate) async fn prepare_erp_profile(
    app: &State,
    db: &mut PgConnection,
    erp: &str,
    profile: &Value,
) -> Result<files::ErpAvatar> {
    // Serialize imports per ERP account before taking the shared department lock.
    sqlx::query("SELECT pg_advisory_xact_lock(480203,hashtext($1))")
        .bind(erp)
        .execute(&mut *db)
        .await?;
    let avatar = files::fetch_erp_avatar(app, db, erp, profile).await?;
    sqlx::query("SELECT pg_advisory_xact_lock(480200,2)")
        .execute(db)
        .await?;
    Ok(avatar)
}

pub async fn sync_department(
    keys: &crate::crypto_store::KeyRing,
    db: &mut PgConnection,
    user: &str,
    key: Option<&str>,
    name: Option<&str>,
) -> Result<Vec<String>> {
    let mut changed: Vec<String> = sqlx::query_scalar(
        "UPDATE chat_members m SET left_at=now() FROM chat_conversations c
        WHERE m.conversation_id=c.id AND m.user_id=$1 AND m.left_at IS NULL AND c.kind='department'
        AND c.department_key IS DISTINCT FROM $2 RETURNING c.id",
    )
    .bind(user)
    .bind(key)
    .fetch_all(&mut *db)
    .await?;
    for conv in &changed {
        department_message(keys, db, conv, user, false).await?;
    }
    if let Some(key) = key {
        let (conv, seq): (String, i64) = sqlx::query_as("INSERT INTO chat_conversations(id,kind,title,department_key)
            VALUES($1,'department',$2,$3) ON CONFLICT(department_key) DO UPDATE SET title=EXCLUDED.title RETURNING id,max_seq")
            .bind(id()).bind(name.filter(|s| !s.is_empty()).unwrap_or(key)).bind(key).fetch_one(&mut *db).await?;
        if sqlx::query("INSERT INTO chat_members(conversation_id,user_id,last_read_seq) VALUES($1,$2,$3)
            ON CONFLICT(conversation_id,user_id) DO UPDATE SET left_at=NULL,joined_at=now(),last_read_seq=EXCLUDED.last_read_seq
            WHERE chat_members.left_at IS NOT NULL").bind(&conv).bind(user).bind(seq).execute(&mut *db).await?.rows_affected() > 0 {
            department_message(keys, db, &conv, user, true).await?;
            changed.push(conv);
        }
    }
    Ok(changed)
}

async fn department_message(
    keys: &crate::crypto_store::KeyRing,
    db: &mut PgConnection,
    conv: &str,
    user: &str,
    added: bool,
) -> Result<()> {
    let suffix = if added {
        " đã tham gia bộ phận"
    } else {
        " đã rời bộ phận"
    };
    let name: String = sqlx::query_scalar("SELECT display_name FROM chat_accounts WHERE id=$1")
        .bind(user)
        .fetch_one(&mut *db)
        .await?;
    let mut body: String = name.chars().take(4000 - suffix.chars().count()).collect();
    body.push_str(suffix);
    let message = id();
    sqlx::query("WITH seq AS (UPDATE chat_conversations SET max_seq=max_seq+1 WHERE id=$2 RETURNING max_seq)
        INSERT INTO chat_messages(id,conversation_id,seq,kind,body,search,search_v,created_at,has_link)
        SELECT $1,$2,max_seq,'system',$3,to_tsvector('simple',$4),3,clock_timestamp(),$5 FROM seq")
        .bind(&message).bind(conv).bind(keys.encrypt(crate::crypto_store::BODY, &body)?)
        .bind(keys.vector(&body, &[])).bind(crate::crypto_store::has_link(&body)).execute(&mut *db).await?;
    crate::db::last_message(db, &message).await
}

pub async fn login(app: &State, input: &Value, ip: &str) -> Result {
    let code = input["code"]
        .as_str()
        .filter(|s| {
            s.len() == 43
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
        })
        .ok_or(AUTH)?;
    let pkce = |v: &Value| {
        v.as_str().is_some_and(|s| {
            (43..=128).contains(&s.len())
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._~-".contains(&b))
        })
    };
    if app.config.issuer.is_empty() || !pkce(&input["code_verifier"]) || !pkce(&input["nonce"]) {
        return Err(AUTH);
    }
    let redirect = input["redirect_uri"]
        .as_str()
        .filter(|s| s.encode_utf16().count() <= 2048)
        .ok_or(AUTH)?;
    let issuer = &app.config.issuer;
    let client = client(8).build().map_err(|_| INTERNAL)?;
    let form = serde_urlencoded::to_string([
        ("grant_type", "authorization_code"),
        ("client_id", "npc-chat"),
        ("code", code),
        (
            "code_verifier",
            input["code_verifier"].as_str().ok_or(AUTH)?,
        ),
        ("redirect_uri", redirect),
    ])
    .map_err(|_| INTERNAL)?;
    let response = client
        // Trên VM, gọi ERP qua mạng nội bộ (ERP_OAUTH_TOKEN_URL); `issuer` chỉ dùng để kiểm claim `iss`.
        .post(read("ERP_OAUTH_TOKEN_URL").unwrap_or_else(|| format!("{issuer}/api/oauth/token")))
        .header("Content-Type", "application/x-www-form-urlencoded")
        .body(form)
        .send()
        .await
        .map_err(|_| INTERNAL)?;
    if !response.status().is_success() {
        return Err(AUTH);
    }
    let response: Value = response.json().await.map_err(|_| INTERNAL)?;
    let token = response["id_token"].as_str().ok_or(AUTH)?;
    let (_, header, _, _) = parts(token)?;
    let claims = {
        let mut jwks = app.jwks.lock().await;
        if jwks.as_ref().is_none_or(|j| {
            j.loaded.elapsed() >= Duration::from_secs(3600)
                || (j.loaded.elapsed() > Duration::from_secs(10)
                    && !j.keys.iter().any(|k| k["kid"] == header["kid"]))
        }) {
            let response = client
                .get(
                    read("ERP_OAUTH_JWKS_URL")
                        .unwrap_or_else(|| format!("{issuer}/api/oauth/jwks")),
                )
                .send()
                .await
                .map_err(|_| INTERNAL)?;
            if !response.status().is_success() {
                return Err(AUTH);
            }
            let value: Value = response.json().await.map_err(|_| INTERNAL)?;
            *jwks = Some(Jwks {
                keys: value["keys"].as_array().ok_or(AUTH)?.clone(),
                loaded: Instant::now(),
            });
        }
        verify(
            token,
            &jwks.as_ref().ok_or(AUTH)?.keys,
            issuer,
            input["nonce"].as_str().ok_or(AUTH)?,
            chrono::Utc::now().timestamp(),
        )?
    };
    let mut profile = response["profile"].as_object().cloned().unwrap_or_default();
    if !profile.contains_key("job_title")
        && let Some(title) = claims.get("job_title")
    {
        profile.insert("job_title".into(), title.clone());
    }
    let profile = Value::Object(profile);
    let nonempty = |key: &str| claims[key].as_str().filter(|s| !s.is_empty());
    let erp = nonempty("sub").ok_or(AUTH)?;
    let name = claims["name"].as_str().ok_or(AUTH)?;
    let department_key = nonempty("department_key");
    let department_name = nonempty("department_name");
    let role = if claims["is_admin"] == true {
        "admin"
    } else {
        "member"
    };
    let locked = claims["status"] == "inactive";
    let status = if locked { "locked" } else { "active" };
    let mut tx = app.db.begin().await?;
    let avatar = prepare_erp_profile(app, &mut tx, erp, &profile).await?;
    let account = match insert_erp_account(
        &mut tx,
        erp,
        name,
        department_key,
        department_name,
        role,
        status,
    )
    .await?
    {
        Some(account) => account,
        None => {
            sqlx::query_scalar(
                "UPDATE chat_accounts SET display_name=$2,department_key=$3,
            department_name=$4,role=$5,
            status=CASE WHEN $6 THEN 'locked' ELSE status END,
            lock_source=CASE WHEN $6 AND status<>'locked' THEN 'erp' ELSE lock_source END
            WHERE erp_user_id=$1 RETURNING to_jsonb(chat_accounts)",
            )
            .bind(erp)
            .bind(name)
            .bind(department_key)
            .bind(department_name)
            .bind(role)
            .bind(locked)
            .fetch_one(&mut *tx)
            .await?
        }
    };
    let user = account["id"].as_str().ok_or(INTERNAL)?;
    let locked = account["status"] == "locked";
    if locked {
        auth::revoke(&mut tx, user, None, None, None).await?;
    } else if account["phone"].is_null()
        && let Some(phone) = identity::phone(&claims["phone_number"])
    {
        sqlx::query("SAVEPOINT phone_claim")
            .execute(&mut *tx)
            .await?;
        if let Err(err) =
            sqlx::query("UPDATE chat_accounts SET phone=$2,phone_verified_at=now() WHERE id=$1")
                .bind(user)
                .bind(phone)
                .execute(&mut *tx)
                .await
        {
            if !err
                .as_database_error()
                .is_some_and(|e| e.is_unique_violation())
            {
                return Err(err.into());
            }
            sqlx::query("ROLLBACK TO SAVEPOINT phone_claim")
                .execute(&mut *tx)
                .await?;
        }
        sqlx::query("RELEASE SAVEPOINT phone_claim")
            .execute(&mut *tx)
            .await?;
    }
    let changed = sync_department(
        &app.config.keys,
        &mut tx,
        user,
        if locked {
            None
        } else {
            account["department_key"].as_str()
        },
        account["department_name"].as_str(),
    )
    .await?;
    let result = if locked {
        Err(AUTH)
    } else {
        Ok(auth::create_session(
            app,
            &mut tx,
            &account,
            ip,
            auth::label(input).as_deref(),
            None,
            true,
        )
        .await?)
    };
    files::commit_erp_profile(app, tx, &account, &profile, avatar).await?;
    for conv in changed {
        crate::service::notify(app, &conv, "chat").await;
    }
    if locked {
        realtime::revoke(app, user, None, None);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use p256::ecdsa::{SigningKey, signature::Signer};
    use serde_json::json;

    #[test]
    fn verifies_jwk_and_checks_context() {
        let key = SigningKey::random(&mut p256::elliptic_curve::rand_core::OsRng);
        let point = key.verifying_key().to_encoded_point(false);
        let jwk = json!({"kid":"test","kty":"EC","crv":"P-256","x":B64.encode(point.x().unwrap()),"y":B64.encode(point.y().unwrap())});
        let header = json!({"kid":"test","alg":"ES256"});
        let claims = json!({"iss":"issuer","aud":"npc-chat","nonce":"nonce","exp":100,"sub":"id","name":"Name","status":"active","is_admin":false});
        let input = format!(
            "{}.{}",
            B64.encode(header.to_string()),
            B64.encode(claims.to_string())
        );
        let sig: Signature = key.sign(input.as_bytes());
        let token = format!("{input}.{}", B64.encode(sig.to_bytes()));
        assert_eq!(
            verify(&token, std::slice::from_ref(&jwk), "issuer", "nonce", 99).unwrap(),
            claims
        );
        assert!(verify(&token, std::slice::from_ref(&jwk), "issuer", "wrong", 99).is_err());
        assert!(verify(&token, std::slice::from_ref(&jwk), "issuer", "nonce", 100).is_err());
        let other = SigningKey::random(&mut p256::elliptic_curve::rand_core::OsRng);
        let forged: Signature = other.sign(input.as_bytes());
        let forged = format!("{input}.{}", B64.encode(forged.to_bytes()));
        assert!(verify(&forged, std::slice::from_ref(&jwk), "issuer", "nonce", 99).is_err());
        assert!(verify(&token, &[], "issuer", "nonce", 99).is_err());
    }
}
