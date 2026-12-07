use crate::identity::random_token;
use std::{collections::HashMap, env, path::PathBuf, sync::OnceLock};

pub struct Config {
    pub keys: crate::crypto_store::KeyRing,
    pub database: String,
    pub secret: String,
    pub public_url: String,
    pub issuer: String,
    pub port: u16,
    pub trust_proxy: String,
    pub temporary: PathBuf,
    pub storage: PathBuf,
    pub redis_url: String,
    pub tenor: bool,
    pub turnstile: bool,
}
pub fn read(name: &str) -> Option<String> {
    static DOTENV: OnceLock<HashMap<String, String>> = OnceLock::new();
    env::var(name)
        .ok()
        .or_else(|| {
            DOTENV
                .get_or_init(|| {
                    dotenvy::from_path_iter(".env")
                        .ok()
                        .into_iter()
                        .flatten()
                        .filter_map(std::result::Result::ok)
                        .collect()
                })
                .get(name)
                .cloned()
        })
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
}
impl Config {
    pub fn load() -> Result<Self, &'static str> {
        let production = read("NODE_ENV").as_deref() == Some("production");
        let database = read("CHAT_DATABASE_URL")
            .filter(|s| s != "changeme")
            .or_else(|| (!production).then(|| read("DATABASE_URL")).flatten())
            .ok_or("CHAT_DATABASE_URL missing")?;
        let secret = read("CHAT_JWT_SECRET").filter(|s| s != "changeme");
        if production && secret.is_none() {
            return Err("CHAT_JWT_SECRET missing");
        }
        let issuer = read("ERP_OAUTH_ISSUER").unwrap_or_else(|| {
            if production {
                String::new()
            } else {
                "http://127.0.0.1:3000".into()
            }
        });
        Ok(Self {
            keys: crate::crypto_store::KeyRing::load(
                read("CHAT_DATA_KEYS").as_deref(),
                read("CHAT_BLIND_KEY").as_deref(),
                production,
            )?,
            database,
            secret: secret.unwrap_or_else(random_token),
            public_url: read("CHAT_PUBLIC_URL").unwrap_or_default(),
            issuer: issuer.strip_suffix('/').unwrap_or(&issuer).to_owned(),
            port: read("PORT").and_then(|s| s.parse().ok()).unwrap_or(17656),
            trust_proxy: read("TRUST_PROXY").unwrap_or_default(),
            temporary: read("UPLOAD_TMP_DIR")
                .map(PathBuf::from)
                .unwrap_or_else(|| std::env::temp_dir().join("npc-uploads")),
            storage: PathBuf::from("public/uploads"),
            redis_url: read("REDIS_URL").unwrap_or_default(),
            tenor: read("CHAT_TENOR_API_KEY").is_some_and(|key| key != "changeme"),
            turnstile: read("CHAT_TURNSTILE_SITE_KEY").is_some()
                && read("CHAT_TURNSTILE_SECRET").is_some(),
        })
    }
}

pub fn in_network(ip: std::net::IpAddr, network: &str) -> bool {
    use std::net::IpAddr;
    let (address, bits) = network
        .split_once('/')
        .map_or((network, None), |(address, bits)| (address, Some(bits)));
    let Ok(address) = address.parse::<IpAddr>() else {
        return false;
    };
    let prefix = |max: u32| {
        bits.map_or(Some(max), |bits| {
            bits.parse::<u32>().ok().filter(|bits| *bits <= max)
        })
    };
    match address {
        IpAddr::V4(net) => {
            let IpAddr::V4(ip) = ip.to_canonical() else {
                return false;
            };
            prefix(32).is_some_and(|bits| {
                bits == 0 || ((u32::from(ip) ^ u32::from(net)) >> (32 - bits)) == 0
            })
        }
        IpAddr::V6(net) => {
            let ip = match ip {
                IpAddr::V4(ip) => ip.to_ipv6_mapped(),
                IpAddr::V6(ip) => ip,
            };
            prefix(128).is_some_and(|bits| {
                bits == 0 || ((u128::from(ip) ^ u128::from(net)) >> (128 - bits)) == 0
            })
        }
    }
}

pub fn trusted_proxy(ip: std::net::IpAddr, rule: &str) -> bool {
    let ranges: &[&str] = match rule {
        "loopback" => &["127.0.0.0/8", "::1/128"],
        "linklocal" => &["169.254.0.0/16", "fe80::/10"],
        "uniquelocal" => &["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "fc00::/7"],
        _ => return in_network(ip, rule),
    };
    ranges.iter().any(|range| in_network(ip, range))
}

#[cfg(feature = "s3")]
pub fn flag(name: &str) -> bool {
    read(name).is_some_and(|value| {
        matches!(
            value.to_ascii_lowercase().as_str(),
            "1" | "true" | "on" | "yes"
        )
    })
}
