use crate::{State, bot_webhook, core::*, db};
use axum::{
    http::{StatusCode, header},
    response::{IntoResponse, Response},
};
use regex::Regex;
use reqwest::Url;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{collections::HashMap, sync::LazyLock, time::Duration};

const MAX: usize = 512 * 1024;
const IMAGE_TYPES: &str = "image/png, image/jpeg, image/webp, image/gif, image/avif";
static LINK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)https?://").unwrap());
static META: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(?i)<meta\b(?:[^>"']|"[^"]*"|'[^']*')*>"#).unwrap());
static ATTR: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))"#).unwrap());
static TITLE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)<title\b[^>]*>([^<]*)</title>").unwrap());
static ENTITIES: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)&(?:amp|lt|gt|quot|apos|#39);").unwrap());

fn clean(input: &str) -> String {
    ENTITIES
        .replace_all(input, |m: &regex::Captures<'_>| {
            match m[0].to_ascii_lowercase().as_str() {
                "&amp;" => "&",
                "&lt;" => "<",
                "&gt;" => ">",
                "&quot;" => "\"",
                _ => "'",
            }
        })
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(500)
        .collect()
}

fn metadata(html: &str, url: &Url) -> Value {
    let mut meta = HashMap::new();
    for tag in META.find_iter(html) {
        let attrs: HashMap<_, _> = ATTR
            .captures_iter(tag.as_str())
            .map(|m| {
                (
                    m[1].to_ascii_lowercase(),
                    (2..=4)
                        .find_map(|index| m.get(index))
                        .map_or("", |m| m.as_str()),
                )
            })
            .collect();
        if let Some(content) = attrs.get("content").filter(|s| !s.is_empty()) {
            meta.insert(
                attrs
                    .get("property")
                    .or_else(|| attrs.get("name"))
                    .unwrap_or(&"")
                    .to_ascii_lowercase(),
                clean(content),
            );
        }
    }
    let image = meta
        .get("og:image")
        .and_then(|s| url.join(s).ok())
        .filter(|u| {
            matches!(u.scheme(), "http" | "https")
                && u.username().is_empty()
                && u.password().is_none()
        })
        .map(|url| url.to_string());
    let title = meta.remove("og:title").unwrap_or_else(|| {
        TITLE
            .captures(html)
            .map_or_else(String::new, |m| clean(&m[1]))
    });
    let description = meta
        .remove("og:description")
        .or_else(|| meta.remove("description"))
        .unwrap_or_default();
    json!({"title":title,"description":description,"image":image})
}

async fn fetch(mut url: Url, image: bool) -> Result<(Vec<u8>, String, Url)> {
    for _ in 0..=3 {
        url.set_fragment(None);
        let client = bot_webhook::public_client(&url, true).await?;
        let mut response = client
            .get(url.clone())
            .header(
                header::ACCEPT,
                if image { IMAGE_TYPES } else { "text/html" },
            )
            .header(header::ACCEPT_ENCODING, "identity")
            .send()
            .await
            .map_err(|_| MISSING)?;
        if matches!(response.status().as_u16(), 301 | 302 | 303 | 307 | 308) {
            url = url
                .join(
                    response
                        .headers()
                        .get(header::LOCATION)
                        .and_then(|v| v.to_str().ok())
                        .ok_or(MISSING)?,
                )
                .map_err(|_| MISSING)?;
            continue;
        }
        let mime = response
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .split(';')
            .next()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        if response.status() != StatusCode::OK
            || !(if image {
                IMAGE_TYPES.split(", ").any(|kind| kind == mime)
            } else {
                mime == "text/html"
            })
            || response.content_length().is_some_and(|n| n > MAX as u64)
            || response
                .headers()
                .get(header::CONTENT_ENCODING)
                .is_some_and(|v| v != "identity")
        {
            return Err(MISSING);
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| MISSING)? {
            if bytes.len() + chunk.len() > MAX {
                return Err(MISSING);
            }
            bytes.extend_from_slice(&chunk);
        }
        return Ok((bytes, mime, url));
    }
    Err(MISSING)
}

pub async fn preview(app: &State, user: &str, id: &str, image: bool) -> Result<Response> {
    let mut tx = app.db.begin().await?;
    let conv: String = sqlx::query_scalar(
        "SELECT m.conversation_id FROM chat_messages m CROSS JOIN chat_settings s
        WHERE m.id=$1 AND m.recalled_at IS NULL AND s.id='default' AND s.link_preview_enabled",
    )
    .bind(id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(MISSING)?;
    db::member(&mut tx, &conv, user, true).await?;
    let body: String = sqlx::query_scalar(
        "SELECT body FROM chat_messages WHERE id=$1 AND recalled_at IS NULL
        AND NOT EXISTS(SELECT 1 FROM chat_hidden_messages WHERE account_id=$2 AND message_id=$1)",
    )
    .bind(id)
    .bind(user)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(MISSING)?;
    tx.commit().await?;
    let body = app.config.keys.decrypt(crate::crypto_store::BODY, &body)?;
    let matched = LINK
        .find_iter(&body)
        .find_map(|scheme| {
            let mut end = scheme.end();
            for c in body[end..].chars().take(2048) {
                if c.is_whitespace() || matches!(c, '<' | '>' | '"' | '\'') {
                    break;
                }
                end += c.len_utf8();
            }
            (end > scheme.end()).then(|| &body[scheme.start()..end])
        })
        .ok_or(MISSING)?;
    let mut url = Url::parse(matched).map_err(|_| MISSING)?;
    url.set_fragment(None);
    let key = format!("{:x}", Sha256::digest(url.as_str()));
    let cached: Option<Value> = sqlx::query_scalar("SELECT preview FROM chat_link_previews WHERE url_hash=$1 AND fetched_at>now()-interval '24 hours'")
        .bind(&key).fetch_optional(&app.db).await?;
    let preview = if let Some(value) = cached {
        value
    } else {
        if image {
            return Err(MISSING);
        }
        let (bytes, _, url) = tokio::time::timeout(Duration::from_secs(5), fetch(url, false))
            .await
            .map_err(|_| MISSING)?
            .map_err(|_| MISSING)?;
        let preview = metadata(&String::from_utf8_lossy(&bytes), &url);
        sqlx::query(
            "INSERT INTO chat_link_previews(url_hash,preview) VALUES($1,$2)
            ON CONFLICT(url_hash) DO UPDATE SET preview=EXCLUDED.preview,fetched_at=now()",
        )
        .bind(key)
        .bind(&preview)
        .execute(&app.db)
        .await?;
        preview
    };
    if image {
        let url = Url::parse(preview["image"].as_str().ok_or(MISSING)?).map_err(|_| MISSING)?;
        let (bytes, mime, _) = tokio::time::timeout(Duration::from_secs(5), fetch(url, true))
            .await
            .map_err(|_| MISSING)?
            .map_err(|_| MISSING)?;
        Ok(([(header::CONTENT_TYPE, mime)], bytes).into_response())
    } else {
        Ok(axum::Json(json!({"title":preview["title"],"description":preview["description"],"hasImage":preview["image"].is_string()})).into_response())
    }
}
