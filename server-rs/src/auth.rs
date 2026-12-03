use crate::{
    State,
    core::*,
    files,
    identity::{self, Grant},
    password, rate_limit, realtime,
};
use serde_json::{Value, json};
use sqlx::PgConnection;

const PUBLIC: &str = "id,phone,pending_phone,phone_verified_at,phone_callable,display_name,avatar_key,department_key,department_name,profile_source,job_title,role,status,erp_user_id,last_seen_at,(password_hash IS NOT NULL) AS has_password";

pub async fn authenticate(app: &State, token: &str, ip: &str) -> Result<Grant> {
    authenticate_session(app, token, ip, false).await
}

pub async fn authenticate_session(
    app: &State,
    token: &str,
    ip: &str,
    allow_locked: bool,
) -> Result<Grant> {
    let mut grant = identity::verify(&app.config.secret, token).ok_or(AUTH)?;
    let row: Value = sqlx::query_scalar("SELECT jsonb_build_object('role',a.role,'locked',s.locked_at IS NOT NULL,
        'policy',CASE WHEN s.erp_login THEN '[]'::jsonb ELSE c.ip_policy END,
        'approval',NOT s.erp_login AND c.device_approval AND d.status IS DISTINCT FROM 'trusted')
        FROM chat_sessions s JOIN chat_accounts a ON a.id=s.account_id
        LEFT JOIN chat_trusted_devices d ON d.id=s.device_id CROSS JOIN chat_settings c
        WHERE c.id='default' AND s.id=$1 AND a.id=$2 AND a.status='active' AND s.revoked_at IS NULL AND s.expires_at>now()")
        .bind(&grant.sid).bind(&grant.sub).fetch_optional(&app.db).await?.ok_or(AUTH)?;
    check_ip(&row["policy"], ip)?;
    if row["approval"] == true {
        return Err(ChatError("CHAT_DEVICE_PENDING", 403));
    }
    if row["locked"] == true && !allow_locked {
        return Err(ChatError("CHAT_SCREEN_LOCKED", 423));
    }
    grant.role = row["role"].as_str().ok_or(INTERNAL)?.to_owned();
    Ok(grant)
}

fn refresh_token(sid: &str) -> String {
    format!("{sid}.{}", identity::random_token())
}
fn session(app: &State, account: &Value, sid: &str, refresh: &str) -> Result {
    let user = account["id"].as_str().ok_or(INTERNAL)?;
    let role = account["role"].as_str().ok_or(INTERNAL)?;
    Ok(
        json!({"accountId":user,"accessToken":identity::access(&app.config.secret,user,role,sid),"refreshToken":refresh}),
    )
}
pub(crate) const IP_DENIED: ChatError = ChatError("CHAT_IP_DENIED", 403);
pub(crate) const DEVICE_PENDING: ChatError = ChatError("CHAT_DEVICE_PENDING", 403);

pub(crate) fn check_ip(policy: &Value, ip: &str) -> Result<()> {
    let ranges = policy.as_array().ok_or(INTERNAL)?;
    if ranges.is_empty() {
        return Ok(());
    }
    let address = ip.parse().map_err(|_| IP_DENIED)?;
    if !ranges
        .iter()
        .filter_map(Value::as_str)
        .any(|range| crate::config::in_network(address, range))
    {
        return Err(IP_DENIED);
    }
    Ok(())
}

pub fn label(input: &Value) -> Option<String> {
    use unicode_general_category::{GeneralCategory as Category, get_general_category};
    input["deviceLabel"].as_str().map(|raw| {
        let mut length = 0;
        raw.chars()
            .filter(|&c| {
                !matches!(
                    get_general_category(c),
                    Category::Control
                        | Category::Format
                        | Category::PrivateUse
                        | Category::Surrogate
                        | Category::Unassigned
                )
            })
            .take_while(|c| {
                length += c.len_utf16();
                length <= 160
            })
            .collect()
    })
}

fn device_hash(value: &Value) -> Option<String> {
    value
        .as_str()
        .filter(|key| {
            key.len() == 43
                && key
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        })
        .map(identity::digest)
}

fn device_allowed(status: &str, approval: bool) -> bool {
    status != "revoked" && (!approval || status == "trusted")
}

pub(crate) async fn authorize_device(
    db: &mut PgConnection,
    user: &str,
    ip: &str,
    input: &Value,
) -> Result<Option<String>> {
    let (policy, approval): (Value, bool) = sqlx::query_as(
        "SELECT ip_policy,device_approval FROM chat_settings WHERE id='default' FOR SHARE",
    )
    .fetch_one(&mut *db)
    .await?;
    check_ip(&policy, ip)?;
    let Some(digest) = device_hash(&input["deviceKey"]) else {
        return if approval {
            Err(DEVICE_PENDING)
        } else {
            Ok(None)
        };
    };
    let registered: Option<(String, String)> = sqlx::query_as(
        "INSERT INTO chat_trusted_devices(id,account_id,device_hash,status,device_label)
        VALUES($1,$2,$3,$4,$5) ON CONFLICT(account_id,device_hash) DO NOTHING RETURNING id,status",
    )
    .bind(id())
    .bind(user)
    .bind(&digest)
    .bind(if approval { "pending" } else { "trusted" })
    .bind(label(input))
    .fetch_optional(&mut *db)
    .await?;
    let (id, status) = if let Some(registered) = registered {
        event(
            db,
            Some(user),
            "new_device",
            Some(ip),
            label(input).as_deref(),
        )
        .await?;
        registered
    } else {
        sqlx::query_as(
            "SELECT id,status FROM chat_trusted_devices WHERE account_id=$1 AND device_hash=$2",
        )
        .bind(user)
        .bind(digest)
        .fetch_one(db)
        .await?
    };
    if !device_allowed(&status, approval) {
        return Err(DEVICE_PENDING);
    }
    Ok(Some(id))
}
pub(crate) async fn event(
    db: &mut PgConnection,
    account: Option<&str>,
    kind: &str,
    ip: Option<&str>,
    label: Option<&str>,
) -> Result<()> {
    sqlx::query(
        "INSERT INTO chat_auth_events(account_id,event,ip,device_label) VALUES($1,$2,$3,$4)",
    )
    .bind(account)
    .bind(kind)
    .bind(ip.filter(|s| s.parse::<std::net::IpAddr>().is_ok()))
    .bind(label)
    .execute(db)
    .await?;
    Ok(())
}
pub async fn revoke(
    db: &mut PgConnection,
    user: &str,
    sid: Option<&str>,
    except: Option<&str>,
    ip: Option<&str>,
) -> Result<()> {
    let count = sqlx::query(
        "UPDATE chat_sessions SET revoked_at=now() WHERE account_id=$1 AND revoked_at IS NULL
        AND ($2::text IS NULL OR id=$2) AND ($3::text IS NULL OR id<>$3)",
    )
    .bind(user)
    .bind(sid)
    .bind(except)
    .execute(&mut *db)
    .await?
    .rows_affected();
    if count > 0 {
        sqlx::query(
            "DELETE FROM chat_push_subscriptions p USING chat_sessions s
            WHERE p.session_id=s.id AND s.account_id=$1 AND s.revoked_at IS NOT NULL",
        )
        .bind(user)
        .execute(&mut *db)
        .await?;
        event(db, Some(user), "session_revoked", ip, None).await?;
    }
    Ok(())
}

pub async fn create_session(
    app: &State,
    db: &mut PgConnection,
    account: &Value,
    ip: &str,
    label: Option<&str>,
    device: Option<&str>,
    oauth: bool,
) -> Result {
    let user = account["id"].as_str().ok_or(INTERNAL)?;
    let sid = id();
    let refresh = refresh_token(&sid);
    sqlx::query("INSERT INTO chat_sessions(id,account_id,refresh_hash,device_label,expires_at,verified_at,device_id,erp_login)
        VALUES($1,$2,$3,$4,now()+interval '30 days',CASE WHEN NOT $6 THEN now() END,$5,$6)")
        .bind(&sid).bind(user).bind(identity::digest(&refresh)).bind(label).bind(device).bind(oauth).execute(&mut *db).await?;
    if !ip.is_empty()
        && !sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS(SELECT 1 FROM chat_auth_events
        WHERE account_id=$1 AND ip=$2 AND event='login_success')",
        )
        .bind(user)
        .bind(ip)
        .fetch_one(&mut *db)
        .await?
    {
        event(db, Some(user), "new_ip", Some(ip), label).await?;
    }
    event(db, Some(user), "login_success", Some(ip), label).await?;
    sqlx::query("UPDATE chat_accounts SET last_seen_at=now() WHERE id=$1")
        .bind(user)
        .execute(db)
        .await?;
    session(app, account, &sid, &refresh)
}

fn code_hash(app: &State, phone: &str, code: &str) -> String {
    identity::mac(&app.config.secret, &json!([phone, code]).to_string())
}

pub async fn phone_login(app: &State, input: &Value, ip: &str, activate: bool) -> Result {
    let phone = identity::phone(&input["phone"]);
    let number = identity::digest(phone.as_deref().unwrap_or(""));
    let source = identity::digest(if ip.parse::<std::net::IpAddr>().is_ok() {
        ip
    } else {
        ""
    });
    let mut reservations = Vec::new();
    for (key, seconds, limit) in [
        (format!("phone:{number}"), 3600, 15),
        (format!("phone:{number}"), 900, 5),
        (format!("ip:{source}"), 3600, 60),
        (format!("ip:{source}"), 900, 20),
        (format!("pair:{number}:{source}"), 900, 5),
    ] {
        match rate_limit::reserve(
            app,
            format!("chat:auth:{}:{key}", seconds * 1000),
            seconds,
            limit,
        )
        .await
        {
            Ok(reservation) => reservations.push(reservation),
            Err(error) => {
                for reservation in reservations {
                    rate_limit::release(app, reservation).await;
                }
                event(
                    &mut *app.db.acquire().await?,
                    None,
                    "login_failure",
                    Some(ip),
                    label(input).as_deref(),
                )
                .await?;
                return Err(error);
            }
        }
    }
    if app.config.turnstile {
        let mut challenge_required = false;
        for key in [
            format!("chat:auth:captcha:{number}"),
            format!("chat:auth:captcha:ip:{source}"),
        ] {
            match rate_limit::reserve(app, key, 900, 3).await {
                Ok(reservation) => reservations.push(reservation),
                Err(_) => challenge_required = true,
            }
        }
        if challenge_required {
            let token = crate::security::turnstile_token(&input["turnstileToken"]);
            let mut failure = Some(ChatError("CHAT_CAPTCHA_REQUIRED", 403));
            if let Some(token) = token {
                match rate_limit::reserve(app, format!("chat:auth:siteverify:{source}"), 60, 20)
                    .await
                {
                    Err(error) => failure = Some(error),
                    Ok(_) => {
                        if crate::security::verify_turnstile(&app.config.public_url, token, ip)
                            .await
                        {
                            failure = None;
                        }
                    }
                }
            }
            if let Some(error) = failure {
                for reservation in reservations {
                    rate_limit::release(app, reservation).await;
                }
                event(
                    &mut *app.db.acquire().await?,
                    None,
                    "login_failure",
                    Some(ip),
                    label(input).as_deref(),
                )
                .await?;
                return Err(error);
            }
        }
    }
    let mut subject = None;
    let result = phone_attempt(app, input, ip, activate, phone.as_deref(), &mut subject).await;
    if result != Err(AUTH) {
        for reservation in reservations {
            rate_limit::release(app, reservation).await;
        }
    }
    if result.is_err() {
        event(
            &mut *app.db.acquire().await?,
            subject.as_deref(),
            "login_failure",
            Some(ip),
            label(input).as_deref(),
        )
        .await?;
    }
    result
}

async fn phone_attempt(
    app: &State,
    input: &Value,
    ip: &str,
    activate: bool,
    phone: Option<&str>,
    subject: &mut Option<String>,
) -> Result {
    let candidate: Option<Value> =
        sqlx::query_scalar("SELECT to_jsonb(a) FROM chat_accounts a WHERE phone=$1")
            .bind(phone)
            .fetch_optional(&app.db)
            .await?;
    let stored = candidate
        .as_ref()
        .and_then(|a| a["password_hash"].as_str())
        .filter(|hash| !hash.is_empty());
    let activation = if activate {
        let password = password::new_password(&input["password"], phone)?;
        let code = input["code"]
            .as_str()
            .map(str::trim)
            .filter(|s| s.len() == 8 && s.bytes().all(|b| b.is_ascii_alphanumeric()))
            .ok_or(AUTH)?;
        Some((
            password,
            code_hash(app, phone.ok_or(AUTH)?, &code.to_ascii_uppercase()),
        ))
    } else {
        let dummy = app
            .dummy_password_hash
            .get_or_try_init(|| async { password::hash(&identity::random_token()).await })
            .await?;
        *subject = candidate
            .as_ref()
            .and_then(|a| a["id"].as_str())
            .map(str::to_owned);
        if !password::verify(
            stored.or(Some(dummy)),
            password::attempt(&input["password"]),
        )
        .await?
            || stored.is_none()
        {
            return Err(AUTH);
        }
        None
    };
    let candidate = candidate.as_ref().ok_or(AUTH)?;
    let user = candidate["id"].as_str().ok_or(INTERNAL)?;
    let mut db = app.db.begin().await?;
    let account: Value = sqlx::query_scalar(
        "SELECT to_jsonb(a) FROM chat_accounts a WHERE id=$1 AND status='active' FOR UPDATE",
    )
    .bind(user)
    .fetch_optional(&mut *db)
    .await?
    .ok_or(AUTH)?;
    if account["phone"] != candidate["phone"]
        || (!activate && account["password_hash"] != candidate["password_hash"])
    {
        return Err(AUTH);
    }
    *subject = Some(user.to_owned());
    let code = if let Some((_, ref digest)) = activation {
        let purpose = if account["password_hash"].as_str().is_none_or(str::is_empty) {
            "activate"
        } else {
            "reset"
        };
        let code: String = sqlx::query_scalar(
            "SELECT id FROM chat_activation_codes WHERE account_id=$1 AND code_hash=$2
            AND expires_at>now() AND used_at IS NULL AND purpose=$3
            AND NOT (SELECT sms_otp_enabled FROM chat_settings WHERE id='default') FOR UPDATE",
        )
        .bind(user)
        .bind(digest)
        .bind(purpose)
        .fetch_optional(&mut *db)
        .await?
        .ok_or(AUTH)?;
        Some(code)
    } else {
        None
    };
    let device = match authorize_device(&mut db, user, ip, input).await {
        Ok(device) => device,
        Err(error) if error == DEVICE_PENDING || error == IP_DENIED => {
            db.commit().await?;
            return Err(error);
        }
        Err(error) => return Err(error),
    };
    if let Some((password, _)) = activation {
        sqlx::query("UPDATE chat_activation_codes SET used_at=now() WHERE id=$1")
            .bind(code)
            .execute(&mut *db)
            .await?;
        revoke(&mut db, user, None, None, Some(ip)).await?;
        sqlx::query(
            "UPDATE chat_accounts SET password_hash=$2,phone_verified_at=now() WHERE id=$1",
        )
        .bind(user)
        .bind(password::hash(password).await?)
        .execute(&mut *db)
        .await?;
        event(
            &mut db,
            Some(user),
            "password_changed",
            Some(ip),
            label(input).as_deref(),
        )
        .await?;
    }
    let result = create_session(
        app,
        &mut db,
        &account,
        ip,
        label(input).as_deref(),
        device.as_deref(),
        false,
    )
    .await?;
    db.commit().await?;
    if activate {
        realtime::revoke(
            app,
            user,
            None,
            result["refreshToken"]
                .as_str()
                .and_then(|s| s.split_once('.'))
                .map(|(sid, _)| sid),
        );
    }
    Ok(result)
}

pub async fn refresh(app: &State, input: &Value, logout: bool, ip: &str) -> Result {
    let token = input["refreshToken"].as_str().ok_or(AUTH)?;
    let (sid, random) = token.split_once('.').ok_or(AUTH)?;
    if sid.len() != 36
        || random.len() != 43
        || !sid
            .bytes()
            .chain(random.bytes())
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
    {
        return Err(AUTH);
    }
    let digest = identity::digest(token);
    let mut db = app.db.begin().await?;
    let account: Value = sqlx::query_scalar(
        "SELECT to_jsonb(a) FROM chat_accounts a JOIN chat_sessions s ON s.account_id=a.id
        WHERE s.id=$1 FOR UPDATE OF a",
    )
    .bind(sid)
    .fetch_optional(&mut *db)
    .await?
    .ok_or(AUTH)?;
    let (current, erp_login, device): (String, bool, Option<String>) = sqlx::query_as(
        "SELECT refresh_hash,erp_login,device_id FROM chat_sessions
        WHERE id=$1 AND revoked_at IS NULL AND expires_at>now() FOR UPDATE",
    )
    .bind(sid)
    .fetch_optional(&mut *db)
    .await?
    .ok_or(AUTH)?;
    let matches = identity::equal(&digest, &current);
    if !matches && !sqlx::query_scalar::<_,bool>("SELECT EXISTS(SELECT 1 FROM chat_used_refresh_tokens WHERE refresh_hash=$1 AND session_id=$2)")
        .bind(&digest).bind(sid).fetch_one(&mut *db).await? { return Err(AUTH); }
    if !matches || logout || account["status"] != "active" {
        let user = account["id"].as_str().ok_or(INTERNAL)?;
        revoke(&mut db, user, Some(sid), None, Some(ip)).await?;
        db.commit().await?;
        realtime::revoke(app, user, Some(sid), None);
        return if matches && logout {
            Ok(json!({"ok":true}))
        } else {
            Err(AUTH)
        };
    }
    if !erp_login {
        let (policy, approval): (Value, bool) = sqlx::query_as(
            "SELECT ip_policy,device_approval FROM chat_settings WHERE id='default'",
        )
        .fetch_one(&mut *db)
        .await?;
        check_ip(&policy, ip)?;
        if approval && !sqlx::query_scalar::<_,bool>("SELECT EXISTS(SELECT 1 FROM chat_trusted_devices WHERE id=$1 AND status='trusted')")
            .bind(device).fetch_one(&mut *db).await? { return Err(DEVICE_PENDING); }
    }
    sqlx::query("INSERT INTO chat_used_refresh_tokens(refresh_hash,session_id) VALUES($1,$2)")
        .bind(digest)
        .bind(sid)
        .execute(&mut *db)
        .await?;
    let refresh = refresh_token(sid);
    sqlx::query("UPDATE chat_sessions SET refresh_hash=$2 WHERE id=$1")
        .bind(sid)
        .bind(identity::digest(&refresh))
        .execute(&mut *db)
        .await?;
    db.commit().await?;
    session(app, &account, sid, &refresh)
}

pub async fn profile(app: &State, grant: &Grant) -> Result {
    let mut profile: Value = sqlx::query_scalar(&format!(
        "SELECT to_jsonb(p) FROM (SELECT {PUBLIC} FROM chat_accounts WHERE id=$1) p"
    ))
    .bind(&grant.sub)
    .fetch_one(&app.db)
    .await?;
    let sessions: Vec<Value> = sqlx::query_scalar("SELECT jsonb_build_object('id',id,'device_label',device_label,'expires_at',expires_at,'current',id=$2)
        FROM chat_sessions WHERE account_id=$1 AND revoked_at IS NULL AND expires_at>now() ORDER BY expires_at DESC")
        .bind(&grant.sub).bind(&grant.sid).fetch_all(&app.db).await?;
    profile["avatar_url"] = json!(files::avatar_link(
        app,
        &grant.sub,
        profile["avatar_key"].as_str()
    ));
    profile["sessions"] = json!(sessions);
    Ok(profile)
}

pub(crate) const ERP_MANAGED: ChatError = ChatError("ERP_MANAGED", 403);

pub async fn patch_profile(app: &State, grant: &Grant, input: &Value, ip: &str) -> Result {
    let user = &grant.sub;
    let mut db = app.db.begin().await?;
    let account: Value = sqlx::query_scalar(
        "SELECT to_jsonb(a) FROM chat_accounts a WHERE id=$1 AND status='active' FOR UPDATE",
    )
    .bind(user)
    .fetch_optional(&mut *db)
    .await?
    .ok_or(AUTH)?;
    if account["profile_source"] == "erp"
        && [
            "display_name",
            "avatar",
            "avatar_key",
            "avatar_url",
            "department",
            "department_key",
            "department_name",
            "job_title",
        ]
        .iter()
        .any(|key| input.get(key).is_some())
    {
        return Err(ERP_MANAGED);
    }
    let name = input
        .get("display_name")
        .map(|v| text(v, 200, false).map(str::trim))
        .transpose()?;
    let callable = input
        .get("phone_callable")
        .map(|v| v.as_bool().ok_or(INVALID))
        .transpose()?;
    let phone = input
        .get("phone")
        .map(|v| identity::phone(v).ok_or(INVALID))
        .transpose()?;
    let sid = input
        .get("revokeSessionId")
        .map(|v| text(v, 200, false))
        .transpose()?;
    let changed = input.get("newPassword").is_some();
    if changed {
        let password = password::new_password(&input["newPassword"], account["phone"].as_str())?;
        let reservation =
            rate_limit::reserve(app, format!("chat:password-change:{user}"), 900, 5).await?;
        if !password::verify(
            account["password_hash"].as_str(),
            password::attempt(&input["currentPassword"]),
        )
        .await?
        {
            return Err(ChatError("CHAT_PASSWORD_INVALID", 400));
        }
        rate_limit::release(app, reservation).await;
        sqlx::query("UPDATE chat_accounts SET password_hash=$2 WHERE id=$1")
            .bind(user)
            .bind(password::hash(password).await?)
            .execute(&mut *db)
            .await?;
        event(&mut db, Some(user), "password_changed", Some(ip), None).await?;
        revoke(&mut db, user, None, Some(&grant.sid), Some(ip)).await?;
    }
    sqlx::query("UPDATE chat_accounts SET display_name=COALESCE($2,display_name),phone_callable=COALESCE($3,phone_callable),
        pending_phone=CASE WHEN $4::text=phone THEN NULL ELSE COALESCE($4,pending_phone) END WHERE id=$1")
        .bind(user).bind(name).bind(callable).bind(phone).execute(&mut *db).await?;
    if let Some(sid) = sid {
        revoke(&mut db, user, Some(sid), None, Some(ip)).await?;
    }
    db.commit().await?;
    if changed {
        realtime::revoke(app, user, None, Some(&grant.sid));
    }
    if let Some(sid) = sid {
        realtime::revoke(app, user, Some(sid), None);
    }
    profile(app, grant).await
}

async fn issue(
    app: &State,
    db: &mut PgConnection,
    user: &str,
    phone: &str,
    purpose: &str,
) -> Result<String> {
    use rand::Rng;
    let alphabet = b"23456789ABCDEFGHJKMNPQRSTUVWXYZ";
    let code: String = {
        let mut rng = rand::rng();
        (0..8)
            .map(|_| char::from(alphabet[rng.random_range(0..alphabet.len())]))
            .collect()
    };
    sqlx::query(
        "UPDATE chat_activation_codes SET used_at=now() WHERE account_id=$1 AND used_at IS NULL",
    )
    .bind(user)
    .execute(&mut *db)
    .await?;
    sqlx::query("INSERT INTO chat_activation_codes(id,account_id,code_hash,purpose,expires_at) VALUES($1,$2,$3,$4,now()+interval '24 hours')")
        .bind(id()).bind(user).bind(code_hash(app,phone,&code)).bind(purpose).execute(&mut *db).await?;
    event(db, Some(user), "activation_issued", None, None).await?;
    Ok(code)
}

pub async fn accounts(app: &State) -> Result {
    let rows: Vec<Value> = sqlx::query_scalar(&format!("SELECT to_jsonb(p) FROM (SELECT {PUBLIC} FROM chat_accounts WHERE NOT is_bot ORDER BY display_name,id) p"))
        .fetch_all(&app.db).await?;
    Ok(json!({"accounts":rows}))
}
pub async fn create_account(app: &State, input: &Value) -> Result {
    let phone = identity::phone(&input["phone"]).ok_or(INVALID)?;
    let name = text(&input["display_name"], 200, false)?.trim();
    let mut db = app.db.begin().await?;
    let user: String = sqlx::query_scalar("INSERT INTO chat_accounts(id,phone,display_name) VALUES($1,$2,$3) ON CONFLICT(phone) DO NOTHING RETURNING id")
        .bind(id()).bind(&phone).bind(name).fetch_optional(&mut *db).await?.ok_or(INVALID)?;
    let code = issue(app, &mut db, &user, &phone, "activate").await?;
    db.commit().await?;
    Ok(json!({"id":user,"code":code}))
}
pub async fn patch_account(app: &State, input: &Value) -> Result {
    let user = text(&input["id"], 200, false)?;
    let status = input
        .get("status")
        .map(|v| {
            v.as_str()
                .filter(|s| matches!(*s, "locked" | "active"))
                .ok_or(INVALID)
        })
        .transpose()?;
    let phone = input
        .get("phone")
        .map(|v| identity::phone(v).ok_or(INVALID))
        .transpose()?;
    let mut db = app.db.begin().await?;
    let mut account: Value = sqlx::query_scalar(
        "SELECT to_jsonb(a) FROM chat_accounts a WHERE id=$1 AND NOT is_bot FOR UPDATE",
    )
    .bind(user)
    .fetch_optional(&mut *db)
    .await?
    .ok_or(MISSING)?;
    if let Some(status) = status {
        sqlx::query("UPDATE chat_accounts SET status=$2,lock_source=CASE WHEN $2='locked' THEN 'admin' END WHERE id=$1")
            .bind(user).bind(status).execute(&mut *db).await?;
        account["status"] = json!(status);
    }
    let changed = phone.as_deref().is_some_and(|p| account["phone"] != p);
    if changed {
        let count = sqlx::query("UPDATE chat_accounts SET phone=$2,pending_phone=NULL,phone_verified_at=now(),password_hash=NULL WHERE id=$1
            AND NOT EXISTS(SELECT 1 FROM chat_accounts WHERE phone=$2 AND id<>$1)")
            .bind(user).bind(&phone).execute(&mut *db).await?.rows_affected();
        if count == 0 {
            return Err(INVALID);
        }
        sqlx::query("UPDATE chat_activation_codes SET used_at=now() WHERE account_id=$1 AND used_at IS NULL").bind(user).execute(&mut *db).await?;
        account["password_hash"] = Value::Null;
    }
    if changed || status == Some("locked") {
        revoke(&mut db, user, None, None, None).await?;
    }
    let mut result = json!({"id":user});
    if let Some(purpose) = input.get("purpose") {
        let expected = if account["password_hash"].as_str().is_none_or(str::is_empty) {
            "activate"
        } else {
            "reset"
        };
        if purpose != expected || account["status"] != "active" {
            return Err(INVALID);
        }
        let phone = phone
            .as_deref()
            .or_else(|| account["phone"].as_str())
            .ok_or(INVALID)?;
        result["code"] = json!(issue(app, &mut db, user, phone, expected).await?);
    }
    db.commit().await?;
    if status == Some("locked") || phone.is_some() {
        realtime::revoke(app, user, None, None);
    }
    Ok(result)
}

pub async fn clean_records(app: &State) -> Result<()> {
    sqlx::raw_sql(
        "DELETE FROM chat_sessions WHERE expires_at<now();
        DELETE FROM chat_activation_codes WHERE expires_at<now();
        DELETE FROM chat_passkey_challenges WHERE expires_at<now();
        DELETE FROM chat_auth_events WHERE created_at<now()-interval '180 days'",
    )
    .execute(&app.db)
    .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn device_hash_and_approval() {
        let key = "A".repeat(43);
        assert_eq!(
            device_hash(&json!(key)).unwrap(),
            "DwBzhbb51LfusnSGBa_hqYSgo7-j8BTQnip4TOnlzRo"
        );
        assert!(device_hash(&json!("A".repeat(42))).is_none());
        assert!(device_hash(&json!(format!("{}+", "A".repeat(42)))).is_none());
        assert!(device_allowed("trusted", true));
        assert!(device_allowed("pending", false));
        assert!(!device_allowed("pending", true));
        assert!(!device_allowed("revoked", false));
    }
}
