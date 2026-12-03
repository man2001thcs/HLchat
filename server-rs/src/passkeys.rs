use crate::{
    State, auth,
    core::*,
    identity::{self, Grant},
    rate_limit, security,
};
use serde::Deserialize;
use serde_cbor_2::Value as Cbor;
use serde_json::{Value, json};
use std::time::Duration;
use webauthn_rs_core::{WebauthnCore, proto::*};

const ALGORITHMS: [COSEAlgorithm; 3] = [
    COSEAlgorithm::EDDSA,
    COSEAlgorithm::ES256,
    COSEAlgorithm::RS256,
];

fn config(app: &State) -> Result<(reqwest::Url, String)> {
    let url = reqwest::Url::parse(&app.config.public_url).map_err(|_| INTERNAL)?;
    let rp = url.host_str().ok_or(INTERNAL)?.to_owned();
    Ok((url, rp))
}

fn engine(app: &State) -> Result<WebauthnCore> {
    let (url, rp) = config(app)?;
    Ok(WebauthnCore::new_unsafe_experts_only(
        "HLchat",
        &rp,
        vec![url],
        Duration::from_secs(300),
        Some(false),
        Some(false),
    ))
}

pub async fn list(app: &State, user: &str) -> Result {
    let rows: Vec<Value> = sqlx::query_scalar(
        "SELECT to_jsonb(p) FROM (SELECT id,credential_id,created_at FROM chat_passkeys
        WHERE account_id=$1 ORDER BY created_at) p",
    )
    .bind(user)
    .fetch_all(&app.db)
    .await?;
    Ok(json!(rows))
}

pub async fn remove(app: &State, user: &str, id: &str, ip: &str) -> Result {
    let mut tx = app.db.begin().await?;
    if sqlx::query("DELETE FROM chat_passkeys WHERE account_id=$1 AND id=$2")
        .bind(user)
        .bind(id)
        .execute(&mut *tx)
        .await?
        .rows_affected()
        == 0
    {
        return Err(MISSING);
    }
    auth::event(&mut tx, Some(user), "passkey_removed", Some(ip), None).await?;
    tx.commit().await?;
    Ok(json!({"ok":true}))
}

pub async fn options(
    app: &State,
    purpose: &str,
    ip: &str,
    grant: Option<&Grant>,
    input: &Value,
) -> Result {
    let subject = grant.map_or(ip, |grant| grant.sub.as_str());
    rate_limit::reserve(app, format!("chat:passkey:options:{subject}"), 900, 30).await?;
    let (_, rp) = config(app)?;
    let credentials: Vec<String> = if let Some(grant) = grant {
        sqlx::query_scalar(
            "SELECT credential_id FROM chat_passkeys WHERE account_id=$1 ORDER BY created_at",
        )
        .bind(&grant.sub)
        .fetch_all(&app.db)
        .await?
    } else {
        Vec::new()
    };
    let credentials: Vec<_> = credentials
        .into_iter()
        .map(|id| json!({"id":id,"type":"public-key"}))
        .collect();
    let challenge = identity::random_token();
    let options = if purpose == "register" {
        let grant = grant.ok_or(AUTH)?;
        let fresh: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM chat_sessions WHERE id=$1 AND verified_at>now()-interval '5 minutes')")
            .bind(&grant.sid).fetch_one(&app.db).await?;
        if !fresh {
            security::confirm_password(app, grant, &input["password"]).await?;
        }
        json!({"challenge":challenge,"rp":{"name":"HLchat","id":rp},
            "user":{"id":identity::encode(&grant.sub),"name":grant.sub,"displayName":""},
            "pubKeyCredParams":ALGORITHMS.map(|alg|json!({"alg":alg as i32,"type":"public-key"})),
            "timeout":300000,"attestation":"none","excludeCredentials":credentials,
            "authenticatorSelection":{"residentKey":"required","requireResidentKey":true,"userVerification":"required"},
            "extensions":{"credProps":true}})
    } else {
        let mut options =
            json!({"challenge":challenge,"rpId":rp,"timeout":300000,"userVerification":"required"});
        if grant.is_some() {
            options["allowCredentials"] = json!(credentials);
        }
        options
    };
    let id = id();
    sqlx::query(
        "INSERT INTO chat_passkey_challenges(id,purpose,session_id,challenge) VALUES($1,$2,$3,$4)",
    )
    .bind(&id)
    .bind(purpose)
    .bind(grant.map(|g| &g.sid))
    .bind(challenge)
    .execute(&app.db)
    .await?;
    Ok(json!({"challengeId":id,"options":options}))
}

async fn take(app: &State, input: &Value, purpose: &str, grant: Option<&Grant>) -> Result<String> {
    sqlx::query_scalar(
        "DELETE FROM chat_passkey_challenges WHERE id=$1 AND purpose=$2
        AND session_id IS NOT DISTINCT FROM $3 AND expires_at>now() RETURNING challenge",
    )
    .bind(text(&input["challengeId"], 200, false)?)
    .bind(purpose)
    .bind(grant.map(|g| &g.sid))
    .fetch_optional(&app.db)
    .await?
    .ok_or(AUTH)
}

fn with_challenge<T: serde::Serialize + serde::de::DeserializeOwned>(
    state: T,
    challenge: &str,
) -> Result<T> {
    // Node persists the challenge itself. Recreate the WebAuthn state with that challenge.
    let mut state = serde_json::to_value(state).map_err(|_| INTERNAL)?;
    state["challenge"] = json!(challenge);
    serde_json::from_value(state).map_err(|_| INTERNAL)
}

fn cose_bytes(attestation: &[u8]) -> Result<Vec<u8>> {
    let object: Cbor = serde_cbor_2::from_slice(attestation).map_err(|_| AUTH)?;
    let Cbor::Map(mut fields) = object else {
        return Err(AUTH);
    };
    let Some(Cbor::Bytes(data)) = fields.remove(&Cbor::Text("authData".to_owned())) else {
        return Err(AUTH);
    };
    let length = data.get(53..55).ok_or(AUTH)?;
    let start = 55 + usize::from(u16::from_be_bytes([length[0], length[1]]));
    let key = data.get(start..).ok_or(AUTH)?;
    let mut parser = serde_cbor_2::Deserializer::from_slice(key);
    Cbor::deserialize(&mut parser).map_err(|_| AUTH)?;
    Ok(key[..parser.byte_offset()].to_vec())
}

pub async fn register(app: &State, grant: &Grant, input: &Value, ip: &str) -> Result {
    let challenge = take(app, input, "register", Some(grant)).await?;
    let response: RegisterPublicKeyCredential =
        serde_json::from_value(input["response"].clone()).map_err(|_| AUTH)?;
    if response.type_ != "public-key" || response.id != identity::encode(&response.raw_id) {
        return Err(AUTH);
    }
    let engine = engine(app)?;
    let builder = engine
        .new_challenge_register_builder(grant.sub.as_bytes(), &grant.sub, &grant.sub)
        .map_err(|_| AUTH)?
        .attestation(AttestationConveyancePreference::None)
        .user_verification_policy(UserVerificationPolicy::Required)
        .require_resident_key(true)
        .credential_algorithms(ALGORITHMS.to_vec());
    let (_, state) = engine
        .generate_challenge_register(builder)
        .map_err(|_| AUTH)?;
    let key = engine
        .register_credential(&response, &with_challenge(state, &challenge)?, None)
        .map_err(|_| AUTH)?;
    if response.raw_id.as_slice() != key.cred_id.as_slice() {
        return Err(AUTH);
    }
    let bytes = cose_bytes(&response.response.attestation_object)?;
    let mut tx = app.db.begin().await?;
    if sqlx::query(
        "INSERT INTO chat_passkeys(id,account_id,credential_id,public_key,sign_count)
        VALUES($1,$2,$3,$4,$5) ON CONFLICT(credential_id) DO NOTHING",
    )
    .bind(id())
    .bind(&grant.sub)
    .bind(response.id)
    .bind(bytes)
    .bind(i64::from(key.counter))
    .execute(&mut *tx)
    .await?
    .rows_affected()
        == 0
    {
        return Err(INVALID);
    }
    auth::event(&mut tx, Some(&grant.sub), "passkey_added", Some(ip), None).await?;
    tx.commit().await?;
    Ok(json!({"ok":true}))
}

pub async fn authenticate(app: &State, input: &Value, ip: &str, grant: Option<&Grant>) -> Result {
    let rate_key = grant.map_or(ip, |g| g.sub.as_str());
    let attempt =
        rate_limit::reserve(app, format!("chat:passkey:verify:{rate_key}"), 900, 5).await?;
    let mut subject = grant.map(|g| g.sub.clone());
    let result = verify(app, input, ip, grant, &mut subject).await;
    if result.is_ok() {
        rate_limit::release(app, attempt).await;
    }
    if let Err(error) = result {
        if grant.is_none() {
            auth::event(
                &mut *app.db.acquire().await?,
                subject.as_deref(),
                "login_failure",
                Some(ip),
                auth::label(input).as_deref(),
            )
            .await?;
        } else if error == AUTH {
            return Err(security::BAD_PASSWORD);
        }
    }
    result
}

async fn verify(
    app: &State,
    input: &Value,
    ip: &str,
    grant: Option<&Grant>,
    subject: &mut Option<String>,
) -> Result {
    let challenge = take(
        app,
        input,
        if grant.is_some() { "unlock" } else { "login" },
        grant,
    )
    .await?;
    let response: PublicKeyCredential =
        serde_json::from_value(input["response"].clone()).map_err(|_| AUTH)?;
    if response.type_ != "public-key"
        || response.id.len() > 2048
        || response.id != identity::encode(&response.raw_id)
    {
        return Err(AUTH);
    }
    let mut tx = app.db.begin().await?;
    let user: String =
        sqlx::query_scalar("SELECT account_id FROM chat_passkeys WHERE credential_id=$1")
            .bind(&response.id)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or(AUTH)?;
    if grant.is_some_and(|g| g.sub != user) {
        return Err(AUTH);
    }
    if response
        .get_user_unique_id()
        .is_some_and(|handle| handle != user.as_bytes())
    {
        return Err(AUTH);
    }
    *subject = Some(user.clone());
    let account: Value = sqlx::query_scalar(
        "SELECT jsonb_build_object('id',id,'role',role) FROM chat_accounts
        WHERE id=$1 AND status='active' FOR UPDATE",
    )
    .bind(&user)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(AUTH)?;
    let (id, bytes, counter): (String, Vec<u8>, i64) = sqlx::query_as(
        "SELECT id,public_key,sign_count FROM chat_passkeys
        WHERE credential_id=$1 AND account_id=$2 FOR UPDATE",
    )
    .bind(&response.id)
    .bind(&user)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(AUTH)?;
    let cose: Cbor = serde_cbor_2::from_slice(&bytes).map_err(|_| AUTH)?;
    let flags = *response.response.authenticator_data.get(32).ok_or(AUTH)?;
    let credential = Credential {
        cred_id: response.raw_id.as_slice().to_vec().into(),
        cred: COSEKey::try_from(&cose).map_err(|_| AUTH)?,
        counter: counter.try_into().map_err(|_| AUTH)?,
        transports: None,
        user_verified: true,
        backup_eligible: flags & 0x08 != 0,
        backup_state: false,
        registration_policy: UserVerificationPolicy::Required,
        extensions: RegisteredExtensions::none(),
        attestation: ParsedAttestation {
            data: ParsedAttestationData::None,
            metadata: AttestationMetadata::None,
        },
        attestation_format: AttestationFormat::None,
    };
    let engine = engine(app)?;
    let builder = engine
        .new_challenge_authenticate_builder(
            vec![credential],
            Some(UserVerificationPolicy::Required),
        )
        .map_err(|_| AUTH)?;
    let (_, state) = engine
        .generate_challenge_authenticate(builder)
        .map_err(|_| AUTH)?;
    let result = engine
        .authenticate_credential(&response, &with_challenge(state, &challenge)?)
        .map_err(|_| AUTH)?;
    sqlx::query("UPDATE chat_passkeys SET sign_count=$2 WHERE id=$1")
        .bind(id)
        .bind(i64::from(result.counter()))
        .execute(&mut *tx)
        .await?;
    let result = if let Some(grant) = grant {
        if sqlx::query("UPDATE chat_sessions SET locked_at=NULL,verified_at=now() WHERE id=$1 AND account_id=$2
            AND revoked_at IS NULL AND expires_at>now() AND locked_at IS NOT NULL")
            .bind(&grant.sid).bind(&user).execute(&mut *tx).await?.rows_affected()==0 {return Err(AUTH);}
        Ok(json!({"ok":true}))
    } else {
        match auth::authorize_device(&mut tx, &user, ip, input).await {
            Ok(device) => {
                auth::create_session(
                    app,
                    &mut tx,
                    &account,
                    ip,
                    auth::label(input).as_deref(),
                    device.as_deref(),
                    false,
                )
                .await
            }
            Err(error) if error == auth::DEVICE_PENDING || error == auth::IP_DENIED => Err(error),
            Err(error) => return Err(error),
        }
    };
    if result.is_ok() || matches!(result, Err(auth::DEVICE_PENDING | auth::IP_DENIED)) {
        tx.commit().await?;
    }
    result
}
