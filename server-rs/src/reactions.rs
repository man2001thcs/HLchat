use crate::{State, core::*, db, realtime};
use serde_json::{Value, json};
use sqlx::PgConnection;

pub fn emoji(value: &Value, bytes: usize) -> Result<&str> {
    value
        .as_str()
        .filter(|s| s.len() <= bytes && emojis::get(s).is_some_and(|e| e.as_str() == *s))
        .ok_or(INVALID)
}

async fn live(tx: &mut PgConnection, user: &str, id: &str, write: bool) -> Result<String> {
    let conv: String = sqlx::query_scalar("SELECT conversation_id FROM chat_messages WHERE id=$1")
        .bind(id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(MISSING)?;
    db::member(tx, &conv, user, true).await?;
    let lock = if write { "UPDATE" } else { "SHARE" };
    sqlx::query_scalar::<_, i32>(&format!(
        "SELECT 1 FROM chat_messages WHERE id=$1
        AND recalled_at IS NULL AND kind IN ('text','sticker','voice','poll') FOR {lock}"
    ))
    .bind(id)
    .fetch_optional(tx)
    .await?
    .ok_or(MISSING)?;
    Ok(conv)
}

pub async fn people(app: &State, user: &str, id: &str, filter: Option<&Value>) -> Result {
    let filter = filter.map(|v| emoji(v, 16)).transpose()?;
    let mut tx = app.db.begin().await?;
    live(&mut tx, user, id, false).await?;
    let rows: Vec<Value> = sqlx::query_scalar("SELECT jsonb_build_object('id',r.account_id,'name',a.display_name,'emoji',r.emoji)
        FROM chat_reactions r JOIN chat_accounts a ON a.id=r.account_id WHERE r.message_id=$1 AND ($2::text IS NULL OR r.emoji=$2)
        ORDER BY r.created_at DESC,r.account_id LIMIT 50").bind(id).bind(filter).fetch_all(&mut *tx).await?;
    tx.commit().await?;
    Ok(json!(rows))
}

pub async fn change(app: &State, user: &str, id: &str, input: Option<&Value>) -> Result {
    let new = input.map(|v| emoji(v, 16)).transpose()?;
    let mut tx = app.db.begin().await?;
    let conv = live(&mut tx, user, id, true).await?;
    let old: Option<String> = sqlx::query_scalar(
        "SELECT emoji FROM chat_reactions WHERE message_id=$1 AND account_id=$2",
    )
    .bind(id)
    .bind(user)
    .fetch_optional(&mut *tx)
    .await?;
    if old.as_deref() == new {
        return Ok(json!({"ok":true}));
    }
    if let Some(new) = new {
        sqlx::query(
            "INSERT INTO chat_reactions(message_id,account_id,emoji) VALUES($1,$2,$3)
            ON CONFLICT(message_id,account_id) DO UPDATE SET emoji=excluded.emoji,created_at=now()",
        )
        .bind(id)
        .bind(user)
        .bind(new)
        .execute(&mut *tx)
        .await?;
    } else {
        sqlx::query("DELETE FROM chat_reactions WHERE message_id=$1 AND account_id=$2")
            .bind(id)
            .bind(user)
            .execute(&mut *tx)
            .await?;
    }
    sqlx::query(&format!("INSERT INTO chat_bot_updates(bot_id,payload)
      SELECT cm.user_id,jsonb_build_object('message_reaction',jsonb_build_object(
        'chat',jsonb_build_object('id',c.id,'type',CASE WHEN c.kind='direct' THEN 'private' ELSE 'group' END),
        'message_id',$2::text,'user',jsonb_build_object('id',a.id,'first_name',a.display_name,'is_bot',a.is_bot),
        'date',floor(extract(epoch FROM clock_timestamp())),
        'old_reaction',CASE WHEN $4::text IS NULL THEN '[]'::jsonb ELSE jsonb_build_array(jsonb_build_object('type','emoji','emoji',$4)) END,
        'new_reaction',CASE WHEN $5::text IS NULL THEN '[]'::jsonb ELSE jsonb_build_array(jsonb_build_object('type','emoji','emoji',$5)) END))
      FROM chat_members cm JOIN chat_bots b ON b.account_id=cm.user_id
        JOIN chat_conversations c ON c.id=cm.conversation_id CROSS JOIN chat_accounts a
      WHERE cm.conversation_id=$1 AND cm.left_at IS NULL AND a.id=$3 AND {}",db::ELIGIBLE))
      .bind(&conv).bind(id).bind(user).bind(old).bind(new).execute(&mut *tx).await?;
    tx.commit().await?;
    if let Ok(mut connection) = app.db.acquire().await
        && let Ok(users) = db::members(&mut connection, &conv).await
    {
        realtime::signal(app, json!({"type":"chat-react","conv":conv,"id":id}), users);
    }
    Ok(json!({"ok":true}))
}

pub async fn attach(db: &mut PgConnection, user: &str, messages: &mut [Value]) -> Result<()> {
    let ids: Vec<_> = messages
        .iter()
        .filter(|m| m["recalled_at"].is_null())
        .filter_map(|m| m["id"].as_str())
        .collect();
    let rows: Vec<(String, Value)> = if ids.is_empty() {
        Vec::new()
    } else {
        sqlx::query_as("SELECT message_id,jsonb_agg(jsonb_build_object('emoji',emoji,'count',count,'mine',mine) ORDER BY count DESC,emoji)
            FROM (SELECT message_id,emoji,count(*)::int AS count,bool_or(account_id=$2) AS mine
            FROM chat_reactions WHERE message_id=ANY($1::text[]) GROUP BY message_id,emoji) r GROUP BY message_id")
            .bind(ids).bind(user).fetch_all(db).await?
    };
    let mut grouped: std::collections::HashMap<_, _> = rows.into_iter().collect();
    for message in messages {
        message["reactions"] = message["id"]
            .as_str()
            .and_then(|id| grouped.remove(id))
            .unwrap_or_else(|| json!([]));
    }
    Ok(())
}
