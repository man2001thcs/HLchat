use crate::{
    core::{INTERNAL, INVALID, Result},
    identity::{decode, encode},
};
use md5::{Digest, Md5};
use scrypt::{Params, scrypt};
use subtle::ConstantTimeEq;
use tokio::sync::Semaphore;

static SCRYPT_WORKERS: Semaphore = Semaphore::const_new(4);

fn derive(password: &str, salt: &[u8]) -> [u8; 64] {
    let mut key = [0; 64];
    scrypt(
        password.as_bytes(),
        salt,
        &Params::new(14, 8, 1, 64).expect("valid scrypt parameters"),
        &mut key,
    )
    .expect("valid output size");
    key
}
pub fn attempt(value: &serde_json::Value) -> &str {
    value
        .as_str()
        .filter(|s| s.encode_utf16().count() <= 256)
        .unwrap_or_default()
}
pub fn new_password<'a>(value: &'a serde_json::Value, phone: Option<&str>) -> Result<&'a str> {
    let password = attempt(value);
    let length = password.encode_utf16().count();
    let weak = [
        "password123",
        "password",
        "12345678",
        "123456789",
        "123456",
        "11111111",
        "00000000",
        "admin123",
        "nbcpacific",
        "abc12345",
        "qwerty123",
    ];
    if !(8..=128).contains(&length)
        || weak.contains(&password.to_lowercase().as_str())
        || phone.is_some_and(|p| crate::identity::phone(value).as_deref() == Some(p))
    {
        return Err(INVALID);
    }
    Ok(password)
}
pub async fn hash(password: &str) -> Result<String> {
    let password = password.to_owned();
    let permit = SCRYPT_WORKERS.acquire().await.map_err(|_| INTERNAL)?;
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        let salt = rand::random::<[u8; 16]>();
        format!(
            "scrypt${}${}",
            encode(salt),
            encode(derive(&password, &salt))
        )
    })
    .await
    .map_err(|_| INTERNAL)
}
pub async fn verify(stored: Option<&str>, password: &str) -> Result<bool> {
    let stored = stored.unwrap_or_default().trim();
    if password.is_empty() {
        return Ok(false);
    }
    if stored.len() == 32 && stored.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Ok(bool::from(
            format!("{:x}", Md5::digest(password))
                .as_bytes()
                .ct_eq(stored.to_lowercase().as_bytes()),
        ));
    }
    let Some(fields) = stored.strip_prefix("scrypt$") else {
        return Ok(false);
    };
    let mut parts = fields.split('$');
    let Some((salt, key)) = parts
        .next()
        .and_then(decode)
        .zip(parts.next().and_then(decode))
    else {
        return Ok(false);
    };
    let password = password.to_owned();
    if key.len() != 64 {
        return Ok(false);
    }
    let permit = SCRYPT_WORKERS.acquire().await.map_err(|_| INTERNAL)?;
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        bool::from(derive(&password, &salt).as_slice().ct_eq(&key))
    })
    .await
    .map_err(|_| INTERNAL)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;
    #[tokio::test]
    async fn node_scrypt_compatibility() {
        let script = "const c=require('node:crypto'),[p,s]=process.argv.slice(1);process.stdout.write(c.scryptSync(p,Buffer.from(s,'base64url'),64,{N:16384,r:8,p:1}).toString('base64url'))";
        let password = "fixture mật khẩu";
        let node = |salt: &str| {
            let output = Command::new("node")
                .args(["-e", script, password, salt])
                .output()
                .expect("Node fixture generator");
            assert!(output.status.success());
            String::from_utf8(output.stdout).unwrap()
        };
        let salt = encode([7; 16]);
        let fixture = format!("scrypt${salt}${}", node(&salt));
        assert!(verify(Some(&fixture), password).await.unwrap());
        let generated = hash(password).await.unwrap();
        let (_, fields) = generated.split_once('$').unwrap();
        let (salt, key) = fields.split_once('$').unwrap();
        assert_eq!(node(salt), key);
    }
}
