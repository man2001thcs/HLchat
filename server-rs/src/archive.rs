use crate::{State, core::*, crypto_store::KeyRing, db, files::Reader};
use async_compression::tokio::{bufread::GzipDecoder, write::GzipEncoder};
use futures_util::TryStreamExt;
use openssl::symm::{Cipher, Crypter, Mode};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    io,
    path::Path,
    pin::Pin,
    task::{Context, Poll},
};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWriteExt, BufReader, ReadBuf};

const MAX_OUTPUT: u64 = 128 * 1024 * 1024;
const ARCHIVE_AAD: &[u8] = b"chat_archives";
const MAGIC: &[u8; 5] = b"HLCA1";
const TAG_LEN: usize = 16;
const CHUNK: usize = 16 * 1024;

fn archive_cipher(mode: Mode, key: &[u8; 32], nonce: &[u8; 12]) -> Result<Crypter> {
    let mut cipher =
        Crypter::new(Cipher::aes_256_gcm(), mode, key, Some(nonce)).map_err(|_| INTERNAL)?;
    cipher.aad_update(ARCHIVE_AAD).map_err(|_| INTERNAL)?;
    Ok(cipher)
}

async fn crypt_chunks(
    cipher: &mut Crypter,
    mut input: impl AsyncRead + Unpin,
    output: &mut tokio::fs::File,
) -> Result<()> {
    let mut plaintext = [0; CHUNK];
    let mut ciphertext = [0; CHUNK + TAG_LEN];
    loop {
        let read = input.read(&mut plaintext).await?;
        if read == 0 {
            return Ok(());
        }
        let written = cipher
            .update(&plaintext[..read], &mut ciphertext)
            .map_err(|_| INTERNAL)?;
        output.write_all(&ciphertext[..written]).await?;
    }
}

// File format: magic, key-id length, key id, nonce, encrypted gzip, GCM tag.
async fn seal(
    keys: &KeyRing,
    input: impl AsyncRead + Unpin,
    output: &mut tokio::fs::File,
) -> Result<()> {
    let (id, key) = keys.active_key();
    let nonce: [u8; 12] = rand::random();
    output.write_all(MAGIC).await?;
    output.write_u8(id.len() as u8).await?;
    output.write_all(id.as_bytes()).await?;
    output.write_all(&nonce).await?;
    let mut cipher = archive_cipher(Mode::Encrypt, key, &nonce)?;
    crypt_chunks(&mut cipher, input, output).await?;
    let mut last = [0; TAG_LEN];
    let written = cipher.finalize(&mut last).map_err(|_| INTERNAL)?;
    output.write_all(&last[..written]).await?;
    cipher.get_tag(&mut last).map_err(|_| INTERNAL)?;
    output.write_all(&last).await?;
    output.flush().await?;
    Ok(())
}

async fn unseal(
    keys: &KeyRing,
    directory: &Path,
    source: Reader,
    size: u64,
    sha: &str,
) -> Result<(Reader, String)> {
    if size > MAX_OUTPUT + 1024 * 1024 {
        return Err(INTERNAL);
    }
    let mut source = HashReader {
        source,
        hash: Sha256::new(),
    };
    let mut magic = [0; MAGIC.len()];
    source.read_exact(&mut magic).await?;
    let key_length = source.read_u8().await? as usize;
    if &magic != MAGIC || !(1..=32).contains(&key_length) {
        return Err(INTERNAL);
    }
    let mut key_id = [0; 32];
    source.read_exact(&mut key_id[..key_length]).await?;
    let key_id = std::str::from_utf8(&key_id[..key_length]).map_err(|_| INTERNAL)?;
    let mut nonce = [0; 12];
    source.read_exact(&mut nonce).await?;
    let length = size
        .checked_sub((MAGIC.len() + 1 + key_length + nonce.len() + TAG_LEN) as u64)
        .ok_or(INTERNAL)?;
    let mut cipher = archive_cipher(Mode::Decrypt, keys.key(key_id)?, &nonce)?;
    let tmp = tempfile::tempfile_in(directory)?;
    let mut output = tokio::fs::File::from_std(tmp);
    let mut input = (&mut source).take(length);
    crypt_chunks(&mut cipher, &mut input, &mut output).await?;
    if input.limit() != 0 {
        return Err(INTERNAL);
    }
    let mut tag = [0; TAG_LEN];
    source.read_exact(&mut tag).await?;
    if source.read(&mut [0]).await? != 0 || format!("{:x}", source.hash.finalize()) != sha {
        return Err(INTERNAL);
    }
    cipher.set_tag(&tag).map_err(|_| INTERNAL)?;
    let written = cipher.finalize(&mut tag).map_err(|_| INTERNAL)?;
    output.write_all(&tag[..written]).await?;
    output.flush().await?;
    use tokio::io::AsyncSeekExt;
    output.rewind().await?;
    let gzip_sha = checksum(&mut output).await?;
    output.rewind().await?;
    Ok((Box::pin(output), gzip_sha))
}

struct HashReader<R> {
    source: R,
    hash: Sha256,
}
impl<R: AsyncRead + Unpin> AsyncRead for HashReader<R> {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let start = buf.filled().len();
        let result = Pin::new(&mut self.source).poll_read(cx, buf);
        if matches!(result, Poll::Ready(Ok(()))) {
            self.hash.update(&buf.filled()[start..]);
        }
        result
    }
}

pub struct ArchiveReader {
    output: BufReader<tokio::io::Take<GzipDecoder<BufReader<HashReader<Reader>>>>>,
    line: Vec<u8>,
    seen: usize,
    count: usize,
    sha: String,
}
impl ArchiveReader {
    fn new(source: Reader, sha: &str, count: usize, limit: u64) -> Self {
        let mut decoder = GzipDecoder::new(BufReader::new(HashReader {
            source,
            hash: Sha256::new(),
        }));
        decoder.multiple_members(true);
        Self {
            output: BufReader::new(decoder.take(limit + 1)),
            line: Vec::new(),
            seen: 0,
            count,
            sha: sha.to_owned(),
        }
    }
    pub async fn next(&mut self) -> Result<Option<Value>> {
        self.line.clear();
        if self.output.read_until(b'\n', &mut self.line).await? == 0 {
            let hash = &self.output.get_ref().get_ref().get_ref().get_ref().hash;
            if self.seen != self.count
                || self.seen == 0
                || format!("{:x}", hash.clone().finalize()) != self.sha
            {
                return Err(INTERNAL);
            }
            return Ok(None);
        }
        self.seen += 1;
        if self.seen > self.count
            || self.line.last() != Some(&b'\n')
            || self.output.get_ref().limit() == 0
        {
            return Err(INTERNAL);
        }
        let row: Value = serde_json::from_slice(&self.line).map_err(|_| INTERNAL)?;
        if !row.is_object() {
            return Err(INTERNAL);
        }
        Ok(Some(row))
    }
    pub async fn next_message(&mut self) -> Result<Option<Value>> {
        Ok(self.next().await?.map(|mut row| {
            row["archived"] = json!(true);
            format_message(row)
        }))
    }
}
pub async fn open(app: &State, archive: &Value) -> Result<ArchiveReader> {
    let key = archive["s3_key"].as_str().ok_or(INTERNAL)?;
    let sha = archive["sha256"].as_str().ok_or(INTERNAL)?;
    let count = archive["message_count"].as_u64().ok_or(INTERNAL)? as usize;
    let source = app.storage.open(key, None).await.map_err(|_| INTERNAL)?;
    let (source, sha) = match archive["enc_v"].as_i64().unwrap_or_default() {
        0 => (source, sha.to_owned()),
        1 => {
            unseal(
                &app.config.keys,
                &app.config.temporary,
                source,
                archive["byte_size"].as_u64().ok_or(INTERNAL)?,
                sha,
            )
            .await?
        }
        _ => return Err(INTERNAL),
    };
    Ok(ArchiveReader::new(source, &sha, count, MAX_OUTPUT))
}
pub async fn read(
    app: &State,
    archive: &Value,
    mut visit: impl FnMut(Value) -> Result<()>,
) -> Result<()> {
    let mut reader = open(app, archive).await?;
    while let Some(row) = reader.next_message().await? {
        visit(row)?;
    }
    Ok(())
}
async fn write_row<W: tokio::io::AsyncWrite + Unpin>(
    encoder: &mut GzipEncoder<W>,
    row: &Value,
    size: &mut u64,
) -> Result<()> {
    let bytes = serde_json::to_vec(row).map_err(|_| INTERNAL)?;
    *size += bytes.len() as u64 + 1;
    if *size > MAX_OUTPUT {
        return Err(INTERNAL);
    }
    encoder.write_all(&bytes).await?;
    encoder.write_all(b"\n").await?;
    Ok(())
}
async fn checksum(mut reader: impl AsyncRead + Unpin) -> Result<String> {
    let mut hash = Sha256::new();
    let mut buffer = [0; 16 * 1024];
    loop {
        let count = reader.read(&mut buffer).await?;
        if count == 0 {
            break;
        }
        hash.update(&buffer[..count]);
    }
    Ok(format!("{:x}", hash.finalize()))
}

async fn archive_batch(app: &State, conv: &str, month: &str, cutoff: &str) -> Result<usize> {
    let mut tx = app.db.begin().await?;
    sqlx::query("SELECT pg_advisory_xact_lock(480200,hashtext($1))")
        .bind(format!("{conv}/{month}"))
        .execute(&mut *tx)
        .await?;
    let part: i32 = sqlx::query_scalar(
        "SELECT COALESCE(max(part),0)+1 FROM chat_archives WHERE conversation_id=$1 AND month=$2",
    )
    .bind(conv)
    .bind(month)
    .fetch_one(&mut *tx)
    .await?;
    let tmp = tempfile::Builder::new()
        .prefix("archive-")
        .tempfile_in(&app.config.temporary)?;
    let gzip = tempfile::tempfile_in(&app.config.temporary)?;
    let mut encoder = GzipEncoder::new(tokio::fs::File::from_std(gzip));
    let mut ids = Vec::new();
    let mut seqs = Vec::new();
    let mut keys = Vec::new();
    let mut size = 0;
    {
        let query = format!(
            "SELECT to_jsonb(r) FROM (SELECT {} FROM chat_messages m
            WHERE m.conversation_id=$1 AND m.created_at<$3::text::timestamptz AND m.kind<>'poll'
            AND m.created_at>=($2 || '-01')::date::timestamp AT TIME ZONE 'UTC'
            AND m.created_at<(($2 || '-01')::date+interval '1 month') AT TIME ZONE 'UTC'
            ORDER BY m.seq LIMIT 5000 FOR UPDATE OF m) r",
            db::MESSAGE
        );
        let mut rows = sqlx::query_scalar::<_, Value>(&query)
            .bind(conv)
            .bind(month)
            .bind(cutoff)
            .fetch(&mut *tx);
        while let Some(row) = rows.try_next().await? {
            ids.push(row["id"].as_str().ok_or(INTERNAL)?.to_owned());
            seqs.push(seq(&row["seq"])?);
            if let (Some(sender), Some(client)) =
                (row["sender_id"].as_str(), row["client_id"].as_str())
            {
                keys.push(json!([sender, client]).to_string());
            }
            write_row(&mut encoder, &row, &mut size).await?;
        }
    }
    let Some(first) = seqs.first() else {
        return Ok(0);
    };
    encoder.shutdown().await?;
    let mut gzip = encoder.into_inner();
    use tokio::io::AsyncSeekExt;
    gzip.rewind().await?;
    seal(
        &app.config.keys,
        gzip,
        &mut tokio::fs::File::from_std(tmp.reopen()?),
    )
    .await?;
    let size = i64::try_from(tokio::fs::metadata(tmp.path()).await?.len()).map_err(|_| INTERNAL)?;
    let sha = checksum(tokio::fs::File::open(tmp.path()).await?).await?;
    let suffix = if part == 1 {
        String::new()
    } else {
        format!("-{part}")
    };
    let key = format!("chat/archive/{conv}/{month}{suffix}.jsonl.gz.enc");
    app.storage
        .put(&key, tmp.path(), "application/octet-stream")
        .await?;
    let metadata =
        json!({"s3_key":key,"sha256":sha,"message_count":ids.len(),"byte_size":size,"enc_v":1});
    let mut reader = open(app, &metadata).await?;
    while reader.next().await?.is_some() {}
    sqlx::query("INSERT INTO chat_archives(id,conversation_id,month,part,seq_from,seq_to,message_count,s3_key,byte_size,sha256,message_ids,client_keys,message_seqs,enc_v)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,1)")
        .bind(id()).bind(conv).bind(month).bind(part).bind(first).bind(seqs.last()).bind(ids.len() as i32)
        .bind(key).bind(size).bind(sha).bind(json!(ids)).bind(json!(keys)).bind(&seqs).execute(&mut *tx).await?;
    sqlx::query("DELETE FROM chat_messages WHERE id=ANY($1::text[])")
        .bind(&ids)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(ids.len())
}

async fn archive_messages(app: &State) -> Result<()> {
    let cutoff: String = sqlx::query_scalar("SELECT (now()-LEAST(archive_after_days,1000000)*interval '1 day')::text FROM chat_settings WHERE id='default'")
        .fetch_one(&app.db).await?;
    let batches: Vec<(String,String)> = sqlx::query_as("SELECT conversation_id,to_char(created_at AT TIME ZONE 'UTC','YYYY-MM')
        FROM chat_messages WHERE created_at<$1::text::timestamptz AND kind<>'poll' GROUP BY 1,2 ORDER BY 2,1")
        .bind(&cutoff).fetch_all(&app.db).await?;
    for (conv, month) in batches {
        loop {
            match archive_batch(app, &conv, &month, &cutoff).await {
                Ok(5000) => {}
                Ok(_) => break,
                Err(_) => {
                    tracing::warn!("archive batch failed");
                    break;
                }
            }
        }
    }
    Ok(())
}

pub fn start(app: &State) {
    if !app.storage.remote() {
        return;
    }
    let app = app.clone();
    tokio::spawn(async move {
        let mut last = None;
        let mut interval = tokio::time::interval(std::time::Duration::from_secs(60));
        loop {
            interval.tick().await;
            use chrono::Timelike;
            let now = chrono::Utc::now() + chrono::TimeDelta::hours(7);
            let day = now.date_naive();
            if now.hour() < 2 || last == Some(day) {
                continue;
            }
            if !crate::rate_limit::job_lock(&app, &format!("chat-archive-{day}"), 86_400).await {
                continue;
            }
            if archive_messages(&app).await.is_ok() {
                last = Some(day);
            } else {
                tracing::warn!("archive job failed");
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn encrypted_archive_authenticates_before_read() {
        use tokio::io::AsyncSeekExt;
        let directory = tempfile::tempdir().unwrap();
        let keys = KeyRing::load(None, None, false).unwrap();
        let mut sealed =
            tokio::fs::File::from_std(tempfile::tempfile_in(directory.path()).unwrap());
        let input = vec![0x2a; CHUNK * 2 + 1];
        seal(&keys, input.as_slice(), &mut sealed).await.unwrap();
        sealed.rewind().await.unwrap();
        let mut bytes = Vec::new();
        sealed.read_to_end(&mut bytes).await.unwrap();
        let size = bytes.len() as u64;
        let sha = checksum(bytes.as_slice()).await.unwrap();
        let (mut output, _) = unseal(
            &keys,
            directory.path(),
            Box::pin(io::Cursor::new(bytes.clone())),
            size,
            &sha,
        )
        .await
        .unwrap();
        let mut decoded = Vec::new();
        output.read_to_end(&mut decoded).await.unwrap();
        assert_eq!(decoded, input);
        *bytes.last_mut().unwrap() ^= 1;
        let changed_sha = checksum(bytes.as_slice()).await.unwrap();
        assert!(
            unseal(
                &keys,
                directory.path(),
                Box::pin(io::Cursor::new(bytes)),
                size,
                &changed_sha
            )
            .await
            .is_err()
        );
    }

    #[tokio::test]
    async fn gzip_and_sha() {
        let values = [json!({"seq":"1","body":"lưu trữ"}), json!({"seq":"2"})];
        let mut writer = GzipEncoder::new(Vec::new());
        let mut size = 0;
        for row in &values {
            write_row(&mut writer, row, &mut size).await.unwrap();
        }
        writer.shutdown().await.unwrap();
        let gzip = writer.into_inner();
        let sha = checksum(gzip.as_slice()).await.unwrap();
        let source = || Box::pin(io::Cursor::new(gzip.clone())) as Reader;
        let mut decoded = Vec::new();
        let mut reader = ArchiveReader::new(source(), &sha, 2, size);
        while let Some(row) = reader.next().await.unwrap() {
            decoded.push(row);
        }
        assert_eq!(decoded, values);
        for (sha, count, limit) in [("invalid", 2, size), (&sha, 1, size), (&sha, 2, size - 1)] {
            let mut reader = ArchiveReader::new(source(), sha, count, limit);
            loop {
                match reader.next().await {
                    Err(_) => break,
                    Ok(Some(_)) => {}
                    Ok(None) => panic!("corrupt archive accepted"),
                }
            }
        }
    }
}
