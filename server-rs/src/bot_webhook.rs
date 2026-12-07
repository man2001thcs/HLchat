use crate::{State, config, core::*, identity, oauth};
use aes_gcm::{
    Aes256Gcm, KeyInit,
    aead::{AeadInPlace, generic_array::GenericArray},
};
use p256::elliptic_curve::rand_core::{OsRng, RngCore};
use reqwest::Url;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    net::{IpAddr, SocketAddr},
    time::Duration,
};

fn public(ip: IpAddr) -> bool {
    let (range, blocked): (Option<&str>, &[&str]) = match ip {
        IpAddr::V4(_) => (
            None,
            &[
                "0.0.0.0/8",
                "10.0.0.0/8",
                "100.64.0.0/10",
                "127.0.0.0/8",
                "169.254.0.0/16",
                "172.16.0.0/12",
                "192.0.0.0/24",
                "192.0.2.0/24",
                "192.168.0.0/16",
                "198.18.0.0/15",
                "198.51.100.0/24",
                "203.0.113.0/24",
                "224.0.0.0/3",
            ],
        ),
        IpAddr::V6(_) => (
            Some("2000::/3"),
            &["2001::/23", "2001:db8::/32", "2002::/16", "3fff::/20"],
        ),
    };
    range.is_none_or(|range| config::in_network(ip, range))
        && !blocked.iter().any(|range| config::in_network(ip, range))
}
struct Target {
    url: Url,
    address: SocketAddr,
}
impl Target {
    fn client(&self) -> Result<reqwest::Client> {
        oauth::client(10)
            .resolve(self.url.host_str().ok_or(INVALID)?, self.address)
            .build()
            .map_err(|_| INTERNAL)
    }
}
async fn resolve_with<F, Fut>(value: &str, allow: &str, lookup: F) -> Result<Target>
where
    F: FnOnce(String, u16) -> Fut,
    Fut: Future<Output = Result<Vec<SocketAddr>>>,
{
    resolve_target(value, allow, false, lookup).await
}
async fn resolve_target<F, Fut>(value: &str, allow: &str, http: bool, lookup: F) -> Result<Target>
where
    F: FnOnce(String, u16) -> Fut,
    Fut: Future<Output = Result<Vec<SocketAddr>>>,
{
    let url = Url::parse(value).map_err(|_| INVALID)?;
    let host = url
        .host_str()
        .ok_or(INVALID)?
        .trim_matches(['[', ']'])
        .trim_end_matches('.')
        .to_ascii_lowercase();
    let allow = allow.to_ascii_lowercase();
    let allowed = |item: &str| {
        allow
            .split(|c: char| c == ',' || c.is_whitespace())
            .any(|entry| !entry.is_empty() && entry == item)
    };
    if !(url.scheme() == "https" || (url.scheme() == "http" && (http || allowed(&host))))
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err(INVALID);
    }
    let port = url.port_or_known_default().ok_or(INVALID)?;
    let addresses = if let Ok(ip) = host.parse() {
        vec![SocketAddr::new(ip, port)]
    } else {
        tokio::time::timeout(Duration::from_millis(3500), lookup(host.clone(), port))
            .await
            .map_err(|_| INVALID)??
    };
    if addresses
        .iter()
        .any(|a| !allowed(&host) && !allowed(&a.ip().to_string()) && !public(a.ip()))
    {
        return Err(INVALID);
    }
    Ok(Target {
        url,
        address: *addresses.first().ok_or(INVALID)?,
    })
}
async fn lookup(host: String, port: u16) -> Result<Vec<SocketAddr>> {
    Ok(tokio::net::lookup_host((host, port))
        .await
        .map_err(|_| INVALID)?
        .collect())
}

async fn resolve(value: &str) -> Result<Target> {
    resolve_with(
        value,
        &config::read("CHAT_BOT_WEBHOOK_ALLOW").unwrap_or_default(),
        lookup,
    )
    .await
}

pub async fn public_client(url: &Url, http: bool) -> Result<reqwest::Client> {
    let target = resolve_target(url.as_str(), "", http, lookup).await?;
    oauth::client(5)
        .resolve(target.url.host_str().ok_or(INVALID)?, target.address)
        .build()
        .map_err(|_| INTERNAL)
}
pub async fn validate(url: &str) -> Result<()> {
    resolve(url).await.map(|_| ())
}
fn cipher(secret: &str) -> Aes256Gcm {
    Aes256Gcm::new(&Sha256::digest(format!("chat-bot-webhook:{secret}")))
}
pub fn encrypt(secret: &str, value: &str) -> Result<String> {
    let mut nonce = [0; 12];
    OsRng.fill_bytes(&mut nonce);
    let mut bytes = value.as_bytes().to_vec();
    let tag = cipher(secret)
        .encrypt_in_place_detached(&nonce.into(), b"", &mut bytes)
        .map_err(|_| INTERNAL)?;
    Ok(identity::encode(
        [nonce.as_slice(), tag.as_slice(), &bytes].concat(),
    ))
}
fn decrypt(secret: &str, value: &str) -> Result<String> {
    let bytes = identity::decode(value)
        .filter(|v| v.len() >= 28)
        .ok_or(INTERNAL)?;
    let mut content = bytes[28..].to_vec();
    cipher(secret)
        .decrypt_in_place_detached(
            GenericArray::from_slice(&bytes[..12]),
            b"",
            &mut content,
            GenericArray::from_slice(&bytes[12..28]),
        )
        .map_err(|_| INTERNAL)?;
    String::from_utf8(content).map_err(|_| INTERNAL)
}
async fn deliver(app: &State, url: &str, secret: Option<&str>, payload: &Value) -> Option<String> {
    let result = tokio::time::timeout(Duration::from_secs(10), async {
        let target = resolve(url).await?;
        let mut request = target.client()?.post(target.url).json(payload);
        if let Some(secret) = secret {
            request = request.header(
                "X-Chat-Bot-Api-Secret-Token",
                decrypt(&app.config.secret, secret)?,
            );
        }
        let response = request.send().await.map_err(|_| INTERNAL)?;
        Ok::<_, ChatError>(
            (!response.status().is_success())
                .then(|| format!("Webhook HTTP {}", response.status().as_u16())),
        )
    })
    .await;
    result
        .ok()
        .and_then(std::result::Result::ok)
        .unwrap_or_else(|| Some("delivery_failed".into()))
}
async fn batch(app: &State) -> Result<()> {
    let mut tx = app.db.begin().await?;
    let row: Option<Value>=sqlx::query_scalar("SELECT to_jsonb(q) || jsonb_build_object('webhook_url',b.webhook_url,'secret',b.webhook_secret_encrypted)
        FROM chat_bot_updates q JOIN chat_bots b ON b.account_id=q.bot_id JOIN chat_accounts a ON a.id=b.account_id
        WHERE q.delivered_at IS NULL AND q.created_at>now()-interval '24 hours' AND q.next_at<=now()
        AND b.webhook_url IS NOT NULL AND a.status='active'
        AND NOT EXISTS(SELECT 1 FROM chat_bot_updates earlier WHERE earlier.bot_id=q.bot_id
        AND earlier.update_id<q.update_id AND earlier.delivered_at IS NULL AND earlier.created_at>now()-interval '24 hours')
        ORDER BY q.update_id LIMIT 1 FOR UPDATE OF q SKIP LOCKED").fetch_optional(&mut *tx).await?;
    let Some(row) = row else {
        return Ok(());
    };
    let update = row["update_id"].as_i64().ok_or(INTERNAL)?;
    let attempts = row["attempts"].as_i64().ok_or(INTERNAL)? + 1;
    let url = row["webhook_url"].as_str().ok_or(INTERNAL)?;
    sqlx::query("UPDATE chat_bot_updates SET attempts=attempts+1,next_at=now()+interval '1 minute' WHERE update_id=$1")
        .bind(update).execute(&mut *tx).await?;
    tx.commit().await?;
    let mut payload = row["payload"].clone();
    payload["update_id"] = json!(update);
    let payload = app.config.keys.decrypt_bot_payload(payload);
    let error = deliver(app, url, row["secret"].as_str(), &payload).await;
    let mut tx = app.db.begin().await?;
    sqlx::query(
        "UPDATE chat_bot_updates SET delivered_at=CASE WHEN $3 THEN now() ELSE delivered_at END,
        next_at=now()+$4*interval '1 second' WHERE update_id=$1 AND attempts=$2",
    )
    .bind(update)
    .bind(attempts as i32)
    .bind(error.is_none())
    .bind((1_i32 << attempts.min(12)).min(3600))
    .execute(&mut *tx)
    .await?;
    sqlx::query("UPDATE chat_bots SET last_error=$2 WHERE account_id=$1 AND webhook_url=$3")
        .bind(row["bot_id"].as_str())
        .bind(error)
        .bind(url)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(())
}
pub fn jobs(app: &State) {
    let app = app.clone();
    tokio::spawn(async move {
        let mut clean = tokio::time::Instant::now() + Duration::from_secs(60);
        loop {
            if batch(&app).await.is_err() {
                tracing::warn!("bot webhook queue unavailable");
            }
            if tokio::time::Instant::now() >= clean {
                if sqlx::query(
                    "DELETE FROM chat_bot_updates WHERE created_at<=now()-interval '24 hours'",
                )
                .execute(&app.db)
                .await
                .is_err()
                {
                    tracing::warn!("bot update cleanup failed");
                }
                clean = tokio::time::Instant::now() + Duration::from_secs(60);
            }
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
    });
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn address_policy_matches_node_ranges() {
        for ip in [
            "0.1.2.3",
            "10.0.0.1",
            "100.127.0.1",
            "127.0.0.1",
            "169.254.1.2",
            "172.31.0.1",
            "192.168.0.1",
            "198.19.0.1",
            "239.0.0.1",
            "::1",
            "::ffff:127.0.0.1",
            "::ffff:8.8.8.8",
            "fc00::1",
            "fe80::1",
            "2001:db8::1",
            "2002::1",
            "3fff::1",
        ] {
            assert!(!public(ip.parse().unwrap()), "{ip}");
        }
        for ip in ["8.8.8.8", "2606:4700::1111"] {
            assert!(public(ip.parse().unwrap()));
        }
    }
    #[tokio::test]
    async fn pins_first_checked_address_and_rejects_mixed_dns() {
        let target = resolve_with(
            "https://example.test.:8443/hook",
            "",
            |host, port| async move {
                assert_eq!(host, "example.test");
                assert_eq!(port, 8443);
                Ok(vec![
                    "8.8.8.8:8443".parse().unwrap(),
                    "1.1.1.1:8443".parse().unwrap(),
                ])
            },
        )
        .await
        .unwrap();
        assert_eq!(target.address, "8.8.8.8:8443".parse().unwrap());
        assert_eq!(target.url.host_str(), Some("example.test."));
        assert!(
            resolve_with("https://example.test/", "", |_, _| async {
                Ok(vec![
                    "8.8.8.8:443".parse().unwrap(),
                    "127.0.0.1:443".parse().unwrap(),
                ])
            })
            .await
            .is_err()
        );
        assert!(
            resolve_with("http://127.0.0.1/", "127.0.0.1", |_, _| async {
                panic!("literal must skip DNS")
            })
            .await
            .is_ok()
        );
    }
    #[tokio::test]
    async fn request_uses_checked_mock_address_and_keeps_host() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let url = format!("http://webhook.invalid:{}/updates", address.port());
        let target = resolve_with(&url, "webhook.invalid", |_, _| async { Ok(vec![address]) })
            .await
            .unwrap();
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            while !request.ends_with(b"\r\n\r\n") {
                request.push(stream.read_u8().await.unwrap());
            }
            let request = String::from_utf8(request).unwrap();
            assert!(request.contains(&format!("host: webhook.invalid:{}", address.port())));
            stream.write_all(b"HTTP/1.1 302 Found\r\nLocation: http://unused.invalid/\r\nContent-Length: 0\r\n\r\n").await.unwrap();
        });
        let response = target
            .client()
            .unwrap()
            .post(target.url.clone())
            .send()
            .await
            .unwrap();
        assert_eq!(response.status().as_u16(), 302);
        server.await.unwrap();
    }

    #[test]
    fn secret_round_trips_and_requires_correct_key() {
        let encrypted = encrypt("test-key", "test-header").unwrap();
        assert_eq!(decrypt("test-key", &encrypted).unwrap(), "test-header");
        assert!(decrypt("wrong-key", &encrypted).is_err());
    }
}
