use crate::{State, config::read, core::*, db, identity, oauth, realtime};
use aes_gcm::{Aes128Gcm, KeyInit, aead::Aead};
use hkdf::Hkdf;
use p256::{
    PublicKey,
    ecdh::EphemeralSecret,
    ecdsa::{Signature, SigningKey, signature::Signer},
    elliptic_curve::{
        rand_core::{OsRng, RngCore},
        sec1::ToEncodedPoint,
    },
};
use reqwest::Url;
use serde_json::{Value, json};
use sha2::Sha256;

fn signing_key(secret: &str) -> Result<SigningKey> {
    let mut key = [0; 32];
    if let Some(private) = read("VAPID_PRIVATE_KEY").filter(|_| read("VAPID_PUBLIC_KEY").is_some())
    {
        let decoded = identity::decode(&private).ok_or(INTERNAL)?;
        return SigningKey::from_slice(&decoded).map_err(|_| INTERNAL);
    }
    Hkdf::<Sha256>::new(Some(b"npc-vapid-v1"), secret.as_bytes())
        .expand(b"vapid-p256-private", &mut key)
        .map_err(|_| INTERNAL)?;
    SigningKey::from_slice(&key).map_err(|_| INTERNAL)
}
fn public(key: &SigningKey) -> String {
    identity::encode(key.verifying_key().to_encoded_point(false).as_bytes())
}
pub fn config(app: &State) -> Result {
    Ok(json!({"publicKey":public(&signing_key(&app.config.secret)?)}))
}
fn endpoint(value: &str) -> Option<Url> {
    let url = Url::parse(value).ok()?;
    let host = url.host_str()?;
    (url.scheme() == "https"
        && url.username().is_empty()
        && url.password().is_none()
        && url.port().is_none()
        && value.encode_utf16().count() <= 1000
        && (host == "fcm.googleapis.com"
            || [
                "push.services.mozilla.com",
                "push.apple.com",
                "notify.windows.com",
            ]
            .iter()
            .any(|suffix| {
                host == *suffix || host.strip_suffix(suffix).is_some_and(|p| p.ends_with('.'))
            })))
    .then_some(url)
}
pub async fn save(app: &State, sid: &str, input: &Value) -> Result {
    let string = |k: &str| input[k].as_str().ok_or(INVALID);
    let url = string("endpoint")?;
    let p256dh = string("p256dh")?;
    let auth = string("auth")?;
    let lang = string("lang")?;
    let b64 = |s: &str, n| {
        s.len() == n
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
    };
    if endpoint(url).is_none()
        || !b64(p256dh, 87)
        || !b64(auth, 22)
        || identity::decode(&p256dh[..4]).and_then(|b| b.first().copied()) != Some(4)
        || !matches!(lang, "vi" | "en" | "zh")
    {
        return Err(INVALID);
    }
    let mut tx = app.db.begin().await?;
    sqlx::query_scalar::<_,String>("SELECT id FROM chat_sessions WHERE id=$1 AND revoked_at IS NULL AND expires_at>now() FOR SHARE")
        .bind(sid).fetch_optional(&mut *tx).await?.ok_or(AUTH)?;
    sqlx::query("INSERT INTO chat_push_subscriptions(endpoint,session_id,p256dh,auth,lang) VALUES($1,$2,$3,$4,$5)
        ON CONFLICT(endpoint) DO UPDATE SET session_id=EXCLUDED.session_id,p256dh=EXCLUDED.p256dh,auth=EXCLUDED.auth,lang=EXCLUDED.lang")
        .bind(url).bind(sid).bind(p256dh).bind(auth).bind(lang).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(json!({"ok":true}))
}
fn jwt(key: &SigningKey, audience: &str, subject: &str, now: i64) -> String {
    let input = format!(
        "{}.{}",
        identity::encode(br#"{"typ":"JWT","alg":"ES256"}"#),
        identity::encode(json!({"aud":audience,"exp":now+43200,"sub":subject}).to_string())
    );
    let sig: Signature = key.sign(input.as_bytes());
    format!("{input}.{}", identity::encode(sig.to_bytes()))
}
fn encrypt(payload: &[u8], ua: &str, auth: &str) -> Result<Vec<u8>> {
    let ua = identity::decode(ua).ok_or(INVALID)?;
    let auth = identity::decode(auth).ok_or(INVALID)?;
    let peer = PublicKey::from_sec1_bytes(&ua).map_err(|_| INVALID)?;
    let ephemeral = EphemeralSecret::random(&mut OsRng);
    let public = ephemeral.public_key().to_encoded_point(false);
    let shared = ephemeral.diffie_hellman(&peer);
    let mut salt = [0; 16];
    OsRng.fill_bytes(&mut salt);
    let mut ikm = [0; 32];
    Hkdf::<Sha256>::new(Some(&auth), shared.raw_secret_bytes())
        .expand(
            &[b"WebPush: info\0".as_slice(), &ua, public.as_bytes()].concat(),
            &mut ikm,
        )
        .map_err(|_| INTERNAL)?;
    let hkdf = Hkdf::<Sha256>::new(Some(&salt), &ikm);
    let mut key = [0; 16];
    let mut nonce = [0; 12];
    hkdf.expand(b"Content-Encoding: aes128gcm\0", &mut key)
        .map_err(|_| INTERNAL)?;
    hkdf.expand(b"Content-Encoding: nonce\0", &mut nonce)
        .map_err(|_| INTERNAL)?;
    let mut plain = payload.to_vec();
    plain.push(2);
    let ciphertext = Aes128Gcm::new(&key.into())
        .encrypt(&nonce.into(), plain.as_ref())
        .map_err(|_| INTERNAL)?;
    Ok([
        salt.as_slice(),
        &4096_u32.to_be_bytes(),
        &[65],
        public.as_bytes(),
        &ciphertext,
    ]
    .concat())
}
async fn deliver(app: &State, target: &Value, conv: &str, is_call: bool) -> Result<()> {
    let raw = target["endpoint"].as_str().ok_or(INTERNAL)?;
    let expired = if let Some(url) = endpoint(raw) {
        let mut payload = json!({"conversationId":conv});
        if is_call {
            payload["call"] = json!(true);
        }
        if target["mention"] == true {
            payload["mention"] = json!(true);
        }
        if let Some(body) = target["body"].as_str().filter(|b| !b.is_empty()) {
            payload["b"] = json!(if body.chars().count() > 160 {
                body.chars().take(159).chain(['…']).collect()
            } else {
                body.to_owned()
            });
        }
        let key = signing_key(&app.config.secret)?;
        let token = jwt(
            &key,
            &url.origin().ascii_serialization(),
            &read("VAPID_SUBJECT").unwrap_or_else(|| "https://nbcpacific.com.vn".into()),
            identity::now(),
        );
        let client = oauth::client(6).build().map_err(|_| INTERNAL)?;
        let mut request = client
            .post(url)
            .header("TTL", if is_call { "45" } else { "86400" })
            .header("Urgency", if is_call { "high" } else { "normal" })
            .header(
                "Authorization",
                format!("vapid t={token}, k={}", public(&key)),
            );
        if let (Some(dh), Some(auth)) = (target["p256dh"].as_str(), target["auth"].as_str()) {
            request = request
                .header("Content-Encoding", "aes128gcm")
                .header("Content-Type", "application/octet-stream")
                .body(encrypt(payload.to_string().as_bytes(), dh, auth)?);
        } else {
            request = request.header("Content-Length", "0");
        }
        request
            .send()
            .await
            .is_ok_and(|r| matches!(r.status().as_u16(), 404 | 410))
    } else {
        true
    };
    if expired {
        sqlx::query("DELETE FROM chat_push_subscriptions WHERE endpoint=$1 AND session_id=$2")
            .bind(raw)
            .bind(target["session_id"].as_str())
            .execute(&app.db)
            .await?;
    }
    Ok(())
}
async fn delivery(
    app: &State,
    conv: &str,
    message: Option<(String, String)>,
    invitees: Vec<String>,
) -> Result<()> {
    #[cfg(feature = "redis")]
    if app.redis.enabled()
        && app
            .redis
            .query::<String>(&mut redis::cmd("PING"))
            .await
            .is_none()
    {
        return Ok(());
    }
    let eligible = db::ELIGIBLE;
    let targets: Vec<Value> = if let Some((id, sender)) = &message {
        sqlx::query_scalar(&format!("SELECT to_jsonb(t) FROM (SELECT p.*,s.account_id,
            CASE WHEN s.locked_at IS NULL AND a.idle_lock_minutes=0 AND c.idle_lock_minutes=0
                AND a.privacy->'push_preview'='true'::jsonb THEN m.body END AS body,
            s.account_id=ANY(m.mentions) AS mention
            FROM chat_push_subscriptions p JOIN chat_sessions s ON s.id=p.session_id
            JOIN chat_accounts a ON a.id=s.account_id JOIN chat_settings c ON c.id='default'
            JOIN chat_members cm ON cm.user_id=s.account_id AND cm.conversation_id=$1
            JOIN chat_messages m ON m.id=$3 AND m.recalled_at IS NULL
            WHERE s.revoked_at IS NULL AND s.expires_at>now() AND cm.left_at IS NULL AND {eligible}
            AND s.account_id<>$2 AND (cm.muted_until IS NULL OR cm.muted_until<=now() OR s.account_id=ANY(m.mentions))) t"))
            .bind(conv).bind(sender).bind(id).fetch_all(&app.db).await?
    } else {
        sqlx::query_scalar(&format!(
            "SELECT to_jsonb(t) FROM (SELECT p.*,s.account_id
            FROM chat_push_subscriptions p JOIN chat_sessions s ON s.id=p.session_id
            JOIN chat_members cm ON cm.user_id=s.account_id AND cm.conversation_id=$1
            WHERE s.revoked_at IS NULL AND s.expires_at>now() AND cm.left_at IS NULL
            AND {eligible} AND s.account_id=ANY($2)) t"
        ))
        .bind(conv)
        .bind(invitees)
        .fetch_all(&app.db)
        .await?
    };
    use futures_util::{StreamExt, stream};
    let is_call = message.is_none();
    stream::iter(targets)
        .for_each_concurrent(8, |target| async move {
            if let Some(account) = target["account_id"].as_str()
                && !realtime::online(app, account).await
            {
                let _ = deliver(app, &target, conv, is_call).await;
            }
        })
        .await;
    Ok(())
}
pub fn message(app: &State, conv: &str, id: &str, sender: &str) {
    spawn(app, conv, Some((id.into(), sender.into())), vec![]);
}
pub fn call(app: &State, conv: &str, invitees: Vec<String>) {
    spawn(app, conv, None, invitees);
}
fn spawn(app: &State, conv: &str, message: Option<(String, String)>, invitees: Vec<String>) {
    let (app, conv) = (app.clone(), conv.to_owned());
    tokio::spawn(async move {
        if delivery(&app, &conv, message, invitees).await.is_err() {
            tracing::warn!("push delivery query failed");
        }
    });
}
#[cfg(test)]
mod tests {
    use super::*;
    use p256::ecdsa::signature::Verifier;
    #[test]
    fn vapid_signs_raw_es256_with_expected_claims() {
        let key = SigningKey::random(&mut OsRng);
        let token = jwt(
            &key,
            "https://fcm.googleapis.com",
            "mailto:test@example.test",
            1000,
        );
        let (input, sig) = token.rsplit_once('.').unwrap();
        let signature = Signature::from_slice(&identity::decode(sig).unwrap()).unwrap();
        key.verifying_key()
            .verify(input.as_bytes(), &signature)
            .unwrap();
        let (header, claims) = input.split_once('.').unwrap();
        let decode =
            |part| serde_json::from_slice::<Value>(&identity::decode(part).unwrap()).unwrap();
        assert_eq!(decode(header), json!({"typ":"JWT","alg":"ES256"}));
        assert_eq!(
            decode(claims),
            json!({"aud":"https://fcm.googleapis.com","sub":"mailto:test@example.test","exp":44200})
        );
    }
}
