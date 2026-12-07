use crate::{
    State,
    core::Result,
    crypto_store::{BODY, FILE_NAME, QUESTION, has_link},
    service,
};
use serde_json::Value;
use sqlx::{PgConnection, PgPool};

pub async fn initialize(pool: &PgPool) -> std::result::Result<(), sqlx::Error> {
    let mut transaction = pool.begin().await?;
    sqlx::raw_sql(include_str!("../sql/schema.sql"))
        .execute(&mut *transaction)
        .await?;
    transaction.commit().await
}

pub fn start_encryption_backfill(app: &State) {
    if crate::config::read("CHAT_ENCRYPT_BACKFILL").as_deref() != Some("1") {
        return;
    }
    let app = app.clone();
    tokio::spawn(async move {
        let mut totals = (0, 0, 0, 0);
        loop {
            match encrypt_batch(&app).await {
                Ok((0, 0, 0, 0)) => match pending(&app.db).await {
                    Ok(true) => {}
                    Ok(false) => {
                        tracing::info!(
                            messages = totals.0,
                            polls = totals.1,
                            attachments = totals.2,
                            cached_messages = totals.3,
                            "chat encryption backfill complete"
                        );
                        return;
                    }
                    Err(_) => {
                        tracing::warn!("could not check pending chat encryption backfill");
                        return;
                    }
                },
                Ok((messages, polls, attachments, cached)) => {
                    totals.0 += messages;
                    totals.1 += polls;
                    totals.2 += attachments;
                    totals.3 += cached;
                    tracing::info!(
                        messages = totals.0,
                        polls = totals.1,
                        attachments = totals.2,
                        cached_messages = totals.3,
                        "chat encryption backfill progress"
                    );
                }
                Err(_) => {
                    tracing::warn!("chat encryption backfill batch failed");
                    return;
                }
            }
            tokio::time::sleep(std::time::Duration::from_secs(2)).await;
        }
    });
}

const LEGACY_POLL: &str = "question NOT LIKE 'enc:v%' OR EXISTS(
    SELECT 1 FROM jsonb_array_elements_text(options) AS e(option_text) WHERE option_text NOT LIKE 'enc:v%')";
const LEGACY_CACHE: &str = "last_message->>'body' NOT LIKE 'enc:v%'";

async fn pending(pool: &PgPool) -> Result<bool> {
    Ok(sqlx::query_scalar(&format!(
        "SELECT
        EXISTS(SELECT 1 FROM chat_messages WHERE search_v<3)
        OR EXISTS(SELECT 1 FROM chat_polls WHERE {LEGACY_POLL})
        OR EXISTS(SELECT 1 FROM chat_attachments WHERE file_name NOT LIKE 'enc:v%')
        OR EXISTS(SELECT 1 FROM chat_conversations WHERE {LEGACY_CACHE})"
    ))
    .fetch_one(pool)
    .await?)
}

async fn encrypt_batch(app: &State) -> Result<(usize, usize, usize, usize)> {
    let mut tx = app.db.begin().await?;
    let messages = encrypt_messages(app, &mut tx).await?;
    tx.commit().await?;

    let mut tx = app.db.begin().await?;
    let polls = encrypt_polls(app, &mut tx).await?;
    let attachments = encrypt_attachments(app, &mut tx).await?;
    tx.commit().await?;
    let mut tx = app.db.begin().await?;
    let cached = encrypt_cached_messages(app, &mut tx).await?;
    tx.commit().await?;
    Ok((messages, polls, attachments, cached))
}

async fn encrypt_messages(app: &State, tx: &mut PgConnection) -> Result<usize> {
    let rows: Vec<(String, String)> = sqlx::query_as(
        "SELECT id,body FROM chat_messages WHERE search_v<3 ORDER BY id LIMIT 500 FOR UPDATE SKIP LOCKED",
    ).fetch_all(&mut *tx).await?;
    let keys = &app.config.keys;
    for (id, stored) in &rows {
        let body = keys.decrypt(BODY, stored)?;
        let names = service::attachment_names(keys, tx, id).await?;
        let encrypted = if stored.starts_with("enc:v") {
            stored.clone()
        } else {
            keys.encrypt(BODY, &body)?
        };
        sqlx::query("UPDATE chat_messages SET body=$2,search=to_tsvector('simple',$3),has_link=$4,search_v=3 WHERE id=$1")
            .bind(id).bind(&encrypted).bind(keys.vector(&body, &names)).bind(has_link(&body))
            .execute(&mut *tx).await?;
    }
    Ok(rows.len())
}

async fn encrypt_polls(app: &State, tx: &mut PgConnection) -> Result<usize> {
    let rows: Vec<(String, String, Value)> = sqlx::query_as(&format!(
        "SELECT message_id,question,options FROM chat_polls WHERE {LEGACY_POLL}
        ORDER BY message_id LIMIT 500 FOR UPDATE SKIP LOCKED",
    ))
    .fetch_all(&mut *tx)
    .await?;
    let keys = &app.config.keys;
    for (id, question, options) in &rows {
        let question = if question.starts_with("enc:v") {
            question.clone()
        } else {
            keys.encrypt(QUESTION, question)?
        };
        sqlx::query("UPDATE chat_polls SET question=$2,options=$3 WHERE message_id=$1")
            .bind(id)
            .bind(question)
            .bind(keys.encode_options(options, crate::crypto_store::OptionWrite::Backfill)?)
            .execute(&mut *tx)
            .await?;
    }
    Ok(rows.len())
}

async fn encrypt_attachments(app: &State, tx: &mut PgConnection) -> Result<usize> {
    let rows: Vec<(String, String)> = sqlx::query_as(
        "SELECT id,file_name FROM chat_attachments WHERE file_name NOT LIKE 'enc:v%'
        ORDER BY id LIMIT 500 FOR UPDATE SKIP LOCKED",
    )
    .fetch_all(&mut *tx)
    .await?;
    for (id, name) in &rows {
        sqlx::query("UPDATE chat_attachments SET file_name=$2 WHERE id=$1")
            .bind(id)
            .bind(app.config.keys.encrypt(FILE_NAME, name)?)
            .execute(&mut *tx)
            .await?;
    }
    Ok(rows.len())
}

async fn encrypt_cached_messages(app: &State, tx: &mut PgConnection) -> Result<usize> {
    // The latest-message cache may refer to a message already archived from the live table.
    let rows: Vec<(String, String)> = sqlx::query_as(&format!(
        "SELECT id,last_message->>'body' FROM chat_conversations WHERE {LEGACY_CACHE}
        ORDER BY id LIMIT 500 FOR UPDATE SKIP LOCKED",
    ))
    .fetch_all(&mut *tx)
    .await?;
    for (id, body) in &rows {
        sqlx::query("UPDATE chat_conversations SET last_message=jsonb_set(last_message,'{body}',to_jsonb($2::text)) WHERE id=$1")
            .bind(id).bind(app.config.keys.encrypt(BODY, body)?).execute(&mut *tx).await?;
    }
    Ok(rows.len())
}
