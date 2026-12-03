use crate::{State, core::*, db, files::Reader};
use async_compression::tokio::{bufread::GzipDecoder, write::GzipEncoder};
use futures_util::TryStreamExt;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    io,
    pin::Pin,
    task::{Context, Poll},
};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWriteExt, BufReader, ReadBuf};

const MAX_OUTPUT: u64 = 128 * 1024 * 1024;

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
    Ok(ArchiveReader::new(
        app.storage.open(key, None).await.map_err(|_| INTERNAL)?,
        sha,
        count,
        MAX_OUTPUT,
    ))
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
async fn verify(source: Reader, sha: &str, count: usize) -> Result<()> {
    let mut reader = ArchiveReader::new(source, sha, count, MAX_OUTPUT);
    while reader.next().await?.is_some() {}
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
    let mut encoder = GzipEncoder::new(tokio::fs::File::from_std(tmp.reopen()?));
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
    let size = i64::try_from(tokio::fs::metadata(tmp.path()).await?.len()).map_err(|_| INTERNAL)?;
    let sha = checksum(tokio::fs::File::open(tmp.path()).await?).await?;
    let suffix = if part == 1 {
        String::new()
    } else {
        format!("-{part}")
    };
    let key = format!("chat/archive/{conv}/{month}{suffix}.jsonl.gz");
    app.storage
        .put(&key, tmp.path(), "application/gzip")
        .await?;
    verify(app.storage.open(&key, None).await?, &sha, ids.len()).await?;
    sqlx::query("INSERT INTO chat_archives(id,conversation_id,month,part,seq_from,seq_to,message_count,s3_key,byte_size,sha256,message_ids,client_keys,message_seqs)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)")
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
