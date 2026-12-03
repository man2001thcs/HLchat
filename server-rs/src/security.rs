use crate::{State, config, core::*, identity::Grant, password, rate_limit, realtime};
use serde_json::{Value, json};
use std::{net::IpAddr, time::Duration};

pub async fn settings(app: &State) -> Result {
    Ok(sqlx::query_scalar(
        "SELECT jsonb_build_object('ip_policy',ip_policy,'device_approval',device_approval,
        'idle_lock_minutes',idle_lock_minutes) FROM chat_settings WHERE id='default'",
    )
    .fetch_one(&app.db)
    .await?)
}

fn valid_cidr(value: &Value) -> bool {
    value
        .as_str()
        .and_then(|range| range.split_once('/'))
        .is_some_and(|(address, bits)| {
            (1..=3).contains(&bits.len())
                && bits.bytes().all(|b| b.is_ascii_digit())
                && address.parse::<IpAddr>().is_ok_and(|ip| {
                    bits.parse::<u8>()
                        .is_ok_and(|bits| bits <= if ip.is_ipv4() { 32 } else { 128 })
                })
        })
}

pub async fn save_settings(app: &State, grant: &Grant, input: &Value, ip: &str) -> Result {
    let policy = &input["ip_policy"];
    if !policy
        .as_array()
        .is_some_and(|r| r.len() <= 100 && r.iter().all(valid_cidr))
    {
        return Err(INVALID);
    }
    let approval = input["device_approval"].as_bool().ok_or(INVALID)?;
    let minutes = minutes(&input["idle_lock_minutes"])?;
    crate::auth::check_ip(policy, ip).map_err(|_| ChatError("CHAT_IP_SELF_BLOCK", 400))?;
    let result = sqlx::query_scalar("UPDATE chat_settings SET ip_policy=$1,device_approval=$2,idle_lock_minutes=$3
        WHERE id='default' AND (NOT $2 OR EXISTS(SELECT 1 FROM chat_sessions s LEFT JOIN chat_trusted_devices d ON d.id=s.device_id
        WHERE s.id=$4 AND (s.erp_login OR d.status='trusted')))
        RETURNING jsonb_build_object('ip_policy',ip_policy,'device_approval',device_approval,'idle_lock_minutes',idle_lock_minutes)")
        .bind(policy).bind(approval).bind(minutes).bind(&grant.sid).fetch_optional(&app.db).await?;
    result.ok_or(ChatError("CHAT_DEVICE_RELOGIN", 400))
}

pub async fn devices(app: &State, account: Option<&str>) -> Result {
    let rows: Vec<Value> = sqlx::query_scalar("SELECT to_jsonb(d) FROM (SELECT id,account_id,
        (SELECT display_name FROM chat_accounts a WHERE a.id=account_id) AS account_name,status,device_label,created_at
        FROM chat_trusted_devices WHERE ($1::text IS NULL OR account_id=$1) AND status='pending' ORDER BY created_at,id LIMIT 100) d")
        .bind(account).fetch_all(&app.db).await?;
    Ok(json!(rows))
}

pub async fn approve(app: &State, grant: &Grant, id: &str, admin: bool) -> Result {
    let rows = sqlx::query("UPDATE chat_trusted_devices target SET status='trusted' WHERE target.id=$1 AND target.status='pending'
        AND ($4 OR (target.account_id=$2 AND EXISTS(SELECT 1 FROM chat_sessions s JOIN chat_trusted_devices d ON d.id=s.device_id
        WHERE s.id=$3 AND s.account_id=$2 AND s.revoked_at IS NULL AND s.expires_at>now() AND s.locked_at IS NULL AND d.status='trusted')))")
        .bind(id).bind(&grant.sub).bind(&grant.sid).bind(admin && grant.role=="admin").execute(&app.db).await?;
    if rows.rows_affected() == 0 {
        return Err(MISSING);
    }
    Ok(json!({"ok":true}))
}

pub async fn events(app: &State, account: Option<&str>, query: &Value) -> Result {
    let before = query["before"]
        .as_str()
        .filter(|s| s.len() <= 18)
        .and_then(|s| parse_seq(s).ok());
    let kind = query["event"].as_str().filter(|s| {
        (1..=40).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_lowercase() || b == b'_')
    });
    let subject = account.or_else(|| {
        query["account"]
            .as_str()
            .filter(|s| s.encode_utf16().count() <= 200 && !s.contains('\0'))
    });
    let mut events: Vec<Value> = sqlx::query_scalar("SELECT to_jsonb(e) FROM (SELECT id::text,account_id,
        (SELECT display_name FROM chat_accounts a WHERE a.id=account_id) AS account_name,event,ip,device_label,created_at
        FROM chat_auth_events WHERE ($1::text IS NULL OR account_id=$1) AND ($2::bigint IS NULL OR id<$2)
        AND ($3::text IS NULL OR event=$3) ORDER BY chat_auth_events.id DESC LIMIT 51) e")
        .bind(subject).bind(before).bind(kind).fetch_all(&app.db).await?;
    let next = if events.len() > 50 {
        events.truncate(50);
        events[49]["id"].clone()
    } else {
        Value::Null
    };
    Ok(json!({"events":events,"next":next}))
}

fn minutes(value: &Value) -> Result<i32> {
    value
        .as_f64()
        .filter(|n| (0.0..=1440.0).contains(n) && n.fract() == 0.0)
        .map(|n| n as i32)
        .ok_or(INVALID)
}

fn effective_idle(global: i32, personal: i32) -> i32 {
    [global, personal]
        .into_iter()
        .filter(|&n| n > 0)
        .min()
        .unwrap_or_default()
}

pub async fn lock_status(app: &State, grant: &Grant, patch: Option<&Value>) -> Result {
    if let Some(value) = patch {
        sqlx::query("UPDATE chat_accounts SET idle_lock_minutes=$2 WHERE id=$1")
            .bind(&grant.sub)
            .bind(minutes(value)?)
            .execute(&app.db)
            .await?;
    }
    let (locked, personal, global, has_password, has_passkey): (bool,i32,i32,bool,bool) =
        sqlx::query_as("SELECT s.locked_at IS NOT NULL,a.idle_lock_minutes,c.idle_lock_minutes,a.password_hash IS NOT NULL,
            EXISTS(SELECT 1 FROM chat_passkeys WHERE account_id=a.id) FROM chat_sessions s
            JOIN chat_accounts a ON a.id=s.account_id CROSS JOIN chat_settings c WHERE c.id='default' AND s.id=$1")
            .bind(&grant.sid).fetch_one(&app.db).await?;
    Ok(
        json!({"locked":locked,"minutes":effective_idle(global,personal),"personalMinutes":personal,
        "hasPassword":has_password,"hasPasskey":has_passkey}),
    )
}

pub async fn lock(app: &State, grant: &Grant) -> Result {
    sqlx::query(
        "UPDATE chat_sessions SET locked_at=COALESCE(locked_at,now()),verified_at=NULL WHERE id=$1",
    )
    .bind(&grant.sid)
    .execute(&app.db)
    .await?;
    realtime::revoke(app, &grant.sub, Some(&grant.sid), None);
    Ok(json!({"ok":true}))
}

pub const BAD_PASSWORD: ChatError = ChatError("CHAT_PASSWORD_INVALID", 400);
pub async fn confirm_password(app: &State, grant: &Grant, value: &Value) -> Result<String> {
    let attempt =
        rate_limit::reserve(app, format!("chat:passkey:password:{}", grant.sub), 900, 5).await?;
    let hash: Option<String> =
        sqlx::query_scalar("SELECT password_hash FROM chat_accounts WHERE id=$1")
            .bind(&grant.sub)
            .fetch_one(&app.db)
            .await?;
    let value = value
        .as_str()
        .filter(|s| s.encode_utf16().count() <= 256)
        .ok_or(BAD_PASSWORD)?;
    if !password::verify(hash.as_deref(), value).await? {
        return Err(BAD_PASSWORD);
    }
    rate_limit::release(app, attempt).await;
    hash.ok_or(BAD_PASSWORD)
}
pub async fn unlock_password(app: &State, grant: &Grant, value: &Value) -> Result {
    let hash = confirm_password(app, grant, value).await?;
    let rows = sqlx::query(
        "UPDATE chat_sessions s SET locked_at=NULL,verified_at=now() FROM chat_accounts a
        WHERE s.id=$1 AND s.account_id=a.id AND a.password_hash=$2 AND a.status='active'
        AND s.revoked_at IS NULL AND s.expires_at>now() AND s.locked_at IS NOT NULL",
    )
    .bind(&grant.sid)
    .bind(hash)
    .execute(&app.db)
    .await?;
    if rows.rows_affected() == 0 {
        return Err(BAD_PASSWORD);
    }
    Ok(json!({"ok":true}))
}

pub fn turnstile_token(value: &Value) -> Option<&str> {
    value
        .as_str()
        .filter(|s| !s.is_empty() && s.encode_utf16().count() <= 2048)
}

pub async fn verify_turnstile(public_url: &str, token: &str, ip: &str) -> bool {
    let Some(secret) = config::read("CHAT_TURNSTILE_SECRET") else {
        return false;
    };
    let endpoint = reqwest::Url::parse("https://challenges.cloudflare.com/turnstile/v0/siteverify")
        .expect("static Turnstile endpoint");
    tokio::time::timeout(Duration::from_secs(5), async {
        let Ok(client) = crate::bot_webhook::public_client(&endpoint, false).await else {
            return false;
        };
        verify_turnstile_with(&client, endpoint.as_str(), public_url, &secret, token, ip).await
    })
    .await
    .unwrap_or(false)
}

async fn verify_turnstile_with(
    client: &reqwest::Client,
    endpoint: &str,
    public_url: &str,
    secret: &str,
    token: &str,
    ip: &str,
) -> bool {
    let Ok(expected) = reqwest::Url::parse(public_url) else {
        return false;
    };
    let mut fields = vec![("secret", secret), ("response", token)];
    let ip = ip
        .parse::<IpAddr>()
        .ok()
        .map(|ip| ip.to_canonical().to_string());
    if let Some(ip) = &ip {
        fields.push(("remoteip", ip));
    }
    let Ok(mut response) = client.post(endpoint).form(&fields).send().await else {
        return false;
    };
    if !response.status().is_success() {
        return false;
    }
    let mut bytes = Vec::new();
    while let Ok(chunk) = response.chunk().await {
        let Some(chunk) = chunk else {
            return serde_json::from_slice::<Value>(&bytes).is_ok_and(|result| {
                result["success"] == true
                    && result["action"] == "chat_auth"
                    && expected
                        .host_str()
                        .is_some_and(|host| result["hostname"] == host)
            });
        };
        if bytes.len() + chunk.len() > 16 * 1024 {
            break;
        }
        bytes.extend_from_slice(&chunk);
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cidr_and_idle_policy() {
        for (range, inside, outside) in [
            ("192.0.2.0/24", "192.0.2.255", "192.0.3.0"),
            ("2001:db8:100::/40", "2001:db8:1ff::1", "2001:db8:200::1"),
            ("::ffff:192.0.2.0/120", "192.0.2.1", "192.0.3.1"),
        ] {
            assert!(valid_cidr(&json!(range)));
            assert!(crate::auth::check_ip(&json!([range]), inside).is_ok());
            assert!(crate::auth::check_ip(&json!([range]), outside).is_err());
        }
        assert!(!valid_cidr(&json!("2001:db8::/129")));
        assert!(!valid_cidr(&json!("192.0.2.1")));
        assert_eq!(effective_idle(0, 0), 0);
        assert_eq!(effective_idle(0, 15), 15);
        assert_eq!(effective_idle(10, 15), 10);
    }

    #[tokio::test]
    async fn turnstile_checks_action_and_hostname() {
        use axum::{Form, Json, Router, routing::post};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let router = Router::new().route(
            "/",
            post(
                |Form(form): Form<std::collections::HashMap<String, String>>| async move {
                    assert_eq!(form["remoteip"], "192.0.2.1");
                    assert_eq!(form["secret"], "mock-secret");
                    Json(
                        json!({"success":true,"action":form["response"],"hostname":"chat.example"}),
                    )
                },
            ),
        );
        let task = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let client = crate::oauth::client(5).build().unwrap();
        for (url, token, valid) in [
            ("https://chat.example", "chat_auth", true),
            ("https://chat.example", "other", false),
            ("https://other.example", "chat_auth", false),
        ] {
            assert_eq!(
                verify_turnstile_with(
                    &client,
                    &endpoint,
                    url,
                    "mock-secret",
                    token,
                    "::ffff:192.0.2.1"
                )
                .await,
                valid
            );
        }
        task.abort();
    }
}
