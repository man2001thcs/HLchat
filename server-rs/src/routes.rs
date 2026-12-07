use crate::{
    State, auth, bot_api, bots, calls, core::*, files, oauth, push, realtime, security, service,
};
use axum::{
    Json, Router,
    body::{Body, to_bytes},
    extract::{
        ConnectInfo, DefaultBodyLimit, FromRequest, FromRequestParts, Multipart, Path, Request,
        State as AppState, WebSocketUpgrade, ws::rejection::WebSocketUpgradeRejection,
    },
    http::{HeaderMap, HeaderValue, Method, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{MethodFilter, get, on},
};
use serde_json::{Value, json};
use std::{
    net::{IpAddr, SocketAddr},
    str::FromStr,
};
use tower_http::trace::TraceLayer;

const MAX_JSON: usize = 2 * 1024 * 1024;
const MAX_MULTIPART: usize = 52 * 1024 * 1024;

pub fn router(app: State) -> Router {
    let mut api = Router::new().route("/ws", get(ws)).fallback(fallback);
    for &(method, path) in IMPLEMENTED {
        let filter = MethodFilter::try_from(Method::from_str(method).expect("registered method"))
            .expect("supported method");
        let handler = on(
            filter,
            move |AppState(app): AppState<State>, request: Request| async move {
                match dispatch(&app, method, path, request).await {
                    Err(error)
                        if error == RATE
                            && matches!(
                                path,
                                "/gifs/search" | "/conversations/{id}/gif-attachments"
                            ) =>
                    {
                        let mut response = error.into_response();
                        response
                            .headers_mut()
                            .insert(header::RETRY_AFTER, HeaderValue::from_static("60"));
                        response
                    }
                    result => result.into_response(),
                }
            },
        );
        api = api
            .route(path, handler.clone())
            .route(&format!("{path}/"), handler);
    }
    Router::new()
        .route("/healthz", get(health))
        .route("/healthz/", get(health))
        .route("/readyz", get(ready))
        .route("/readyz/", get(ready))
        .nest(
            "/chat-api",
            api.layer(middleware::from_fn(security_headers)),
        )
        .with_state(app)
        .layer(TraceLayer::new_for_http().make_span_with(
            |request: &Request| tracing::debug_span!("http",method=%request.method()),
        ))
        .layer(DefaultBodyLimit::max(MAX_MULTIPART))
        .layer(middleware::from_fn(parse_request_body))
}

async fn security_headers(request: Request, next: Next) -> Response {
    let mut response = next.run(request).await;
    let headers = response.headers_mut();
    headers
        .entry(header::CONTENT_SECURITY_POLICY)
        .or_insert(HeaderValue::from_static(
            "default-src 'none'; frame-ancestors 'none'",
        ));
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        header::STRICT_TRANSPORT_SECURITY,
        HeaderValue::from_static("max-age=31536000"),
    );
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-store"),
    );
    response
}
async fn health() -> Json<Value> {
    Json(json!({"ok":true}))
}

async fn ready(AppState(app): AppState<State>) -> Response {
    let database = async { sqlx::query("SELECT 1").execute(&app.db).await.is_ok() };
    let redis = async {
        #[cfg(feature = "redis")]
        if app.redis.enabled() {
            return app
                .redis
                .query::<String>(&mut redis::cmd("PING"))
                .await
                .as_deref()
                == Some("PONG");
        }
        true
    };
    let (database, redis) = tokio::join!(database, redis);
    let ready = database && redis && app.config.keys.ready();
    (
        if ready {
            StatusCode::OK
        } else {
            StatusCode::SERVICE_UNAVAILABLE
        },
        Json(json!({"ready":ready})),
    )
        .into_response()
}
fn peer(app: &State, headers: &HeaderMap, address: SocketAddr) -> String {
    let forwarded = headers
        .get_all("x-forwarded-for")
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|s| s.split(','))
        .map(str::trim)
        .collect::<Vec<_>>();
    let address = address.ip();
    let mut source = address.to_string();
    let rule = &app.config.trust_proxy;
    let hops = rule.parse::<usize>().ok();
    for (hop, next) in forwarded.into_iter().rev().enumerate() {
        let trusted = if let Some(limit) = hops {
            hop < limit
        } else {
            source.parse().is_ok_and(|ip| {
                rule.split(',')
                    .any(|rule| crate::config::trusted_proxy(ip, rule.trim()))
            })
        };
        if !trusted {
            break;
        }
        source = next.to_owned();
    }
    source
        .parse::<IpAddr>()
        .map(|ip| ip.to_canonical().to_string())
        .unwrap_or(source)
}
async fn ws(
    AppState(app): AppState<State>,
    ConnectInfo(address): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    upgrade: std::result::Result<WebSocketUpgrade, WebSocketUpgradeRejection>,
) -> Response {
    let ip = peer(&app, &headers, address);
    let upgrade = match upgrade {
        Ok(upgrade) => upgrade,
        Err(_) if !headers.contains_key(header::UPGRADE) => {
            return match auth::authenticate(&app, authorization(&headers), &ip).await {
                Ok(_) => parser_error(StatusCode::NOT_FOUND),
                Err(error) => error.into_response(),
            };
        }
        Err(error) => return error.into_response(),
    };
    upgrade
        .max_frame_size(64 * 1024)
        .max_message_size(64 * 1024)
        .max_write_buffer_size(1024 * 1024)
        .on_upgrade(move |ws| realtime::socket(app, ws, ip))
}
fn values(encoded: &str) -> Value {
    let mut result = serde_json::Map::new();
    for (key, value) in
        serde_urlencoded::from_str::<Vec<(String, String)>>(encoded).unwrap_or_default()
    {
        match result.entry(key) {
            serde_json::map::Entry::Vacant(entry) => {
                entry.insert(json!(value));
            }
            serde_json::map::Entry::Occupied(mut entry) => {
                let old = entry.get_mut();
                if let Some(values) = old.as_array_mut() {
                    values.push(json!(value));
                } else {
                    *old = json!([old.take(), value]);
                }
            }
        }
    }
    Value::Object(result)
}
fn authorization(headers: &HeaderMap) -> &str {
    headers
        .get(header::AUTHORIZATION)
        .and_then(|h| h.to_str().ok())
        .and_then(|h| h.strip_prefix("Bearer "))
        .unwrap_or_default()
}
fn over_limit() -> Response {
    (
        StatusCode::PAYLOAD_TOO_LARGE,
        Json(json!({"success":false,"error":"Tập tin tải lên vượt quá dung lượng cho phép"})),
    )
        .into_response()
}
fn parser_error(status: StatusCode) -> Response {
    let message = status.canonical_reason().unwrap_or("Error");
    let body = format!(
        "<!DOCTYPE html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<title>Error</title>\n</head>\n<body>\n<pre>{message}</pre>\n</body>\n</html>\n"
    );
    (
        status,
        [
            (header::CONTENT_TYPE, "text/html; charset=utf-8"),
            (header::CONTENT_SECURITY_POLICY, "default-src 'none'"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        ],
        body,
    )
        .into_response()
}
fn content_type(headers: &HeaderMap) -> String {
    headers
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next())
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase()
}
fn charset(headers: &HeaderMap) -> String {
    headers
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .split(';')
        .skip(1)
        .filter_map(|parameter| parameter.split_once('='))
        .find(|(name, _)| name.trim().eq_ignore_ascii_case("charset"))
        .map(|(_, value)| value.trim().trim_matches('"').to_ascii_lowercase())
        .unwrap_or_else(|| "utf-8".into())
}

#[derive(Clone)]
struct ParsedBody(Value);
async fn parse_request_body(request: Request, next: Next) -> Response {
    if is_bot_method(request.method())
        && bot_path(
            request
                .uri()
                .path()
                .strip_prefix("/chat-api")
                .unwrap_or_default(),
        )
        .is_some()
    {
        return next.run(request).await;
    }
    let content = content_type(request.headers());
    if !matches!(
        content.as_str(),
        "application/json" | "application/x-www-form-urlencoded"
    ) {
        return next.run(request).await;
    }
    let (mut parts, body) = request.into_parts();
    let encoding = parts
        .headers
        .get(header::CONTENT_ENCODING)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    let charset = charset(&parts.headers);
    match parse_body(body, &content, &encoding, &charset, MAX_JSON).await {
        Ok(parsed) => {
            parts.extensions.insert(ParsedBody(parsed));
            next.run(Request::from_parts(parts, Body::empty())).await
        }
        Err(error) => error,
    }
}

async fn parse_body(
    body: Body,
    content: &str,
    encoding: &str,
    charset: &str,
    limit: usize,
) -> std::result::Result<Value, Response> {
    use tokio::io::{AsyncReadExt, BufReader};
    let json_utf16 =
        content == "application/json" && matches!(charset, "utf-16" | "utf-16le" | "utf-16be");
    if charset != "utf-8" && !json_utf16 {
        return Err(parser_error(StatusCode::UNSUPPORTED_MEDIA_TYPE));
    }
    let bytes = if matches!(encoding, "" | "identity") {
        to_bytes(body, limit)
            .await
            .map_err(|error| {
                if std::error::Error::source(&error)
                    .is_some_and(|cause| cause.is::<http_body_util::LengthLimitError>())
                {
                    over_limit()
                } else {
                    parser_error(StatusCode::BAD_REQUEST)
                }
            })?
            .to_vec()
    } else {
        use async_compression::tokio::bufread::{GzipDecoder, ZlibDecoder};
        let stream =
            futures_util::TryStreamExt::map_err(body.into_data_stream(), std::io::Error::other);
        let reader = BufReader::new(tokio_util::io::StreamReader::new(stream));
        let decoder: files::Reader = match encoding {
            "gzip" => {
                let mut decoder = GzipDecoder::new(reader);
                decoder.multiple_members(true);
                Box::pin(decoder)
            }
            "deflate" => Box::pin(ZlibDecoder::new(reader)),
            _ => return Err(parser_error(StatusCode::UNSUPPORTED_MEDIA_TYPE)),
        };
        let mut bytes = Vec::new();
        decoder
            .take((limit + 1) as u64)
            .read_to_end(&mut bytes)
            .await
            .map_err(|_| parser_error(StatusCode::BAD_REQUEST))?;
        if bytes.len() > limit {
            return Err(over_limit());
        }
        bytes
    };
    if bytes.is_empty() {
        return Ok(json!({}));
    }
    let decoded = if json_utf16 {
        let big_endian = charset == "utf-16be"
            || charset == "utf-16" && (bytes.starts_with(&[0xfe, 0xff]) || bytes[0] == 0);
        let units = bytes.chunks_exact(2).map(|chunk| {
            let pair = [chunk[0], chunk[1]];
            if big_endian {
                u16::from_be_bytes(pair)
            } else {
                u16::from_le_bytes(pair)
            }
        });
        std::borrow::Cow::Owned(
            char::decode_utf16(units)
                .map(|c| c.unwrap_or(char::REPLACEMENT_CHARACTER))
                .collect(),
        )
    } else {
        String::from_utf8_lossy(&bytes)
    };
    let input = decoded.strip_prefix('\u{feff}').unwrap_or(&decoded);
    if content == "application/x-www-form-urlencoded" {
        return Ok(values(input));
    }
    serde_json::from_str::<Value>(input)
        .ok()
        .filter(|v| v.is_object() || v.is_array())
        .ok_or_else(|| parser_error(StatusCode::BAD_REQUEST))
}

async fn fallback(
    AppState(app): AppState<State>,
    ConnectInfo(address): ConnectInfo<SocketAddr>,
    request: Request,
) -> Response {
    if request.method() == Method::GET
        && let Some(rest) = request.uri().path().strip_prefix("/file/bot")
    {
        let result = async {
            let (token, path) = rest.split_once('/').ok_or(MISSING)?;
            let token = percent_encoding::percent_decode_str(token)
                .decode_utf8()
                .map_err(|_| MISSING)?;
            let bot = bots::authenticate(&app, &token)
                .await
                .map_err(|err| if err.1 == 401 { MISSING } else { err })?;
            files::bot_download(&app, path, bot["account_id"].as_str().ok_or(INTERNAL)?).await
        }
        .await;
        return result.unwrap_or_else(|error| bot_api::response(Err(error)));
    }
    if is_bot_method(request.method())
        && let Some((token, method)) = bot_path(request.uri().path())
    {
        let (token, method) = (token.to_owned(), method.to_owned());
        return bot_api::response(dispatch_bot(&app, request, &token, &method).await);
    }
    match auth::authenticate(
        &app,
        authorization(request.headers()),
        &peer(&app, request.headers(), address),
    )
    .await
    {
        Ok(_) => StatusCode::NOT_FOUND.into_response(),
        Err(error) => error.into_response(),
    }
}

fn is_bot_method(method: &Method) -> bool {
    matches!(*method, Method::GET | Method::HEAD | Method::POST)
}
fn bot_path(path: &str) -> Option<(&str, &str)> {
    let rest = path.strip_prefix("/bot")?;
    let rest = rest.strip_prefix('/').unwrap_or(rest);
    let rest = rest.strip_suffix('/').unwrap_or(rest);
    let (token, method) = rest.split_once('/')?;
    (!token.is_empty()
        && method
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_alphabetic)
        && method
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_'))
    .then_some((token, method))
}
async fn dispatch_bot(app: &State, request: Request, token: &str, method: &str) -> Result {
    if token.as_bytes().iter().enumerate().any(|(i, byte)| {
        *byte == b'%'
            && !token
                .as_bytes()
                .get(i + 1..i + 3)
                .is_some_and(|hex| hex.iter().all(u8::is_ascii_hexdigit))
    }) {
        return Err(INVALID);
    }
    let token = percent_encoding::percent_decode_str(token)
        .decode_utf8()
        .map_err(|_| INVALID)?;
    let bot = bots::authenticate(app, &token).await?;
    let (parts, body) = request.into_parts();
    let mut data = values(parts.uri.query().unwrap_or_default());
    let content = content_type(&parts.headers);
    let (input, file) = match content.as_str() {
        "multipart/form-data" => {
            let field = match method {
                "sendPhoto" => "photo",
                "sendDocument" => "document",
                _ => return Err(INVALID),
            };
            let form = Multipart::from_request(Request::from_parts(parts, body), app)
                .await
                .map_err(|_| INVALID)?;
            let (file, fields) = files::receive(app, form, 50 * 1024 * 1024, field).await?;
            (fields, Some(file))
        }
        "application/json" | "application/x-www-form-urlencoded" => {
            let encoding = parts
                .headers
                .get(header::CONTENT_ENCODING)
                .and_then(|v| v.to_str().ok())
                .unwrap_or_default()
                .trim()
                .to_ascii_lowercase();
            (
                parse_body(
                    body,
                    &content,
                    &encoding,
                    &charset(&parts.headers),
                    256 * 1024,
                )
                .await
                .map_err(|_| INVALID)?,
                None,
            )
        }
        _ => (json!({}), None),
    };
    if let Some(input) = input.as_object() {
        data.as_object_mut()
            .expect("query object")
            .extend(input.clone());
    }
    bot_api::call(app, &bot, method, &data, file)
        .await
        .map(|value| {
            if method == "getUpdates" {
                app.config.keys.decrypt_bot_payload(value)
            } else {
                app.config.keys.decrypt_json(value)
            }
        })
}

async fn dispatch(
    app: &State,
    method: &str,
    route: &str,
    request: Request,
) -> std::result::Result<Response, ChatError> {
    let (mut parts, body) = request.into_parts();
    let query = values(parts.uri.query().unwrap_or_default());
    let params = if route.contains("{id}") {
        let Path(params) =
            Path::<std::collections::HashMap<String, String>>::from_request_parts(&mut parts, app)
                .await
                .map_err(|_| INVALID)?;
        params
    } else {
        Default::default()
    };
    let id = params.get("id").cloned().unwrap_or_default();
    if route.contains("{id}") {
        text(&json!(id), 200, false)?;
    }
    let ConnectInfo(address) = *parts
        .extensions
        .get::<ConnectInfo<SocketAddr>>()
        .ok_or(INTERNAL)?;
    let ip = peer(app, &parts.headers, address);
    let upload = (content_type(&parts.headers) == "multipart/form-data").then_some(body);
    let input = parts
        .extensions
        .remove::<ParsedBody>()
        .map_or_else(|| json!({}), |value| value.0);

    let public = match (method, route) {
        ("GET", "/gifs/preview") => {
            return crate::gifs::preview(
                app,
                &crate::gifs::params(parts.uri.query().unwrap_or_default()),
            )
            .await;
        }
        ("POST", "/auth/passkey/options") => {
            Some(crate::passkeys::options(app, "login", &ip, None, &input).await?)
        }
        ("POST", "/auth/passkey") => {
            Some(crate::passkeys::authenticate(app, &input, &ip, None).await?)
        }
        ("GET", "/auth/config") => {
            Some(json!({"erpOAuthIssuer":app.config.issuer,"chatPublicUrl":app.config.public_url}))
        }
        ("POST", "/auth/oauth") => Some(oauth::login(app, &input, &ip).await?),
        ("POST", "/auth/phone" | "/auth/activate") => {
            Some(auth::phone_login(app, &input, &ip, route.ends_with("activate")).await?)
        }
        ("POST", "/auth/refresh" | "/auth/logout") => {
            Some(auth::refresh(app, &input, route.ends_with("logout"), &ip).await?)
        }
        ("GET", "/sticker-images/{id}") => return crate::stickers::serve(app, &id, &query).await,
        ("GET", "/avatars/{id}") => return files::avatar(app, &id, &query).await,
        ("GET", "/attachments/{id}/file") => {
            return files::download(app, &id, &query, &parts.headers).await;
        }
        _ => None,
    };
    if let Some(value) = public {
        return Ok(Json(wire(app.config.keys.decrypt_json(value))).into_response());
    }
    let allow_locked = matches!(
        route,
        "/me/lock" | "/me/unlock/password" | "/me/unlock/passkey" | "/me/unlock/passkey/options"
    );
    let grant =
        auth::authenticate_session(app, authorization(&parts.headers), &ip, allow_locked).await?;
    if (route.starts_with("/admin/") || (route == "/settings" && method == "PUT"))
        && grant.role != "admin"
    {
        return Err(MEMBER);
    }
    let user = &grant.sub;
    let output = match (method, route) {
        ("GET", "/gifs/search") => crate::gifs::search(app, user, &query).await?,
        ("POST", "/conversations/{id}/gif-attachments") => {
            crate::gifs::attach(app, user, &id, &input["token"]).await?
        }
        ("GET", "/messages/{id}/preview" | "/messages/{id}/preview/image") => {
            let image = route.ends_with("/image");
            return match crate::link_previews::preview(app, user, &id, image).await {
                Err(error) if image && error == MISSING => Ok((
                    StatusCode::NOT_FOUND,
                    [(header::CONTENT_TYPE, "text/html; charset=utf-8")],
                    "Not Found",
                )
                    .into_response()),
                other => other,
            };
        }
        ("POST", "/me/passkeys/options") => {
            crate::passkeys::options(app, "register", &ip, Some(&grant), &input).await?
        }
        ("GET", "/me/passkeys") => crate::passkeys::list(app, user).await?,
        ("POST", "/me/passkeys") => crate::passkeys::register(app, &grant, &input, &ip).await?,
        ("DELETE", "/me/passkeys/{id}") => crate::passkeys::remove(app, user, &id, &ip).await?,
        ("POST", "/me/unlock/passkey/options") => {
            crate::passkeys::options(app, "unlock", &ip, Some(&grant), &input).await?
        }
        ("POST", "/me/unlock/passkey") => {
            crate::passkeys::authenticate(app, &input, &ip, Some(&grant)).await?
        }
        ("GET", "/stickers" | "/admin/sticker-packs") => {
            crate::stickers::list(app, user, route.starts_with("/admin")).await?
        }
        ("GET", "/stickers/{id}/link") => crate::stickers::link(app, user, &id).await?,
        ("POST" | "DELETE", "/me/sticker-packs") => {
            crate::stickers::my_pack(app, user, &input["packId"], method == "POST").await?
        }
        ("POST", "/admin/sticker-packs") => {
            crate::stickers::pack(app, user, None, &input, false).await?
        }
        ("PATCH", "/admin/sticker-packs/{id}") => {
            crate::stickers::pack(app, user, Some(&id), &input, false).await?
        }
        ("DELETE", "/admin/sticker-packs/{id}") => {
            crate::stickers::pack(app, user, Some(&id), &Value::Null, true).await?
        }
        ("PATCH" | "DELETE", "/admin/stickers/{id}") => {
            crate::stickers::manage(
                app,
                &id,
                if method == "DELETE" {
                    &Value::Null
                } else {
                    &input
                },
                method == "DELETE",
            )
            .await?
        }
        ("POST", "/admin/sticker-packs/{id}/cover" | "/admin/sticker-packs/{id}/stickers") => {
            let form =
                Multipart::from_request(Request::from_parts(parts, upload.ok_or(INVALID)?), app)
                    .await
                    .map_err(|_| INVALID)?;
            let (file, fields) =
                files::receive_fields(app, form, crate::stickers::MAX, "file", Some("emoji"))
                    .await?;
            crate::stickers::upload(app, &id, file, &fields["emoji"], route.ends_with("/cover"))
                .await?
        }
        ("POST", "/conversations/{id}/forward") => service::forward(app, user, &id, &input).await?,
        ("GET", "/messages/{id}/reactions") => {
            crate::reactions::people(app, user, &id, query.get("emoji")).await?
        }
        ("POST" | "DELETE", "/messages/{id}/reactions") => {
            crate::reactions::change(
                app,
                user,
                &id,
                (method == "POST").then_some(&input["emoji"]),
            )
            .await?
        }
        ("PUT", "/messages/{id}/poll") => crate::polls::mutate(app, user, &id, &input).await?,
        ("GET", "/channels") => crate::basics::channels(app, user).await?,
        ("POST", "/channels/{id}/join") => crate::basics::join(app, user, &id).await?,
        ("GET" | "PATCH", "/me/privacy") => {
            crate::basics::privacy(app, user, (method == "PATCH").then_some(&input)).await?
        }
        ("GET", "/me/blocks") => crate::basics::blocks(app, user).await?,
        ("PUT" | "DELETE", "/me/blocks/{id}") => {
            crate::basics::block(app, user, &id, method == "PUT").await?
        }
        ("GET", "/users/{id}") => crate::basics::person(app, user, &id).await?,
        ("GET", "/mentions") => service::unread_mentions(app, user).await?,
        ("POST", "/conversations/{id}/hide") => {
            service::hide(app, user, &id, &input["messageIds"]).await?
        }
        ("PUT" | "DELETE", "/conversations/{id}/pins/{message}") => {
            let pin = params.get("message").ok_or(INVALID)?;
            text(&json!(pin), 200, false)?;
            service::pin(app, user, &id, pin, method == "PUT").await?
        }
        ("GET", "/admin/security") => security::settings(app).await?,
        ("PUT", "/admin/security") => security::save_settings(app, &grant, &input, &ip).await?,
        ("GET", "/admin/devices" | "/me/devices") => {
            security::devices(app, route.starts_with("/me/").then_some(user.as_str())).await?
        }
        ("POST", "/admin/devices/{id}" | "/me/devices/{id}") => {
            security::approve(app, &grant, &id, route.starts_with("/admin/")).await?
        }
        ("GET", "/admin/auth-events" | "/me/auth-events") => {
            security::events(
                app,
                route.starts_with("/me/").then_some(user.as_str()),
                &query,
            )
            .await?
        }
        ("GET", "/me/lock") => security::lock_status(app, &grant, None).await?,
        ("PATCH", "/me/idle") => {
            security::lock_status(app, &grant, Some(&input["minutes"])).await?
        }
        ("POST", "/me/lock") => security::lock(app, &grant).await?,
        ("POST", "/me/unlock/password") => {
            security::unlock_password(app, &grant, &input["password"]).await?
        }
        ("GET", "/calls/ice") => calls::ice(user),
        ("GET", "/calls") => {
            calls::history(app, user, text(&query["conversationId"], 200, false)?).await?
        }
        ("GET", "/me/push") => push::config(app)?,
        ("PUT", "/me/push") => push::save(app, &grant.sid, &input).await?,
        ("GET", "/bots" | "/admin/bots") => bots::list(app, route == "/admin/bots").await?,
        ("POST", "/admin/bots") => bots::create(app, user, &input).await?,
        ("PATCH" | "DELETE", "/admin/bots/{id}") | ("POST", "/admin/bots/{id}/token") => {
            bots::manage(app, &id, method, &input).await?
        }
        ("POST", "/admin/bots/{id}/avatar") => {
            let form =
                Multipart::from_request(Request::from_parts(parts, upload.ok_or(INVALID)?), app)
                    .await
                    .map_err(|_| INVALID)?;
            files::upload_avatar(app, &id, form, true).await?;
            json!({"ok":true})
        }
        ("GET", "/conversations/{id}/bot-commands") => bots::commands(app, user, &id).await?,
        ("POST", "/messages/{id}/callback") => {
            bots::callback(app, user, &id, &input["data"]).await?
        }
        ("GET", "/bot-answers/{id}") => bot_api::read_answer(app, user, &id).await?,
        ("GET", "/me") => auth::profile(app, &grant).await?,
        ("PATCH", "/me") => {
            if let Some(body) = upload {
                let form = Multipart::from_request(Request::from_parts(parts, body), app)
                    .await
                    .map_err(|_| INVALID)?;
                files::upload_avatar(app, user, form, false).await?;
                auth::profile(app, &grant).await?
            } else {
                auth::patch_profile(app, &grant, &input, &ip).await?
            }
        }
        ("GET", "/admin/accounts") => auth::accounts(app).await?,
        ("POST", "/admin/accounts") => auth::create_account(app, &input).await?,
        ("PATCH", "/admin/accounts") => auth::patch_account(app, &input).await?,
        ("POST", "/admin/channels") => service::create_channel(app, user, &input).await?,
        ("GET", "/conversations/saved") => service::saved(app, user).await?,
        ("GET", "/conversations") => service::list_conversations(app, user).await?,
        ("POST", "/conversations") => service::create(app, user, &input).await?,
        ("PATCH", "/conversations/{id}") => service::update(app, user, &id, &input).await?,
        ("PATCH", "/conversations/{id}/me") => service::update_me(app, user, &id, &input).await?,
        ("POST" | "DELETE", "/conversations/{id}/members") => {
            service::change_members(app, user, &id, &input, method == "DELETE").await?
        }
        ("GET", "/conversations/{id}/messages") => {
            service::list_messages(app, user, &id, &query).await?
        }
        ("POST", "/conversations/{id}/messages") => service::send(app, user, &id, &input).await?,
        ("GET", "/messages/{id}") => service::get_message(app, user, &id).await?,
        ("PATCH" | "DELETE", "/messages/{id}") => {
            service::edit(app, user, &id, &input, method == "DELETE").await?
        }
        ("POST", "/conversations/{id}/read") => service::mark_read(app, user, &id, &input).await?,
        ("POST", "/conversations/{id}/typing") => service::typing(app, user, &id).await?,
        ("GET", "/conversations/{id}/archive") => {
            service::list_archive(app, user, &id, &query).await?
        }
        ("GET", "/search") => service::search(app, user, &query).await?,
        ("GET", "/users") => service::users(app, &query).await?,
        ("GET", "/settings") => service::settings(app).await?,
        ("PUT", "/settings") => service::update_settings(app, &input).await?,
        ("GET", "/attachments/{id}") => files::link(app, &id, user).await?,
        ("GET", "/conversations/{id}/attachments") => {
            service::list_attachments(app, user, &id, &query).await?
        }
        ("POST", "/conversations/{id}/attachments") => {
            let form =
                Multipart::from_request(Request::from_parts(parts, upload.ok_or(INVALID)?), app)
                    .await
                    .map_err(|_| INVALID)?;
            files::upload(app, user, &id, form, query["voice"] == "1").await?
        }
        _ => return Err(MISSING),
    };
    Ok(Json(wire(app.config.keys.decrypt_json(output))).into_response())
}

fn wire(mut value: Value) -> Value {
    fn visit(value: &mut Value) {
        match value {
            Value::Array(rows) => rows.iter_mut().for_each(visit),
            Value::Object(fields) => {
                for (key, value) in fields {
                    match key.as_str() {
                        "created_at" | "edited_at" | "recalled_at" | "expires_at"
                        | "last_seen_at" | "phone_verified_at" | "last_message_at"
                        | "muted_until" | "started_at" | "answered_at" | "ended_at"
                        | "closed_at" => {
                            if let Some(time) = value
                                .as_str()
                                .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
                            {
                                *value = json!(
                                    time.with_timezone(&chrono::Utc)
                                        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
                                );
                            }
                        }
                        "conversations" | "messages" | "accounts" | "sessions" | "calls"
                        | "events" | "poll" => visit(value),
                        _ => {}
                    }
                }
            }
            _ => {}
        }
    }
    visit(&mut value);
    value
}

const IMPLEMENTED: &[(&str, &str)] = &[
    ("GET", "/sticker-images/{id}"),
    ("GET", "/admin/accounts"),
    ("PATCH", "/admin/accounts"),
    ("POST", "/admin/accounts"),
    ("POST", "/admin/channels"),
    ("GET", "/attachments/{id}"),
    ("GET", "/attachments/{id}/file"),
    ("POST", "/auth/activate"),
    ("GET", "/auth/config"),
    ("POST", "/auth/logout"),
    ("POST", "/auth/phone"),
    ("POST", "/auth/refresh"),
    ("GET", "/avatars/{id}"),
    ("GET", "/conversations"),
    ("POST", "/conversations"),
    ("GET", "/conversations/saved"),
    ("PATCH", "/conversations/{id}"),
    ("GET", "/conversations/{id}/archive"),
    ("GET", "/conversations/{id}/attachments"),
    ("POST", "/conversations/{id}/attachments"),
    ("PATCH", "/conversations/{id}/me"),
    ("DELETE", "/conversations/{id}/members"),
    ("POST", "/conversations/{id}/members"),
    ("GET", "/conversations/{id}/messages"),
    ("POST", "/conversations/{id}/messages"),
    ("POST", "/conversations/{id}/read"),
    ("POST", "/conversations/{id}/typing"),
    ("GET", "/me"),
    ("PATCH", "/me"),
    ("DELETE", "/messages/{id}"),
    ("GET", "/messages/{id}"),
    ("PATCH", "/messages/{id}"),
    ("GET", "/search"),
    ("GET", "/settings"),
    ("PUT", "/settings"),
    ("GET", "/users"),
    ("GET", "/admin/bots"),
    ("POST", "/admin/bots"),
    ("DELETE", "/admin/bots/{id}"),
    ("PATCH", "/admin/bots/{id}"),
    ("POST", "/admin/bots/{id}/avatar"),
    ("POST", "/admin/bots/{id}/token"),
    ("POST", "/auth/oauth"),
    ("GET", "/bot-answers/{id}"),
    ("GET", "/bots"),
    ("GET", "/calls"),
    ("GET", "/calls/ice"),
    ("GET", "/conversations/{id}/bot-commands"),
    ("GET", "/me/push"),
    ("PUT", "/me/push"),
    ("POST", "/messages/{id}/callback"),
    ("GET", "/admin/auth-events"),
    ("GET", "/admin/devices"),
    ("POST", "/admin/devices/{id}"),
    ("GET", "/admin/security"),
    ("PUT", "/admin/security"),
    ("GET", "/me/auth-events"),
    ("GET", "/me/devices"),
    ("POST", "/me/devices/{id}"),
    ("PATCH", "/me/idle"),
    ("GET", "/me/lock"),
    ("POST", "/me/lock"),
    ("POST", "/me/unlock/password"),
    ("GET", "/channels"),
    ("POST", "/channels/{id}/join"),
    ("POST", "/conversations/{id}/hide"),
    ("DELETE", "/conversations/{id}/pins/{message}"),
    ("PUT", "/conversations/{id}/pins/{message}"),
    ("GET", "/me/blocks"),
    ("DELETE", "/me/blocks/{id}"),
    ("PUT", "/me/blocks/{id}"),
    ("GET", "/me/privacy"),
    ("PATCH", "/me/privacy"),
    ("GET", "/mentions"),
    ("GET", "/users/{id}"),
    ("PUT", "/messages/{id}/poll"),
    ("DELETE", "/messages/{id}/reactions"),
    ("GET", "/messages/{id}/reactions"),
    ("POST", "/messages/{id}/reactions"),
    ("POST", "/conversations/{id}/forward"),
    ("GET", "/admin/sticker-packs"),
    ("POST", "/admin/sticker-packs"),
    ("DELETE", "/admin/sticker-packs/{id}"),
    ("PATCH", "/admin/sticker-packs/{id}"),
    ("POST", "/admin/sticker-packs/{id}/cover"),
    ("POST", "/admin/sticker-packs/{id}/stickers"),
    ("DELETE", "/admin/stickers/{id}"),
    ("PATCH", "/admin/stickers/{id}"),
    ("DELETE", "/me/sticker-packs"),
    ("POST", "/me/sticker-packs"),
    ("GET", "/stickers"),
    ("GET", "/stickers/{id}/link"),
    ("POST", "/auth/passkey"),
    ("POST", "/auth/passkey/options"),
    ("GET", "/me/passkeys"),
    ("POST", "/me/passkeys"),
    ("POST", "/me/passkeys/options"),
    ("DELETE", "/me/passkeys/{id}"),
    ("POST", "/me/unlock/passkey"),
    ("POST", "/me/unlock/passkey/options"),
    ("GET", "/messages/{id}/preview"),
    ("GET", "/messages/{id}/preview/image"),
    ("POST", "/conversations/{id}/gif-attachments"),
    ("GET", "/gifs/preview"),
    ("GET", "/gifs/search"),
];
