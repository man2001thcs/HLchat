use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use hmac::{Hmac, Mac};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

type HmacSha256 = Hmac<Sha256>;

pub fn now() -> i64 {
    chrono::Utc::now().timestamp()
}
pub fn encode(bytes: impl AsRef<[u8]>) -> String {
    B64.encode(bytes)
}
pub fn decode(value: &str) -> Option<Vec<u8>> {
    B64.decode(value).ok()
}
pub fn random_token() -> String {
    encode(rand::random::<[u8; 32]>())
}
pub fn digest(value: &str) -> String {
    encode(Sha256::digest(value.as_bytes()))
}
pub fn mac(secret: &str, input: &str) -> String {
    let mut mac =
        HmacSha256::new_from_slice(secret.as_bytes()).expect("HMAC supports any key size");
    mac.update(input.as_bytes());
    encode(mac.finalize().into_bytes())
}
pub fn equal(a: &str, b: &str) -> bool {
    bool::from(a.as_bytes().ct_eq(b.as_bytes()))
}

pub fn phone(input: &Value) -> Option<String> {
    let raw = input.as_str().filter(|s| s.encode_utf16().count() <= 64)?;
    let mut number: String = raw
        .trim()
        .chars()
        .filter(|c| !matches!(c, ' ' | '.' | '(' | ')' | '-'))
        .collect();
    if number.len() == 10 && number.starts_with('0') {
        number.replace_range(..1, "+84");
    }
    let digits = number.strip_prefix('+')?;
    ((8..=15).contains(&digits.len())
        && !digits.starts_with('0')
        && digits.bytes().all(|b| b.is_ascii_digit()))
    .then_some(number)
}

#[derive(Deserialize)]
pub struct Grant {
    pub sub: String,
    pub sid: String,
    #[serde(default)]
    pub role: String,
    pub exp: i64,
    aud: String,
}

pub fn access(secret: &str, user: &str, role: &str, sid: &str) -> String {
    let iat = now();
    let header = encode(br#"{"alg":"HS256","typ":"JWT"}"#);
    let claims = encode(
        json!({"sub":user,"role":role,"sid":sid,"iat":iat,"exp":iat+900,"aud":"npc-chat-session"})
            .to_string(),
    );
    let input = format!("{header}.{claims}");
    format!("{input}.{}", mac(secret, &input))
}

pub fn verify(secret: &str, token: &str) -> Option<Grant> {
    if token.len() > 8192 {
        return None;
    }
    let (input, signature) = token.rsplit_once('.')?;
    if !equal(&mac(secret, input), signature) {
        return None;
    }
    let (header, claims) = input.split_once('.')?;
    let header: Value = serde_json::from_slice(&decode(header)?).ok()?;
    let claims: Grant = serde_json::from_slice(&decode(claims)?).ok()?;
    (header["alg"] == "HS256" && claims.aud == "npc-chat-session" && claims.exp > now())
        .then_some(claims)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn node_jwt_compatibility() {
        let output = std::process::Command::new("node")
            .args(["-e", r#"
                const c = require('node:crypto');
                const now = Math.floor(Date.now() / 1000);
                const make = (aud, exp) => {
                  const data = [{alg:'HS256',typ:'JWT'}, {sub:'account',role:'member',sid:'session',iat:now,exp,aud}];
                  const input = data.map(x => Buffer.from(JSON.stringify(x)).toString('base64url')).join('.');
                  return input + '.' + c.createHmac('sha256','fixture').update(input).digest('base64url');
                };
                process.stdout.write(JSON.stringify([
                  make('npc-chat-session', now + 900), make('other', now + 900), make('npc-chat-session', now - 1)
                ]));
            "#]).output().unwrap();
        assert!(output.status.success());
        let tokens: [String; 3] = serde_json::from_slice(&output.stdout).unwrap();
        let claims = verify("fixture", &tokens[0]).unwrap();
        assert_eq!(
            (claims.sub.as_str(), claims.sid.as_str()),
            ("account", "session")
        );
        assert!(verify("fixture", &tokens[1]).is_none());
        assert!(verify("fixture", &tokens[2]).is_none());
    }

    #[test]
    fn session_jwt() {
        let secret = random_token();
        let token = access(&secret, "user", "member", "session");
        assert_eq!(verify(&secret, &token).unwrap().sid, "session");
        assert!(verify(&random_token(), &token).is_none());
    }
}
