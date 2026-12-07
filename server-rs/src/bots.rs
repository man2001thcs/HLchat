use crate::{State, core::*, db, files, identity};
use regex::Regex;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sqlx::PgConnection;
use std::sync::LazyLock;

pub fn hash(token: &str) -> String {
    format!("{:x}", Sha256::digest(token.as_bytes()))
}
fn credentials(id: &str) -> (String, String) {
    let token = format!("{id}:{}", identity::random_token());
    let digest = hash(&token);
    (token, digest)
}
pub async fn authenticate(app: &State, token: &str) -> Result {
    static PATTERN: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^([a-f0-9-]{36}):[A-Za-z0-9_-]{43}$").unwrap());
    let id = PATTERN
        .captures(token)
        .and_then(|m| m.get(1))
        .ok_or(AUTH)?
        .as_str();
    let bot: Value=sqlx::query_scalar("SELECT to_jsonb(b) || jsonb_build_object('display_name',a.display_name)
        FROM chat_bots b JOIN chat_accounts a ON a.id=b.account_id WHERE b.account_id=$1 AND a.status='active'")
        .bind(id).fetch_optional(&app.db).await?.unwrap_or_default();
    if !identity::equal(
        &hash(token),
        bot["token_hash"].as_str().unwrap_or(&"0".repeat(64)),
    ) || bot.is_null()
    {
        return Err(AUTH);
    }
    Ok(bot)
}
pub async fn list(app: &State, admin: bool) -> Result {
    let fields = if admin {
        "b.can_initiate,b.trusted_erp,(b.webhook_url IS NOT NULL) AS webhook_enabled,b.last_error"
    } else {
        "false AS webhook_enabled"
    };
    let mut rows: Vec<Value>=sqlx::query_scalar(&format!("SELECT to_jsonb(d) FROM (
        SELECT a.id,a.display_name,a.status,a.avatar_key AS avatar,b.username,b.description,{fields}
        FROM chat_bots b JOIN chat_accounts a ON a.id=b.account_id WHERE $1 OR a.status='active' ORDER BY b.username) d"))
        .bind(admin).fetch_all(&app.db).await?;
    for row in &mut rows {
        row["avatar"] = json!(files::directory_avatar(app, row["avatar"].as_str()).await);
    }
    Ok(json!(rows))
}
pub async fn create(app: &State, owner: &str, data: &Value) -> Result {
    static USERNAME: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^[a-z0-9_]{2,29}bot$").unwrap());
    let data = object(data)?;
    let name = text(&data["display_name"], 120, false)?;
    let username = text(&data["username"], 32, false)?.to_lowercase();
    let description = if data["description"].is_null() {
        ""
    } else {
        text(&data["description"], 512, true)?
    };
    if !USERNAME.is_match(&username)
        || ["trusted_erp", "can_initiate"]
            .iter()
            .any(|key| data.get(key).is_some_and(|v| !v.is_boolean()))
    {
        return Err(INVALID);
    }
    let id = id();
    let (token, digest) = credentials(&id);
    let mut tx = app.db.begin().await?;
    sqlx::query("INSERT INTO chat_accounts(id,display_name,is_bot) VALUES($1,$2,true)")
        .bind(&id)
        .bind(name)
        .execute(&mut *tx)
        .await?;
    if sqlx::query("INSERT INTO chat_bots(account_id,owner_id,username,description,token_hash,can_initiate,trusted_erp)
        VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(username) DO NOTHING")
        .bind(&id).bind(owner).bind(username).bind(description).bind(digest).bind(data["can_initiate"]==true).bind(data["trusted_erp"]==true)
        .execute(&mut *tx).await?.rows_affected()==0 {return Err(ChatError("CHAT_BOT_USERNAME_TAKEN", 409));}
    tx.commit().await?;
    Ok(json!({"id":id,"token":token}))
}
pub async fn manage(app: &State, id: &str, method: &str, data: &Value) -> Result {
    let status = if method == "PATCH" {
        Some(if data["enabled"].as_bool().ok_or(INVALID)? {
            "active"
        } else {
            "locked"
        })
    } else {
        None
    };
    let mut tx = app.db.begin().await?;
    sqlx::query_scalar::<_, String>(
        "SELECT account_id FROM chat_bots WHERE account_id=$1 FOR UPDATE",
    )
    .bind(id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(MISSING)?;
    let output = match method {
        "POST" => {
            let (token, digest) = credentials(id);
            sqlx::query("UPDATE chat_bots SET token_hash=$2 WHERE account_id=$1")
                .bind(id)
                .bind(digest)
                .execute(&mut *tx)
                .await?;
            json!({"token":token})
        }
        "DELETE" => {
            sqlx::query("DELETE FROM chat_accounts WHERE id=$1 AND is_bot")
                .bind(id)
                .execute(&mut *tx)
                .await?;
            json!({"ok":true})
        }
        _ => {
            sqlx::query("UPDATE chat_accounts SET status=$2 WHERE id=$1")
                .bind(id)
                .bind(status)
                .execute(&mut *tx)
                .await?;
            json!({"ok":true})
        }
    };
    tx.commit().await?;
    Ok(output)
}
pub fn object(value: &Value) -> Result {
    let value = if let Some(text) = value.as_str() {
        serde_json::from_str(text).map_err(|_| INVALID)?
    } else {
        value.clone()
    };
    if !value.is_object() {
        return Err(INVALID);
    }
    Ok(value)
}
pub fn sender(row: &Value, trusted: bool) -> Value {
    let mut result = json!({"id":row["id"],"display_name":row["display_name"]});
    if row["username"].as_str().is_some_and(|s| !s.is_empty()) {
        result["username"] = row["username"].clone();
    }
    if trusted && row["erp_user_id"].as_str().is_some_and(|s| !s.is_empty()) {
        result["erp_user_id"] = row["erp_user_id"].clone();
    }
    result
}
pub fn date(row: &Value) -> i64 {
    row["created_at"]
        .as_str()
        .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
        .map_or(0, |s| s.timestamp())
}
pub fn chat(id: &Value, kind: &Value, title: Option<&Value>, channel: bool) -> Value {
    let mut result = json!({"id":id,"type":match kind.as_str() {Some("direct")=>"private",Some("channel") if channel=>"channel",_=>"group"}});
    if let Some(title) = title {
        result["title"] = title.clone();
    }
    result
}
fn group_update(body: &str, username: &str) -> bool {
    static COMMAND: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^/[a-z0-9_]+(?:@([a-z0-9_]+))?(?:\s|$)").unwrap());
    let body = body.to_ascii_lowercase();
    let word = |b: u8| b.is_ascii_alphanumeric() || b == b'_';
    body.match_indices(&format!("@{username}")).any(|(i, s)| {
        (i == 0 || !word(body.as_bytes()[i - 1]))
            && body.as_bytes().get(i + s.len()).is_none_or(|b| !word(*b))
    }) || COMMAND
        .captures(&body)
        .is_some_and(|c| c.get(1).is_none_or(|m| m.as_str() == username))
}
pub async fn enqueue(
    keys: &crate::crypto_store::KeyRing,
    tx: &mut PgConnection,
    message: &Value,
    conversation: &Value,
    user: &str,
) -> Result<()> {
    let conv = message["conversation_id"].as_str().ok_or(INTERNAL)?;
    let rows: Vec<Value>=sqlx::query_scalar("SELECT to_jsonb(b) FROM chat_members m JOIN chat_bots b ON b.account_id=m.user_id
        JOIN chat_accounts a ON a.id=b.account_id WHERE m.conversation_id=$1 AND m.left_at IS NULL AND a.status='active'")
        .bind(conv).fetch_all(&mut *tx).await?;
    if rows.is_empty() {
        return Ok(());
    }
    let author: Value =
        sqlx::query_scalar("SELECT to_jsonb(a) FROM chat_accounts a WHERE id=$1 AND NOT is_bot")
            .bind(user)
            .fetch_optional(&mut *tx)
            .await?
            .unwrap_or_default();
    if author.is_null() {
        return Ok(());
    }
    let reply: Option<String> = if let Some(id) = message["reply_to_id"].as_str() {
        sqlx::query_scalar("SELECT sender_id FROM chat_messages WHERE id=$1")
            .bind(id)
            .fetch_optional(&mut *tx)
            .await?
            .flatten()
    } else {
        None
    };
    let body = message["body"].as_str().ok_or(INTERNAL)?;
    let body = keys.decrypt(crate::crypto_store::BODY, body)?;
    for bot in rows {
        let bot_id = bot["account_id"].as_str().ok_or(INTERNAL)?;
        if conversation["kind"] == "direct" {
            sqlx::query(
                "INSERT INTO chat_bot_peers(bot_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING",
            )
            .bind(bot_id)
            .bind(user)
            .execute(&mut *tx)
            .await?;
        } else if bot["privacy_mode"] == true
            && reply.as_deref() != Some(bot_id)
            && !message["mentions"]
                .as_array()
                .is_some_and(|m| m.iter().any(|id| id == bot_id))
            && !group_update(&body, bot["username"].as_str().ok_or(INTERNAL)?)
        {
            continue;
        }
        let mut payload = json!({"message_id":message["id"],"from":sender(&author,bot["trusted_erp"]==true),
            "chat":chat(&message["conversation_id"],&conversation["kind"],Some(&conversation["title"]),true),"date":date(message)});
        if !message["sticker"].is_null() {
            payload["sticker"] = message["sticker"].clone();
        } else if message["kind"] == "voice"
            && let Some(file) = message["attachments"].get(0)
        {
            payload["voice"] = json!({"file_id":file["id"],"duration":file["duration"].as_f64().unwrap_or_default().ceil(),"mime_type":file["mime_type"]});
        } else {
            if let Some(files) = message["attachments"]
                .as_array()
                .filter(|files| !files.is_empty())
            {
                payload["caption"] = json!(keys.encrypt(crate::crypto_store::BOT_PAYLOAD, &body)?);
                let mut photos = Vec::new();
                for file in files {
                    let file_name = file["file_name"].as_str().ok_or(INTERNAL)?;
                    let file_name = keys.decrypt(crate::crypto_store::FILE_NAME, file_name)?;
                    let file_name = keys.encrypt(crate::crypto_store::BOT_PAYLOAD, &file_name)?;
                    let attachment = json!({"file_id":file["id"],"file_unique_id":file["id"],
                        "file_size":file["file_size"],"file_name":file_name,"mime_type":file["mime_type"]});
                    if file["mime_type"]
                        .as_str()
                        .is_some_and(|mime| mime.starts_with("image/"))
                    {
                        photos.push(attachment);
                    } else if payload.get("document").is_none() {
                        payload["document"] = attachment;
                    }
                }
                if !photos.is_empty() {
                    payload["photo"] = json!(photos);
                }
            }
            payload["text"] = json!(keys.encrypt(crate::crypto_store::BOT_PAYLOAD, &body)?);
        }
        sqlx::query("INSERT INTO chat_bot_updates(bot_id,payload) VALUES($1,$2)")
            .bind(bot_id)
            .bind(json!({"message":payload}))
            .execute(&mut *tx)
            .await?;
    }
    Ok(())
}
pub async fn callback(app: &State, user: &str, message: &str, value: &Value) -> Result {
    let data = text(value, 64, false)?;
    let mut tx = app.db.begin().await?;
    let row: Value=sqlx::query_scalar("SELECT to_jsonb(t) FROM (SELECT m.conversation_id,c.kind,b.account_id,b.trusted_erp
        FROM chat_messages m JOIN chat_conversations c ON c.id=m.conversation_id JOIN chat_bots b ON b.account_id=m.via_bot_id
        JOIN chat_accounts a ON a.id=b.account_id WHERE m.id=$1 AND m.recalled_at IS NULL AND a.status='active') t")
        .bind(message).fetch_optional(&mut *tx).await?.ok_or(MISSING)?;
    let conv = row["conversation_id"].as_str().ok_or(INTERNAL)?;
    let bot = row["account_id"].as_str().ok_or(INTERNAL)?;
    db::conversation(&mut tx, conv, user).await?;
    let markup: Option<Value> = sqlx::query_scalar(
        "SELECT reply_markup FROM chat_messages WHERE id=$1 AND recalled_at IS NULL",
    )
    .bind(message)
    .fetch_optional(&mut *tx)
    .await?
    .flatten();
    if !markup
        .as_ref()
        .and_then(|m| m["inline_keyboard"].as_array())
        .is_some_and(|rows| {
            rows.iter()
                .filter_map(Value::as_array)
                .flatten()
                .any(|b| b["callback_data"] == data)
        })
    {
        return Err(INVALID);
    }
    if !sqlx::query_scalar::<_,bool>("SELECT EXISTS(SELECT 1 FROM chat_members WHERE conversation_id=$1 AND user_id=$2 AND left_at IS NULL)")
        .bind(conv).bind(bot).fetch_one(&mut *tx).await? {return Err(MEMBER);}
    let author: Value = sqlx::query_scalar("SELECT to_jsonb(a) FROM chat_accounts a WHERE id=$1")
        .bind(user)
        .fetch_one(&mut *tx)
        .await?;
    let id = id();
    sqlx::query("INSERT INTO chat_bot_updates(bot_id,payload) VALUES($1,$2)").bind(bot)
        .bind(json!({"callback_query":{"id":id,"data":app.config.keys.encrypt(crate::crypto_store::BOT_PAYLOAD, data)?,"from":sender(&author,row["trusted_erp"]==true),
        "message":{"message_id":message,"chat":chat(&row["conversation_id"],&row["kind"],None,false)}}}))
        .execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(json!({"id":id}))
}
pub async fn commands(app: &State, user: &str, conv: &str) -> Result {
    let mut tx = app.db.begin().await?;
    db::conversation(&mut tx, conv, user).await?;
    let rows: Vec<Value>=sqlx::query_scalar("SELECT to_jsonb(t) FROM (SELECT b.account_id,b.username,b.commands
        FROM chat_bots b JOIN chat_members m ON m.user_id=b.account_id JOIN chat_accounts a ON a.id=b.account_id
        WHERE m.conversation_id=$1 AND m.left_at IS NULL AND a.status='active' ORDER BY b.username) t")
        .bind(conv).fetch_all(&mut *tx).await?;
    tx.commit().await?;
    Ok(json!(rows))
}
