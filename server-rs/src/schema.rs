use sqlx::PgPool;

pub async fn initialize(pool: &PgPool) -> Result<(), sqlx::Error> {
    let mut transaction = pool.begin().await?;
    sqlx::raw_sql(include_str!("../sql/schema.sql"))
        .execute(&mut *transaction)
        .await?;
    transaction.commit().await
}
