use crate::{State, config, core::*, db, identity};
use axum::{
    body::Body,
    extract::Multipart,
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use std::{
    path::{Component, Path, PathBuf},
    pin::Pin,
};
use tokio::{
    fs,
    io::{AsyncRead, AsyncReadExt, AsyncSeekExt, AsyncWriteExt},
};
use tokio_util::io::ReaderStream;

pub type Reader = Pin<Box<dyn AsyncRead + Send>>;
type Range = (u64, u64);
pub struct Storage {
    root: PathBuf,
    #[cfg(feature = "s3")]
    proxy_downloads: bool,
    #[cfg(feature = "s3")]
    s3: Option<(aws_sdk_s3::Client, String)>,
}
impl Storage {
    pub fn new(root: PathBuf) -> Result<Self> {
        let settings = config::read("AWS_ACCESS_KEY_ID")
            .zip(config::read("AWS_SECRET_ACCESS_KEY"))
            .zip(config::read("S3_BUCKET_NAME").or_else(|| config::read("AWS_S3_BUCKET")));
        #[cfg(not(feature = "s3"))]
        if settings.is_some() {
            return Err(INVALID);
        }
        #[cfg(feature = "s3")]
        let s3 = settings.map(|((access, secret), bucket)| {
            use aws_sdk_s3::config::{
                BehaviorVersion, Builder, Credentials, Region, RequestChecksumCalculation,
                ResponseChecksumValidation,
            };
            let region = config::read("AWS_REGION")
                .or_else(|| config::read("AWS_DEFAULT_REGION"))
                .unwrap_or_else(|| "ap-southeast-1".into());
            let mut builder = Builder::new()
                .behavior_version(BehaviorVersion::latest())
                .region(Region::new(region))
                .credentials_provider(Credentials::new(access, secret, None, None, "HLchat"))
                .force_path_style(config::flag("S3_FORCE_PATH_STYLE"))
                // SDK >= 1.69 mặc định gửi checksum CRC32 dạng aws-chunked có trailer; Garage (và nhiều S3 tự host)
                // trả 400 "Invalid payload signature" → chỉ gửi / kiểm checksum khi API bắt buộc.
                .request_checksum_calculation(RequestChecksumCalculation::WhenRequired)
                .response_checksum_validation(ResponseChecksumValidation::WhenRequired);
            if let Some(endpoint) = config::read("S3_ENDPOINT") {
                builder = builder.endpoint_url(endpoint);
            }
            (aws_sdk_s3::Client::from_conf(builder.build()), bucket)
        });
        Ok(Self {
            root,
            #[cfg(feature = "s3")]
            s3,
            #[cfg(feature = "s3")]
            proxy_downloads: config::flag("S3_PROXY_DOWNLOADS"),
        })
    }

    pub fn remote(&self) -> bool {
        #[cfg(feature = "s3")]
        {
            self.s3.is_some()
        }
        #[cfg(not(feature = "s3"))]
        {
            false
        }
    }

    fn path(&self, key: &str) -> Result<PathBuf> {
        if key.is_empty()
            || key.contains('\0')
            || Path::new(key)
                .components()
                .any(|p| !matches!(p, Component::Normal(_)))
        {
            return Err(MISSING);
        }
        Ok(self.root.join(key))
    }

    pub async fn open(&self, key: &str, range: Option<Range>) -> Result<Reader> {
        #[cfg(feature = "s3")]
        if let Some((client, bucket)) = &self.s3 {
            let response = client
                .get_object()
                .bucket(bucket)
                .key(key)
                .set_range(range.map(|(start, end)| format!("bytes={start}-{end}")))
                .send()
                .await
                .map_err(|error| {
                    if error.as_service_error().is_some_and(|e| e.is_no_such_key())
                        || error
                            .raw_response()
                            .is_some_and(|response| response.status().as_u16() == 404)
                    {
                        MISSING
                    } else {
                        INTERNAL
                    }
                })?;
            return Ok(Box::pin(response.body.into_async_read()));
        }
        let mut file = fs::File::open(self.path(key)?).await.map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                MISSING
            } else {
                INTERNAL
            }
        })?;
        if let Some((start, end)) = range {
            file.seek(std::io::SeekFrom::Start(start)).await?;
            return Ok(Box::pin(file.take(end - start + 1)));
        }
        Ok(Box::pin(file))
    }

    pub async fn put(&self, key: &str, source: &Path, mime: &str) -> Result<()> {
        #[cfg(feature = "s3")]
        if let Some((client, bucket)) = &self.s3 {
            let body = aws_sdk_s3::primitives::ByteStream::from_path(source)
                .await
                .map_err(|_| INTERNAL)?;
            let size = i64::try_from(fs::metadata(source).await?.len()).map_err(|_| INTERNAL)?;
            client
                .put_object()
                .bucket(bucket)
                .key(key)
                .body(body)
                .content_type(mime)
                .content_length(size)
                .set_cache_control((mime == "application/gzip").then(|| "private, no-store".into()))
                .send()
                .await
                .map_err(|error| {
                    tracing::warn!(error = %aws_sdk_s3::error::DisplayErrorContext(&error), "S3 put_object failed");
                    INTERNAL
                })?;
            return Ok(());
        }
        let _ = mime;
        let path = self.path(key)?;
        fs::create_dir_all(path.parent().ok_or(INTERNAL)?).await?;
        fs::copy(source, path).await?;
        Ok(())
    }

    pub async fn delete(&self, key: &str) -> Result<()> {
        #[cfg(feature = "s3")]
        if let Some((client, bucket)) = &self.s3 {
            client
                .delete_object()
                .bucket(bucket)
                .key(key)
                .send()
                .await
                .map_err(|_| INTERNAL)?;
            return Ok(());
        }
        match fs::remove_file(self.path(key)?).await {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error.into()),
        }
    }
}

pub struct Upload {
    pub(crate) file: tempfile::NamedTempFile,
    pub(crate) name: String,
    pub mime: String,
    pub(crate) size: i64,
}
pub async fn receive(
    app: &State,
    form: Multipart,
    limit: i64,
    file_field: &str,
) -> Result<(Upload, Value)> {
    receive_fields(app, form, limit, file_field, None).await
}

pub async fn receive_fields(
    app: &State,
    mut form: Multipart,
    limit: i64,
    file_field: &str,
    include: Option<&str>,
) -> Result<(Upload, Value)> {
    let mut upload = None;
    let mut fields = serde_json::Map::new();
    let mut field_count = 0;
    while let Some(mut field) = form.next_field().await.map_err(|_| INVALID)? {
        let Some(name) = field.file_name().filter(|name| !name.is_empty()) else {
            if file_field != "file" || include.is_some_and(|name| field.name() == Some(name)) {
                field_count += 1;
                if field_count > 20 {
                    return Err(INVALID);
                }
                let name = field.name().ok_or(INVALID)?.to_owned();
                let mut value = Vec::new();
                while let Some(chunk) = field.chunk().await.map_err(|_| INVALID)? {
                    if value.len() + chunk.len() > 64 * 1024 {
                        return Err(INVALID);
                    }
                    value.extend_from_slice(&chunk);
                }
                let value = json!(String::from_utf8_lossy(&value));
                match fields.entry(name) {
                    serde_json::map::Entry::Vacant(entry) => {
                        entry.insert(value);
                    }
                    serde_json::map::Entry::Occupied(mut entry) => {
                        let old = entry.get_mut();
                        if let Some(values) = old.as_array_mut() {
                            values.push(value);
                        } else {
                            *old = json!([old.take(), value]);
                        }
                    }
                }
            }
            continue;
        };
        if field.name() != Some(file_field) || upload.is_some() {
            return Err(INVALID);
        }
        let name = name.rsplit(['/', '\\']).next().ok_or(INVALID)?.to_owned();
        let mime = field
            .content_type()
            .unwrap_or("application/octet-stream")
            .to_owned();
        let file = tempfile::Builder::new()
            .prefix("upload-")
            .tempfile_in(&app.config.temporary)?;
        let mut writer = fs::File::from_std(file.reopen()?);
        let mut size = 0;
        while let Some(chunk) = field.chunk().await.map_err(|_| INVALID)? {
            size += chunk.len() as i64;
            // Drain the bounded multipart body so an early response does not reset
            // the client's upload. Stop writing as soon as the file exceeds its limit.
            if size <= limit {
                writer.write_all(&chunk).await?;
            }
        }
        writer.flush().await?;
        upload = Some(Upload {
            file,
            name,
            mime,
            size,
        });
    }
    Ok((
        upload.filter(|file| file.size <= limit).ok_or(INVALID)?,
        Value::Object(fields),
    ))
}
fn clean_name(input: &str) -> String {
    input
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '_' | '-') {
                c
            } else {
                '_'
            }
        })
        .collect()
}
fn key(folder: &str, name: &str, mime: &str) -> String {
    let fallback = match mime {
        "image/png" => "png",
        "image/jpeg" => "jpg",
        "image/webp" => "webp",
        "image/gif" => "gif",
        "image/svg+xml" => "svg",
        "application/pdf" => "pdf",
        _ => "bin",
    };
    let (base, ext) = name
        .rsplit_once('.')
        .filter(|(base, _)| !base.is_empty())
        .unwrap_or((name, fallback));
    let suffix: String = rand::random::<[u8; 6]>()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    format!(
        "{folder}/{}_{}_{}.{}",
        chrono::Utc::now().timestamp_millis(),
        suffix,
        clean_name(base),
        ext
    )
}
async fn voice(path: &Path, head: &[u8]) -> Result<(&'static str, &'static str, f64)> {
    use std::process::Stdio;
    let (container, decoder, mime, name) = if head.starts_with(&[0x1a, 0x45, 0xdf, 0xa3]) {
        ("matroska", "opus", "audio/webm", "voice.webm")
    } else if head.len() >= 16 && &head[4..8] == b"ftyp" {
        ("mov", "aac", "audio/mp4", "voice.m4a")
    } else {
        return Err(INVALID);
    };
    let mut command = tokio::process::Command::new("ffmpeg");
    command.args([
        "-nostdin",
        "-v",
        "error",
        "-xerror",
        "-protocol_whitelist",
        "file",
    ]);
    if container == "mov" {
        command.args(["-enable_drefs", "0"]);
    }
    let mut child = command
        .args(["-f", container, "-c:a", decoder, "-i"])
        .arg(path)
        .args([
            "-map",
            "0:a:0",
            "-t",
            "301",
            "-ac",
            "1",
            "-af",
            "aresample=8000:async=1:first_pts=0",
            "-f",
            "s16le",
            "pipe:1",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| INVALID)?;
    let mut output = child.stdout.take().ok_or(INTERNAL)?;
    let size = tokio::time::timeout(std::time::Duration::from_secs(10), async {
        let size = tokio::io::copy(&mut output, &mut tokio::io::sink())
            .await
            .map_err(|_| INVALID)?;
        if !child.wait().await.map_err(|_| INVALID)?.success() || size == 0 || size > 300 * 16_000 {
            return Err(INVALID);
        }
        Ok(size)
    })
    .await
    .map_err(|_| INVALID)??;
    Ok((mime, name, size as f64 / 16_000.0))
}
pub async fn upload(
    app: &State,
    user: &str,
    conv: &str,
    form: Multipart,
    is_voice: bool,
) -> Result {
    db::member(&mut *app.db.acquire().await?, conv, user, false).await?;
    let (file, _) = receive(app, form, 50 * 1024 * 1024, "file").await?;
    store_upload(app, user, conv, file, is_voice).await
}
pub fn animation_type(head: &[u8]) -> Option<(&'static str, &'static str)> {
    if head.len() >= 13 && (head.starts_with(b"GIF87a") || head.starts_with(b"GIF89a")) {
        Some(("image/gif", ".gif"))
    } else if head.len() >= 16
        && &head[4..8] == b"ftyp"
        && (matches!(
            &head[8..12],
            b"isom" | b"mp41" | b"mp42" | b"avc1" | b"M4V "
        ) || (&head[8..11] == b"iso" && (b'2'..=b'9').contains(&head[11])))
    {
        Some(("video/mp4", ".mp4"))
    } else {
        None
    }
}

const GIF_AVATAR_LIMIT: u64 = 10 * 1024 * 1024;

fn validate_gif_avatar(head: &[u8], size: u64) -> Result<()> {
    (size <= GIF_AVATAR_LIMIT && matches!(head.get(..6), Some(b"GIF87a" | b"GIF89a")))
        .then_some(())
        .ok_or(INVALID)
}

pub async fn validate_group_avatar(storage: &Storage, key: &str, mime: &str) -> Result<()> {
    if mime == "image/gif" {
        let mut bytes = Vec::new();
        storage
            .open(key, None)
            .await
            .map_err(|error| if error.1 == 404 { INVALID } else { error })?
            .take(GIF_AVATAR_LIMIT + 1)
            .read_to_end(&mut bytes)
            .await?;
        return validate_gif_avatar(&bytes, bytes.len() as u64);
    }
    let reader = storage
        .open(key, Some((0, 511)))
        .await
        .map_err(|error| if error.1 == 404 { INVALID } else { error })?;
    let mut head = Vec::with_capacity(512);
    reader.take(512).read_to_end(&mut head).await?;
    let valid = match mime {
        "image/png" => head.starts_with(b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR") && head.len() >= 33,
        "image/jpeg" => head.starts_with(b"\xff\xd8\xff"),
        "image/webp" => {
            head.starts_with(b"RIFF")
                && matches!(
                    head.get(8..16),
                    Some(b"WEBPVP8 " | b"WEBPVP8L" | b"WEBPVP8X")
                )
        }
        "image/avif" => {
            head.get(4..8) == Some(b"ftyp") && head.len() >= 16 && {
                let box_size =
                    u32::from_be_bytes(head[..4].try_into().map_err(|_| INVALID)?) as usize;
                let is_avif = |brand: &[u8]| matches!(brand, b"avif" | b"avis");
                box_size >= 16
                    && (is_avif(&head[8..12])
                        || head[16..box_size.min(head.len())]
                            .chunks_exact(4)
                            .any(is_avif))
            }
        }
        _ => false,
    };
    valid.then_some(()).ok_or(INVALID)
}

pub async fn store_upload(
    app: &State,
    user: &str,
    conv: &str,
    mut file: Upload,
    is_voice: bool,
) -> Result {
    let mut reader = fs::File::open(file.file.path()).await?.take(16);
    let mut head = Vec::with_capacity(16);
    reader.read_to_end(&mut head).await?;
    let duration = if is_voice {
        let (mime, name, duration) = voice(file.file.path(), &head).await?;
        file.mime = mime.into();
        file.name = name.into();
        Some(duration)
    } else {
        let animation = animation_type(&head);
        let lower = file.name.to_ascii_lowercase();
        let claims = lower.ends_with(".gif")
            || lower.ends_with(".mp4")
            || matches!(file.mime.as_str(), "image/gif" | "video/mp4");
        if let Some((mime, ext)) = animation {
            if file.size > 8 * 1024 * 1024 {
                return Err(INVALID);
            }
            file.mime = mime.into();
            if !lower.ends_with(ext) {
                file.name.push_str(ext);
            }
        } else if claims {
            return Err(INVALID);
        }
        None
    };
    let folder = conv
        .split('/')
        .map(clean_name)
        .filter(|segment| segment.bytes().any(|b| b != b'_'))
        .collect::<Vec<_>>()
        .join("/");
    // Keep the extension used by media handling, without embedding the user's filename.
    let object_name = file.name.rsplit_once('.').map_or_else(
        || "attachment".to_owned(),
        |(_, extension)| format!("attachment.{extension}"),
    );
    let key = key(&format!("chat/{folder}"), &object_name, &file.mime);
    app.storage.put(&key, file.file.path(), &file.mime).await?;
    let result: Result<()> = async {
        let mut tx = app.db.begin().await?;
        db::member(&mut tx,conv,user,true).await?;
        sqlx::query("INSERT INTO chat_attachments(id,conversation_id,uploaded_by,s3_key,file_name,file_size,mime_type,voice_duration)
            VALUES($1,$2,$3,$4,$5,$6,$7,$8::double precision)")
            .bind(id()).bind(conv).bind(user).bind(&key).bind(app.config.keys.encrypt(crate::crypto_store::FILE_NAME, &file.name)?).bind(file.size)
            .bind(&file.mime).bind(duration).execute(&mut *tx).await?;
        tx.commit().await?;
        Ok(())
    }.await;
    if result.is_err() {
        let _ = app.storage.delete(&key).await;
    }
    result?;
    Ok(json!({"key":key}))
}

fn avatar_mime(extension: &str) -> Option<&'static str> {
    match extension {
        "png" => Some("image/png"),
        "jpg" => Some("image/jpeg"),
        "webp" => Some("image/webp"),
        "gif" => Some("image/gif"),
        _ => None,
    }
}
pub async fn upload_avatar(app: &State, user: &str, form: Multipart, bot: bool) -> Result<()> {
    let (file, _) = receive(app, form, 20 * 1024 * 1024, "file").await?;
    let ext = match file.mime.as_str() {
        "image/png" => "png",
        "image/jpeg" => "jpg",
        "image/webp" => "webp",
        "image/gif" => {
            let mut head = Vec::new();
            fs::File::open(file.file.path())
                .await?
                .take(6)
                .read_to_end(&mut head)
                .await?;
            validate_gif_avatar(&head, file.size as u64)?;
            "gif"
        }
        _ => return Err(INVALID),
    };
    let key = key(
        &format!("chat/avatars/{}", clean_name(user)),
        &format!("avatar.{ext}"),
        &file.mime,
    );
    let mut storage_started = false;
    let result: Result<Option<String>> = async {
        let mut tx = app.db.begin().await?;
        let (old, source): (Option<String>, String) = sqlx::query_as("SELECT avatar_key,profile_source FROM chat_accounts WHERE id=$1 AND is_bot=$2 AND ($2 OR status='active') FOR UPDATE")
            .bind(user).bind(bot).fetch_optional(&mut *tx).await?.ok_or(if bot {MISSING} else {MEMBER})?;
        if !bot && source == "erp" {
            return Err(crate::auth::ERP_MANAGED);
        }
        storage_started = true;
        app.storage.put(&key, file.file.path(), &file.mime).await?;
        sqlx::query("UPDATE chat_accounts SET avatar_key=$2 WHERE id=$1").bind(user).bind(&key).execute(&mut *tx).await?;
        tx.commit().await?;
        Ok(old)
    }.await;
    if result.is_err() && storage_started {
        let _ = app.storage.delete(&key).await;
    }
    if let Some(old) = result?.filter(|old| old.starts_with(&format!("chat/avatars/{user}/"))) {
        let _ = app.storage.delete(&old).await;
    }
    Ok(())
}

async fn download_erp_avatar(
    app: &State,
    url: &str,
) -> Result<(tempfile::NamedTempFile, &'static str, &'static str)> {
    const LIMIT: usize = 2 * 1024 * 1024;
    let url = reqwest::Url::parse(url).map_err(|_| INVALID)?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err(INVALID);
    }
    // ERP can return signed links on its configured internal origin.
    let trusted = [
        Some(app.config.issuer.clone()),
        config::read("ERP_INTERNAL_URL"),
        config::read("ERP_OAUTH_TOKEN_URL"),
    ]
    .into_iter()
    .flatten()
    .filter_map(|origin| reqwest::Url::parse(&origin).ok())
    .any(|origin| origin.origin() == url.origin());
    let client = if trusted {
        crate::oauth::client(8).build().map_err(|_| INTERNAL)?
    } else {
        crate::bot_webhook::public_client(&url, true).await?
    };
    let mut response = client.get(url).send().await.map_err(|_| INVALID)?;
    if !response.status().is_success()
        || response.content_length().is_some_and(|n| n > LIMIT as u64)
    {
        return Err(INVALID);
    }
    let file = tempfile::Builder::new()
        .prefix("erp-avatar-")
        .tempfile_in(&app.config.temporary)?;
    let mut writer = fs::File::from_std(file.reopen()?);
    let mut size = 0;
    let mut head = Vec::with_capacity(16);
    while let Some(chunk) = response.chunk().await.map_err(|_| INVALID)? {
        size += chunk.len();
        if size > LIMIT {
            return Err(INVALID);
        }
        head.extend_from_slice(&chunk[..chunk.len().min(16 - head.len())]);
        writer.write_all(&chunk).await?;
    }
    writer.flush().await?;
    let ext = if head.starts_with(b"\xff\xd8\xff") {
        "jpg"
    } else if head.starts_with(b"\x89PNG\r\n\x1a\n") {
        "png"
    } else if head.starts_with(b"RIFF")
        && head
            .get(8..16)
            .is_some_and(|tag| matches!(tag, b"WEBPVP8 " | b"WEBPVP8L" | b"WEBPVP8X"))
    {
        "webp"
    } else {
        return Err(INVALID);
    };
    Ok((file, ext, avatar_mime(ext).ok_or(INVALID)?))
}

pub(crate) enum ErpAvatar {
    Keep,
    Remove,
    Replace(tempfile::NamedTempFile, &'static str, &'static str),
}

pub(crate) async fn fetch_erp_avatar(
    app: &State,
    db: &mut sqlx::PgConnection,
    erp: &str,
    profile: &Value,
) -> Result<ErpAvatar> {
    match profile.get("avatar_url") {
        Some(Value::Null) => Ok(ErpAvatar::Remove),
        Some(Value::String(url)) => {
            let Some(version) = profile["avatar_version"].as_str().filter(|v| !v.is_empty()) else {
                return Ok(ErpAvatar::Keep);
            };
            let unchanged: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM chat_accounts
                WHERE erp_user_id=$1 AND erp_avatar_version=$2)",
            )
            .bind(erp)
            .bind(version)
            .fetch_one(db)
            .await?;
            if unchanged {
                return Ok(ErpAvatar::Keep);
            }
            let result = tokio::time::timeout(
                std::time::Duration::from_secs(8),
                download_erp_avatar(app, url),
            )
            .await;
            match result {
                Ok(Ok((file, ext, mime))) => Ok(ErpAvatar::Replace(file, ext, mime)),
                _ => {
                    tracing::warn!("ERP avatar download failed");
                    Ok(ErpAvatar::Keep)
                }
            }
        }
        _ => Ok(ErpAvatar::Keep),
    }
}

pub(crate) async fn commit_erp_profile(
    app: &State,
    mut tx: sqlx::Transaction<'_, sqlx::Postgres>,
    account: &Value,
    profile: &Value,
    avatar: ErpAvatar,
) -> Result<()> {
    let user = account["id"].as_str().ok_or(INTERNAL)?;
    if let Some(title) = profile.get("job_title")
        && (title.is_null() || title.is_string())
    {
        sqlx::query("UPDATE chat_accounts SET job_title=$2 WHERE id=$1")
            .bind(user)
            .bind(title.as_str())
            .execute(&mut *tx)
            .await?;
    }
    let version = profile["avatar_version"].as_str().filter(|v| !v.is_empty());
    let mut replacement = None;
    let remove = account["profile_source"] == "erp" && matches!(avatar, ErpAvatar::Remove);
    if account["profile_source"] == "erp"
        && let ErpAvatar::Replace(file, ext, mime) = avatar
    {
        let key = key(
            &format!("chat/avatars/{user}"),
            &format!("avatar.{ext}"),
            mime,
        );
        if app.storage.put(&key, file.path(), mime).await.is_ok() {
            replacement = Some(key);
        } else {
            tracing::warn!(account_id = user, "ERP avatar storage failed");
            let _ = app.storage.delete(&key).await;
        }
    }
    let changed = remove || replacement.is_some();
    let result: Result<()> = async {
        if changed {
            sqlx::query("UPDATE chat_accounts SET avatar_key=$2,erp_avatar_version=$3 WHERE id=$1")
                .bind(user)
                .bind(replacement.as_deref())
                .bind(version.filter(|_| !remove))
                .execute(&mut *tx)
                .await?;
        }
        tx.commit().await?;
        Ok(())
    }
    .await;
    if result.is_err() {
        if let Some(key) = replacement {
            let _ = app.storage.delete(&key).await;
        }
    } else if changed
        && let Some(old) = account["avatar_key"].as_str()
        && old.starts_with(&format!("chat/avatars/{user}/"))
    {
        let _ = app.storage.delete(old).await;
    }
    result
}

async fn attachment(app: &State, id: &str, user: &str) -> Result {
    let mut tx = app.db.begin().await?;
    let conv: String =
        sqlx::query_scalar("SELECT conversation_id FROM chat_attachments WHERE id=$1")
            .bind(id)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or(MISSING)?;
    db::member(&mut tx, &conv, user, true).await?;
    let file = sqlx::query_scalar("SELECT to_jsonb(a) || jsonb_build_object('group_avatar', a.message_id IS NULL AND c.avatar_key=a.s3_key)
        FROM chat_attachments a JOIN chat_conversations c ON c.id=a.conversation_id
        WHERE a.id=$1 AND a.revoked_at IS NULL AND (a.message_id IS NOT NULL OR c.avatar_key=a.s3_key)
        AND NOT EXISTS(SELECT 1 FROM chat_hidden_messages h WHERE h.account_id=$2 AND h.message_id=a.message_id)")
        .bind(id).bind(user).fetch_optional(&mut *tx).await?.ok_or(MISSING)?;
    tx.commit().await?;
    Ok(file)
}

fn signature(secret: &str, id: &str, user: &str, exp: &str) -> String {
    identity::mac(secret, &json!(["chat-file", id, user, exp]).to_string())
}
fn bot_signature(secret: &str, id: &str, bot: &str, exp: &str) -> String {
    identity::mac(secret, &json!(["chat-bot-file", id, bot, exp]).to_string())
}

async fn bot_attachment(app: &State, id: &str, bot: &str) -> Result {
    attachment(app, id, bot)
        .await
        .map_err(|err| if err.1 == 403 { MISSING } else { err })
}

pub async fn bot_file(app: &State, id: &str, bot: &str) -> Result {
    let file = bot_attachment(app, id, bot).await?;
    let exp = (identity::now() + 600).to_string();
    let sig = bot_signature(&app.config.secret, id, bot, &exp);
    Ok(
        json!({"file_id": id, "file_size": file["file_size"], "file_path": format!("{id}.{exp}.{sig}")}),
    )
}

pub async fn bot_download(app: &State, path: &str, bot: &str) -> Result<Response> {
    let (payload, sig) = path.rsplit_once('.').ok_or(MISSING)?;
    let (id, exp) = payload.rsplit_once('.').ok_or(MISSING)?;
    if !valid_exp(exp) || !identity::equal(&bot_signature(&app.config.secret, id, bot, exp), sig) {
        return Err(MISSING);
    }
    let file = bot_attachment(app, id, bot).await?;
    let reader = app
        .storage
        .open(file["s3_key"].as_str().ok_or(INTERNAL)?, None)
        .await?;
    let mut response = streamed(reader, "application/octet-stream")?;
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        axum::http::HeaderValue::from_static("private, no-store"),
    );
    Ok(response)
}

fn valid_exp(exp: &str) -> bool {
    exp.len() == 10
        && exp.bytes().all(|b| b.is_ascii_digit())
        && exp.parse::<i64>().is_ok_and(|n| n > identity::now())
}
pub fn avatar_link(app: &State, id: &str, key: Option<&str>) -> Option<String> {
    let key = key.filter(|key| key.starts_with(&format!("chat/avatars/{id}/")))?;
    let exp = (identity::now() + 300).to_string();
    let sig = signature(&app.config.secret, &format!("avatar:{key}"), id, &exp);
    Some(format!(
        "/chat-api/avatars/{}?exp={exp}&sig={sig}",
        encode_component(id)
    ))
}
pub async fn directory_avatar(app: &State, value: Option<&str>) -> Option<String> {
    let value = value?;
    if let Some(id) = value
        .strip_prefix("chat/avatars/")
        .and_then(|rest| rest.split('/').next())
    {
        return avatar_link(app, id, Some(value));
    }
    #[cfg(feature = "s3")]
    {
        if app.storage.proxy_downloads
            || value.starts_with("data:")
            || value.contains("ui-avatars.com")
            || value.contains("gravatar.com")
        {
            return None;
        }
        let (client, bucket) = app.storage.s3.as_ref()?;
        let url = value.split('?').next()?;
        let extracted = if let Some((_, key)) = url
            .split_once("/api/files/download/")
            .filter(|(_, key)| !key.is_empty())
        {
            key
        } else {
            let start = [url.find("avatars/"), url.find("documents/")]
                .into_iter()
                .flatten()
                .min()?;
            url[start..]
                .split(|c: char| c.is_whitespace() || c == '#')
                .next()?
        };
        let key = percent_encoding::percent_decode_str(extracted)
            .decode_utf8()
            .ok()?;
        let path = app.storage.path(&key).ok()?;
        let root = path
            .strip_prefix(&app.storage.root)
            .ok()?
            .components()
            .next()?;
        if matches!(root,Component::Normal(name) if name=="chat" || name=="chat-archive" || name=="hr-face")
        {
            return None;
        }
        let mut request = client.get_object().bucket(bucket).key(key.as_ref());
        if key.rsplit_once('.').is_some_and(|(_, ext)| {
            matches!(
                ext.to_ascii_lowercase().as_str(),
                "htm" | "html" | "xhtml" | "svg" | "xml" | "js" | "mjs"
            )
        }) {
            request = request
                .response_content_disposition("attachment")
                .response_content_type("application/octet-stream");
        }
        let expiry = aws_sdk_s3::presigning::PresigningConfig::expires_in(
            std::time::Duration::from_secs(604800),
        )
        .ok()?;
        request
            .presigned(expiry)
            .await
            .ok()
            .map(|request| request.uri().to_string())
    }
    #[cfg(not(feature = "s3"))]
    None
}
pub fn encode_component(value: &str) -> String {
    const COMPONENT: &percent_encoding::AsciiSet = &percent_encoding::NON_ALPHANUMERIC
        .remove(b'-')
        .remove(b'_')
        .remove(b'.')
        .remove(b'!')
        .remove(b'~')
        .remove(b'*')
        .remove(b'\'')
        .remove(b'(')
        .remove(b')');
    percent_encoding::utf8_percent_encode(value, COMPONENT).to_string()
}
pub async fn link(app: &State, id: &str, user: &str) -> Result {
    let file = attachment(app, id, user).await?;
    let exp = (identity::now() + 300).to_string();
    let sig = signature(&app.config.secret, id, user, &exp);
    let query = serde_urlencoded::to_string([("user", user), ("exp", &exp), ("sig", &sig)])
        .map_err(|_| INTERNAL)?;
    Ok(
        json!({"link":format!("/chat-api/attachments/{}/file?{query}",encode_component(id)),
        "expiresIn":300,"file_name":file["file_name"],"mime_type":file["mime_type"]}),
    )
}
pub async fn avatar(app: &State, id: &str, query: &Value) -> Result<Response> {
    let exp = query["exp"]
        .as_str()
        .filter(|exp| valid_exp(exp))
        .ok_or(MISSING)?;
    let sig = query["sig"].as_str().ok_or(MISSING)?;
    let key: String = sqlx::query_scalar(
        "SELECT avatar_key FROM chat_accounts WHERE id=$1 AND avatar_key IS NOT NULL",
    )
    .bind(id)
    .fetch_optional(&app.db)
    .await?
    .ok_or(MISSING)?;
    if !key.starts_with(&format!("chat/avatars/{id}/"))
        || !identity::equal(
            &signature(&app.config.secret, &format!("avatar:{key}"), id, exp),
            sig,
        )
    {
        return Err(MISSING);
    }
    let mime = key
        .rsplit_once('.')
        .and_then(|(_, ext)| avatar_mime(ext))
        .ok_or(MISSING)?;
    let mut response = streamed(app.storage.open(&key, None).await?, mime)?;
    response.headers_mut().insert(
        header::CONTENT_SECURITY_POLICY,
        "sandbox; default-src 'none'".parse().unwrap(),
    );
    Ok(response)
}
pub(crate) fn streamed(reader: Reader, mime: &str) -> Result<Response> {
    Response::builder()
        .header(header::CONTENT_TYPE, mime)
        .header(
            header::CONTENT_SECURITY_POLICY,
            "sandbox; default-src 'none'",
        )
        .body(Body::from_stream(ReaderStream::new(reader)))
        .map_err(|_| INTERNAL)
}
fn range(value: &str, size: u64) -> Option<Range> {
    let (start, end) = value.strip_prefix("bytes=")?.split_once('-')?;
    let last = size.checked_sub(1)?;
    let (start, end) = if start.is_empty() {
        (size.saturating_sub(end.parse().ok()?), last)
    } else {
        (
            start.parse().ok()?,
            if end.is_empty() {
                last
            } else {
                last.min(end.parse().ok()?)
            },
        )
    };
    (start <= end).then_some((start, end))
}
pub async fn download(
    app: &State,
    id: &str,
    query: &Value,
    headers: &HeaderMap,
) -> Result<Response> {
    let user = query["user"].as_str().ok_or(MEMBER)?;
    let exp = query["exp"]
        .as_str()
        .filter(|exp| valid_exp(exp))
        .ok_or(MEMBER)?;
    let sig = query["sig"].as_str().ok_or(MEMBER)?;
    if !identity::equal(&signature(&app.config.secret, id, user, exp), sig) {
        return Err(MEMBER);
    }
    let file = attachment(app, id, user).await?;
    let size = file["file_size"].as_u64().ok_or(INTERNAL)?;
    let name = file["file_name"].as_str().ok_or(INTERNAL)?;
    let mime = file["mime_type"].as_str().ok_or(INTERNAL)?;
    let name = app
        .config
        .keys
        .readable(crate::crypto_store::FILE_NAME, name, file.get("id"));
    let extension = name
        .rsplit_once('.')
        .map(|(_, e)| e.to_ascii_lowercase())
        .unwrap_or_default();
    let media = file["voice_duration"].is_number()
        || (mime == "video/mp4" && size <= 8 * 1024 * 1024 && extension == "mp4");
    let image = matches!(
        mime,
        "image/png" | "image/jpeg" | "image/webp" | "image/gif" | "image/avif"
    ) && (file["group_avatar"] == true
        || matches!(
            extension.as_str(),
            "png" | "jpg" | "jpeg" | "webp" | "gif" | "avif"
        ));
    let mut bytes = None;
    if media && let Some(value) = headers.get(header::RANGE) {
        bytes = value.to_str().ok().and_then(|value| range(value, size));
        if bytes.is_none() {
            return Ok((
                StatusCode::RANGE_NOT_SATISFIABLE,
                [
                    (header::CONTENT_RANGE, format!("bytes */{size}")),
                    (header::ACCEPT_RANGES, "bytes".to_string()),
                ],
            )
                .into_response());
        }
    }
    let reader = app
        .storage
        .open(file["s3_key"].as_str().ok_or(INTERNAL)?, bytes)
        .await?;
    let mut response = streamed(
        reader,
        if media || image {
            mime
        } else {
            "application/octet-stream"
        },
    )?;
    if !(media || image) {
        let ascii: String = name
            .chars()
            .map(|c| {
                if (' '..='~').contains(&c) && !matches!(c, '"' | '\\') {
                    c
                } else {
                    '_'
                }
            })
            .collect();
        let encoded = encode_component(&name);
        let disposition = if name == ascii {
            format!("attachment; filename=\"{ascii}\"")
        } else {
            format!("attachment; filename=\"{ascii}\"; filename*=UTF-8''{encoded}")
        };
        response.headers_mut().insert(
            header::CONTENT_DISPOSITION,
            disposition.parse().map_err(|_| INTERNAL)?,
        );
    }
    if media {
        response
            .headers_mut()
            .insert(header::ACCEPT_RANGES, "bytes".parse().unwrap());
    }
    let length = if let Some((start, end)) = bytes {
        *response.status_mut() = StatusCode::PARTIAL_CONTENT;
        response.headers_mut().insert(
            header::CONTENT_RANGE,
            format!("bytes {start}-{end}/{size}").parse().unwrap(),
        );
        end - start + 1
    } else {
        size
    };
    response
        .headers_mut()
        .insert(header::CONTENT_LENGTH, length.into());
    Ok(response)
}

pub async fn delete_revoked(app: &State, message: Option<&str>) -> Result<()> {
    let revoked: Vec<(String,String)> = sqlx::query_as("SELECT id,s3_key FROM chat_attachments
        WHERE revoked_at IS NOT NULL AND ($1::text IS NULL OR message_id=$1) ORDER BY revoked_at LIMIT 500")
        .bind(message).fetch_all(&app.db).await?;
    for (id, key) in revoked {
        let mut tx = app.db.begin().await?;
        sqlx::query("SELECT pg_advisory_xact_lock(480202,hashtext($1))")
            .bind(&key)
            .execute(&mut *tx)
            .await?;
        let live: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM chat_attachments WHERE s3_key=$1 AND revoked_at IS NULL)",
        )
        .bind(&key)
        .fetch_one(&mut *tx)
        .await?;
        if !live {
            app.storage.delete(&key).await?;
        }
        sqlx::query("DELETE FROM chat_attachments WHERE id=$1 AND revoked_at IS NOT NULL")
            .bind(id)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
    }
    Ok(())
}

async fn sweep_temporary(app: &State) -> Result<()> {
    let mut entries = fs::read_dir(&app.config.temporary).await?;
    while let Some(entry) = entries.next_entry().await? {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        // Include the 32-character names left by Multer during an upgrade.
        if !(name.starts_with("upload-")
            || name.starts_with("archive-")
            || name.len() == 32 && name.bytes().all(|c| c.is_ascii_hexdigit()))
        {
            continue;
        }
        if let Ok(metadata) = entry.metadata().await
            && metadata.is_file()
            && metadata
                .modified()
                .ok()
                .and_then(|mtime| mtime.elapsed().ok())
                .is_some_and(|age| age.as_secs() > 3600)
        {
            let _ = fs::remove_file(entry.path()).await;
        }
    }
    Ok(())
}

async fn clean_uploads(app: &State) -> Result<()> {
    sqlx::query("WITH expired AS (
        SELECT a.id FROM chat_attachments a WHERE a.message_id IS NULL AND a.revoked_at IS NULL
        AND NOT EXISTS(SELECT 1 FROM chat_conversations c WHERE c.avatar_key=a.s3_key)
        AND uploaded_at<=now()-interval '1 hour' ORDER BY uploaded_at LIMIT 500 FOR UPDATE SKIP LOCKED
        ) UPDATE chat_attachments a SET revoked_at=now() FROM expired WHERE expired.id=a.id
        AND NOT EXISTS(SELECT 1 FROM chat_conversations c WHERE c.avatar_key=a.s3_key)")
        .execute(&app.db).await?;
    delete_revoked(app, None).await
}

pub fn start_maintenance(app: &State) {
    use std::time::Duration;
    let app = app.clone();
    tokio::spawn(async move {
        let interval = Duration::from_secs(600);
        let mut timer = tokio::time::interval_at(tokio::time::Instant::now() + interval, interval);
        if sweep_temporary(&app).await.is_err() {
            tracing::warn!("could not clean upload directory");
        }
        loop {
            timer.tick().await;
            if !crate::rate_limit::job_lock(&app, "chat:maintenance", 540).await {
                continue;
            }
            let result: Result<()> = async {
                clean_uploads(&app).await?;
                crate::auth::clean_records(&app).await?;
                sweep_temporary(&app).await
            }
            .await;
            if result.is_err() {
                tracing::warn!("chat maintenance did not complete");
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::{Engine, engine::general_purpose::STANDARD};

    #[test]
    fn gif_avatar_validation_checks_header_and_size() {
        for head in [b"GIF87a", b"GIF89a"] {
            assert!(validate_gif_avatar(head, GIF_AVATAR_LIMIT).is_ok());
        }
        assert!(validate_gif_avatar(b"not gif", 7).is_err());
        assert!(validate_gif_avatar(b"GIF89a", GIF_AVATAR_LIMIT + 1).is_err());
        assert_eq!(avatar_mime("gif"), Some("image/gif"));
    }

    #[tokio::test]
    async fn group_avatar_checks_image_header() {
        let directory = tempfile::tempdir().unwrap();
        let storage = Storage {
            root: directory.path().to_owned(),
            #[cfg(feature = "s3")]
            proxy_downloads: false,
            #[cfg(feature = "s3")]
            s3: None,
        };
        let png = STANDARD
            .decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC")
            .unwrap();
        fs::write(directory.path().join("avatar"), png)
            .await
            .unwrap();
        fs::write(directory.path().join("text.png"), b"not an image")
            .await
            .unwrap();

        assert!(
            validate_group_avatar(&storage, "avatar", "image/png")
                .await
                .is_ok()
        );
        for (key, mime) in [
            ("avatar", "image/jpeg"),
            ("text.png", "image/png"),
            ("missing.png", "image/png"),
        ] {
            let error = validate_group_avatar(&storage, key, mime)
                .await
                .unwrap_err();
            assert_eq!(error.0, INVALID.0);
        }
    }

    #[test]
    fn signed_link_uses_node_payload() {
        let output = std::process::Command::new("node").args(["-e",
            "process.stdout.write(require('node:crypto').createHmac('sha256','fixture').update(JSON.stringify(['chat-file','file','user','1710000000'])).digest('base64url'))"])
            .output().unwrap();
        assert!(output.status.success());
        assert_eq!(
            signature("fixture", "file", "user", "1710000000").as_bytes(),
            output.stdout
        );
    }
}
