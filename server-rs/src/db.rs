use crate::core::{MEMBER, Result};
use serde_json::Value;
use sqlx::{
    PgConnection, PgPool,
    postgres::{PgConnectOptions, PgPoolOptions},
};

/// node-postgres hiểu `sslmode=no-verify` (TLS, không kiểm chứng chỉ); sqlx không có giá trị này
/// nên đổi sang `require` (sqlx: mã hóa, không xác minh chứng chỉ) để cùng URL chạy được cả Node lẫn Rust.
fn normalize_url(url: &str) -> std::borrow::Cow<'_, str> {
    if url.contains("sslmode=no-verify") {
        url.replace("sslmode=no-verify", "sslmode=require").into()
    } else {
        url.into()
    }
}

pub async fn connect(url: &str) -> Result<PgPool> {
    let options = normalize_url(url)
        .parse::<PgConnectOptions>()?
        .statement_cache_capacity(32);
    Ok(PgPoolOptions::new()
        .max_connections(8)
        .idle_timeout(std::time::Duration::from_secs(5))
        .acquire_timeout(std::time::Duration::from_secs(5))
        .after_connect(|db, _| {
            Box::pin(async move {
                sqlx::query("SET statement_timeout='30s'")
                    .execute(db)
                    .await?;
                Ok(())
            })
        })
        .connect_with(options)
        .await?)
}

pub const ELIGIBLE: &str = "EXISTS (SELECT 1 FROM chat_accounts a JOIN chat_conversations c ON c.id=cm.conversation_id
    WHERE a.id=cm.user_id AND a.status='active' AND (c.kind<>'department' OR c.department_key=a.department_key))";

pub async fn member(db: &mut PgConnection, conv: &str, user: &str, lock: bool) -> Result<Value> {
    let lock = if lock { "FOR SHARE" } else { "" };
    sqlx::query_scalar(&format!(
        "SELECT to_jsonb(cm) FROM chat_members cm
        WHERE cm.conversation_id=$1 AND cm.user_id=$2 AND cm.left_at IS NULL AND {ELIGIBLE} {lock}"
    ))
    .bind(conv)
    .bind(user)
    .fetch_optional(db)
    .await?
    .ok_or(MEMBER)
}

pub async fn conversation(db: &mut PgConnection, conv: &str, user: &str) -> Result<(Value, Value)> {
    member(db, conv, user, false).await?;
    let row = sqlx::query_scalar(
        "SELECT to_jsonb(c) || jsonb_build_object('max_seq',max_seq::text)
        FROM chat_conversations c WHERE id=$1 FOR UPDATE",
    )
    .bind(conv)
    .fetch_one(&mut *db)
    .await?;
    Ok((row, member(db, conv, user, false).await?))
}

pub async fn members(db: &mut PgConnection, conv: &str) -> Result<Vec<String>> {
    Ok(sqlx::query_scalar(&format!(
        "SELECT cm.user_id FROM chat_members cm
        WHERE cm.conversation_id=$1 AND cm.left_at IS NULL AND {ELIGIBLE}"
    ))
    .bind(conv)
    .fetch_all(db)
    .await?)
}

pub const MESSAGE: &str = "m.id,m.conversation_id,m.seq::text AS seq,m.sender_id,m.sender_name,m.kind,m.body,m.reply_to_id,
    m.sticker_id,(SELECT jsonb_build_object('id',s.id,'emoji',s.emoji,'pack',p.title)
      FROM chat_stickers s JOIN chat_sticker_packs p ON p.id=s.pack_id WHERE s.id=m.sticker_id) AS sticker,
    m.forwarded_from,m.mentions,m.erp_link,m.reply_markup,m.via_bot_id,m.entities,m.meta,m.client_id,m.created_at,m.edited_at,m.recalled_at,
    (m.kind IN ('text','sticker') AND (m.sender_id IS NULL OR EXISTS(
      SELECT 1 FROM chat_accounts a WHERE a.id=m.sender_id AND a.status='locked'))) AS sender_retired,
    COALESCE((SELECT jsonb_agg(jsonb_build_object('id',a.id,'file_name',a.file_name,'file_size',a.file_size,
      'duration',a.voice_duration,'mime_type',a.mime_type,'width',a.width,'height',a.height) ORDER BY a.id)
      FROM chat_attachments a WHERE a.message_id=m.id AND a.revoked_at IS NULL),'[]'::jsonb) AS attachments";

pub async fn last_message(db: &mut PgConnection, id: &str) -> Result<()> {
    sqlx::query("UPDATE chat_conversations c SET last_message_at=m.created_at,
        last_message=jsonb_build_object('id',m.id,'seq',m.seq::text,'kind',m.kind,'body',m.body,'sender_id',m.sender_id,
          'sender_name',m.sender_name,'mentions',m.mentions,'meta',m.meta,'created_at',m.created_at,'edited_at',m.edited_at,'recalled_at',m.recalled_at)
        FROM chat_messages m WHERE c.id=m.conversation_id AND c.max_seq=m.seq AND m.id=$1")
        .bind(id).execute(db).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::normalize_url;

    #[test]
    fn maps_node_no_verify_sslmode() {
        assert_eq!(
            normalize_url("postgres://u:p@h/db?sslmode=no-verify"),
            "postgres://u:p@h/db?sslmode=require"
        );
        assert_eq!(
            normalize_url("postgres://u:p@h/db?sslmode=verify-full"),
            "postgres://u:p@h/db?sslmode=verify-full"
        );
        assert!(
            "postgres://u:p@h/db?sslmode=require"
                .parse::<sqlx::postgres::PgConnectOptions>()
                .is_ok()
        );
    }
}
