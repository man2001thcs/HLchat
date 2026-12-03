use crate::{State, bot_webhook, config, core::*, db, files, identity, rate_limit};
use axum::{
    http::header,
    response::{IntoResponse, Response},
};
use futures_util::future::{BoxFuture, FutureExt, Shared};
use reqwest::Url;
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    sync::Mutex,
};

const MAX: usize = 8 * 1024 * 1024;
const UPSTREAM: ChatError = ChatError("CHAT_ERROR", 502);
const CACHE_TTL: Duration = Duration::from_secs(600);

#[derive(Clone)]
struct Media {
    title: String,
    preview: Url,
    full: Url,
}
#[derive(Clone)]
struct Page {
    next: String,
    results: Vec<Media>,
}
type FetchPage = Shared<BoxFuture<'static, Result<Page>>>;
struct Entry {
    query: String,
    position: String,
    expires: Instant,
    page: FetchPage,
}
#[derive(Default)]
pub struct Cache(Mutex<VecDeque<Entry>>);

impl Cache {
    async fn get(
        &self,
        query: &str,
        position: &str,
        fetch: impl FnOnce() -> FetchPage,
    ) -> Result<Page> {
        let now = Instant::now();
        let (page, expires) = {
            let mut cache = self.0.lock().await;
            if let Some(entry) = cache.iter().find(|entry| {
                entry.query == query && entry.position == position && entry.expires > now
            }) {
                (entry.page.clone(), entry.expires)
            } else {
                cache.retain(|entry| entry.query != query || entry.position != position);
                if cache.len() >= 512 {
                    cache.pop_front();
                }
                let page = fetch();
                let expires = now + CACHE_TTL;
                cache.push_back(Entry {
                    query: query.to_owned(),
                    position: position.to_owned(),
                    expires,
                    page: page.clone(),
                });
                (page, expires)
            }
        };
        let result = page.await;
        if result.is_err() {
            self.0.lock().await.retain(|entry| {
                entry.query != query || entry.position != position || entry.expires != expires
            });
        }
        result
    }
}

fn media_url(raw: &str) -> Option<Url> {
    if raw.encode_utf16().count() > 2048 {
        return None;
    }
    let url = Url::parse(raw).ok()?;
    (url.scheme() == "https"
        && url
            .host_str()
            .is_some_and(|host| host.ends_with(".tenor.com"))
        && url.username().is_empty()
        && url.password().is_none()
        && url.port().is_none())
    .then_some(url)
}

async fn enabled(app: &State) -> Result<()> {
    if !app.config.tenor
        || !sqlx::query_scalar::<_, bool>(
            "SELECT gif_search_enabled FROM chat_settings WHERE id='default'",
        )
        .fetch_one(&app.db)
        .await?
    {
        return Err(MEMBER);
    }
    Ok(())
}

fn signature(app: &State, purpose: &str, media: &str, user: &str, exp: &str) -> String {
    identity::mac(
        &app.config.secret,
        &json!([purpose, media, user, exp]).to_string(),
    )
}

fn token(app: &State, purpose: &str, media: &Url, user: &str) -> Result<String> {
    let exp = (identity::now() + 600).to_string();
    let sig = signature(app, purpose, media.as_str(), user, &exp);
    serde_urlencoded::to_string([
        ("media", media.as_str()),
        ("user", user),
        ("exp", &exp),
        ("sig", &sig),
    ])
    .map_err(|_| INTERNAL)
}

fn verify(
    app: &State,
    data: &Value,
    purpose: &str,
    account: Option<&str>,
) -> Result<(Url, String)> {
    let media = data["media"].as_str().ok_or(INVALID)?;
    let url = media_url(media).ok_or(INVALID)?;
    let user = data["user"]
        .as_str()
        .filter(|s| !s.is_empty() && !s.contains('\0') && account.is_none_or(|a| a == *s))
        .ok_or(INVALID)?;
    let exp = data["exp"]
        .as_str()
        .filter(|s| s.len() == 10 && parse_seq(s).is_ok_and(|exp| exp > identity::now()))
        .ok_or(INVALID)?;
    let sig = data["sig"].as_str().ok_or(INVALID)?;
    if !identity::equal(&signature(app, purpose, media, user, exp), sig) {
        return Err(INVALID);
    }
    Ok((url, user.to_owned()))
}

fn search_parameters<'a>(
    query: &'a str,
    position: &'a str,
    key: &'a str,
) -> Vec<(&'static str, &'a str)> {
    let mut fields = vec![
        ("q", query),
        ("key", key),
        ("contentfilter", "medium"),
        ("media_filter", "tinygif,gif,mp4"),
        ("limit", "24"),
    ];
    if !position.is_empty() {
        fields.push(("pos", position));
    }
    fields
}

fn filtered(raw: &Value) -> Page {
    let results = raw["results"]
        .as_array()
        .into_iter()
        .flatten()
        .take(24)
        .filter_map(|result| {
            let formats = &result["media_formats"];
            let preview = media_url(formats["tinygif"]["url"].as_str()?)?;
            let full = [&formats["gif"], &formats["mp4"]]
                .into_iter()
                .filter(|media| media["size"].as_f64().is_none_or(|size| size <= MAX as f64))
                .find_map(|media| media_url(media["url"].as_str()?))?;
            let title = match &result["content_description"] {
                Value::Null => String::new(),
                Value::String(value) => value.clone(),
                Value::Object(_) => "[object Object]".to_owned(),
                value => value.to_string(),
            }
            .chars()
            .take(200)
            .collect();
            Some(Media {
                title,
                preview,
                full,
            })
        })
        .collect();
    Page {
        next: raw["next"]
            .as_str()
            .unwrap_or_default()
            .chars()
            .take(256)
            .collect(),
        results,
    }
}

async fn fetch_page(query: String, position: String) -> Result<Page> {
    let key = config::read("CHAT_TENOR_API_KEY").ok_or(UPSTREAM)?;
    let mut url =
        Url::parse("https://tenor.googleapis.com/v2/search").expect("static Tenor endpoint");
    url.query_pairs_mut()
        .extend_pairs(search_parameters(&query, &position, &key));
    let client = bot_webhook::public_client(&url, false)
        .await
        .map_err(|_| UPSTREAM)?;
    let mut response = client.get(url).send().await.map_err(|_| UPSTREAM)?;
    if !response.status().is_success() {
        return Err(UPSTREAM);
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| UPSTREAM)? {
        if bytes.len() + chunk.len() > 1024 * 1024 {
            return Err(UPSTREAM);
        }
        bytes.extend_from_slice(&chunk);
    }
    let raw = serde_json::from_slice(&bytes).map_err(|_| UPSTREAM)?;
    Ok(filtered(&raw))
}

pub async fn search(app: &State, user: &str, raw: &Value) -> Result {
    enabled(app).await?;
    rate_limit::reserve(app, format!("chat:tenor:{user}"), 60, 30).await?;
    let query = text(&raw["q"], 120, false)?.trim().to_lowercase();
    let position = raw
        .get("pos")
        .map(|v| text(v, 256, true))
        .transpose()?
        .unwrap_or_default();
    let page = app
        .gif_cache
        .get(&query, position, || {
            fetch_page(query.clone(), position.to_owned())
                .boxed()
                .shared()
        })
        .await?;
    let results = page
        .results
        .iter()
        .map(|media| {
            Ok(json!({"title":media.title,
        "preview":format!("/chat-api/gifs/preview?{}",token(app,"preview",&media.preview,user)?),
        "token":token(app,"send",&media.full,user)?}))
        })
        .collect::<Result<Vec<_>>>()?;
    Ok(json!({"next":page.next,"results":results}))
}

async fn download(app: &State, mut url: Url) -> Result<files::Upload> {
    url.set_fragment(None);
    let client = bot_webhook::public_client(&url, false)
        .await
        .map_err(|_| UPSTREAM)?;
    let mut response = client.get(url).send().await.map_err(|_| UPSTREAM)?;
    if !response.status().is_success()
        || response
            .content_length()
            .is_some_and(|size| size > MAX as u64)
    {
        return Err(INVALID);
    }
    let file = tempfile::Builder::new()
        .prefix("tenor-")
        .tempfile_in(&app.config.temporary)?;
    let mut writer = tokio::fs::File::from_std(file.reopen()?);
    let mut size = 0;
    while let Some(chunk) = response.chunk().await.map_err(|_| UPSTREAM)? {
        size += chunk.len();
        if size > MAX {
            return Err(INVALID);
        }
        writer.write_all(&chunk).await?;
    }
    writer.flush().await?;
    let mut head = Vec::with_capacity(16);
    tokio::fs::File::open(file.path())
        .await?
        .take(16)
        .read_to_end(&mut head)
        .await?;
    let (mime, ext) = files::animation_type(&head).ok_or(INVALID)?;
    Ok(files::Upload {
        file,
        name: format!("tenor{ext}"),
        mime: mime.to_owned(),
        size: size as i64,
    })
}

pub async fn preview(app: &State, data: &Value) -> Result<Response> {
    let (url, user) = verify(app, data, "preview", None)?;
    sqlx::query_scalar::<_, i32>("SELECT 1 FROM chat_accounts WHERE id=$1 AND status='active'")
        .bind(user)
        .fetch_optional(&app.db)
        .await?
        .ok_or(MEMBER)?;
    enabled(app).await?;
    let file = download(app, url).await?;
    if file.mime != "image/gif" {
        return Err(INVALID);
    }
    let reader = tokio::fs::File::from_std(file.file.reopen()?);
    let mut response = files::streamed(Box::pin(reader), "image/gif")?;
    response.headers_mut().insert(
        header::CONTENT_SECURITY_POLICY,
        header::HeaderValue::from_static("sandbox; default-src 'none'"),
    );
    Ok(response.into_response())
}

pub async fn attach(app: &State, user: &str, conv: &str, raw: &Value) -> Result {
    enabled(app).await?;
    let (url, _) = verify(app, &params(text(raw, 4096, false)?), "send", Some(user))?;
    db::member(&mut *app.db.acquire().await?, conv, user, false).await?;
    rate_limit::reserve(app, format!("chat:tenor-upload:{user}"), 60, 30).await?;
    let upload = download(app, url).await?;
    files::store_upload(app, user, conv, upload, false).await
}

pub fn params(query: &str) -> Value {
    let mut fields = serde_json::Map::new();
    for (name, value) in
        serde_urlencoded::from_str::<Vec<(String, String)>>(query).unwrap_or_default()
    {
        fields.entry(name).or_insert(Value::String(value));
    }
    Value::Object(fields)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn tenor_filter_and_cache() {
        let query = search_parameters("a&key=x", "next", "fixture");
        assert!(query.contains(&("q", "a&key=x")));
        assert!(query.contains(&("contentfilter", "medium")));
        assert!(query.contains(&("media_filter", "tinygif,gif,mp4")));
        for url in [
            "http://media.tenor.com/a",
            "https://tenor.com/a",
            "https://media.tenor.com.evil.example/a",
            "https://x@media.tenor.com/a",
            "https://media.tenor.com:444/a",
        ] {
            assert!(media_url(url).is_none());
        }
        let page = filtered(&json!({"next":"x","results":[{"media_formats":{
            "tinygif":{"url":"https://media.tenor.com/a"},"gif":{"url":"https://media.tenor.com/b","size": MAX+1},
            "mp4":{"url":"https://media.tenor.com/c"}}},{"media_formats":{"tinygif":{"url":"https://example.com/"}}}]}));
        assert_eq!(page.results.len(), 1);
        assert_eq!(page.results[0].full.path(), "/c");
        let cache = Cache::default();
        assert!(
            cache
                .get("q", "", || async { Err(UPSTREAM) }.boxed().shared())
                .await
                .is_err()
        );
        cache
            .get("q", "", || async { Ok(page) }.boxed().shared())
            .await
            .unwrap();
        assert_eq!(
            cache
                .get("q", "", || panic!("cache fetched again"))
                .await
                .unwrap()
                .next,
            "x"
        );
    }
}
