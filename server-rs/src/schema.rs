use sqlx::PgPool;

pub async fn initialize(pool: &PgPool) -> Result<(), sqlx::Error> {
    let mut transaction = pool.begin().await?;
    sqlx::raw_sql(include_str!("../sql/schema.sql"))
        .execute(&mut *transaction)
        .await?;
    transaction.commit().await
}

pub fn start_search_backfill(pool: &PgPool) {
    let pool = pool.clone();
    tokio::spawn(async move {
        if let Err(error) = backfill_search(&pool).await {
            tracing::warn!(
                sqlstate = error.as_database_error().and_then(|e| e.code()).as_deref(),
                "message search backfill failed"
            );
        }
    });
}

async fn backfill_search(pool: &PgPool) -> Result<(), sqlx::Error> {
    let mut conn = pool.acquire().await?;
    // A session advisory lock must never return to the pool on cancellation or error.
    conn.close_on_drop();
    let locked: bool = sqlx::query_scalar("SELECT pg_try_advisory_lock(480202, 2)")
        .fetch_one(&mut *conn)
        .await?;
    if !locked {
        return Ok(());
    }
    loop {
        let changed = sqlx::query(
            "WITH batch AS (
                SELECT id FROM chat_messages WHERE search_v < 2 ORDER BY id LIMIT 2000 FOR UPDATE
            )
            UPDATE chat_messages m SET search=chat_search_vector(m.body,chat_search_files(m.id)),search_v=2
            FROM batch WHERE m.id=batch.id",
        )
        .execute(&mut *conn)
        .await?
        .rows_affected();
        if changed == 0 {
            return Ok(());
        }
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    }
}
