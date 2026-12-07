use crate::crypto_store::{BODY, FILE_NAME, KeyRing, has_link, matches_short};
use crate::{State, archive, core::*, db, files, polls, rate_limit, realtime};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde_json::{Value, json};
use sqlx::PgConnection;
use std::collections::{BTreeMap, HashSet, VecDeque};

const DEPARTMENT: ChatError = ChatError("CHAT_DEPARTMENT_MANAGED", 403);
const CONVERSATION: &str =
    "to_jsonb(chat_conversations) || jsonb_build_object('max_seq',max_seq::text)";
const SETTINGS: &str = "archive_after_days,push_preview,gif_search_enabled,link_preview_enabled";

fn str_field<'a>(value: &'a Value, field: &str) -> Result<&'a str> {
    value[field].as_str().ok_or(INTERNAL)
}
fn input_object(input: &Value) -> Result<()> {
    input.is_object().then_some(()).ok_or(INVALID)
}
fn maybe_text(v: Option<&Value>, limit: usize, empty: bool) -> Result<Option<&str>> {
    v.map(|v| text(v, limit, empty)).transpose()
}
fn maybe_bool(v: Option<&Value>) -> Result<Option<bool>> {
    v.map(|v| v.as_bool().ok_or(INVALID)).transpose()
}
fn cursor(query: &Value, key: &str) -> Result<Option<i64>> {
    query.get(key).map(seq).transpose()
}
fn limit(query: &Value) -> Result<i64> {
    let n = cursor(query, "limit")?.unwrap_or(50);
    if n == 0 {
        return Err(INVALID);
    }
    Ok(n.min(100))
}
fn ids(input: &Value, limit: usize) -> Result<Vec<String>> {
    let rows = input
        .as_array()
        .filter(|a| a.len() <= limit)
        .ok_or(INVALID)?;
    let mut seen = HashSet::new();
    let mut result = Vec::new();
    for value in rows {
        let id = text(value, 200, false)?;
        if seen.insert(id) {
            result.push(id.to_owned());
        }
    }
    Ok(result)
}
pub async fn notify(app: &State, conv: &str, kind: &str) {
    let result: Result<Vec<String>> =
        async { db::members(&mut *app.db.acquire().await?, conv).await }.await;
    if let Ok(users) = result {
        notify_users(app, conv, kind, users);
    } else {
        tracing::warn!("realtime audience lookup failed");
    }
}
fn notify_users(app: &State, conv: &str, kind: &str, users: Vec<String>) {
    realtime::signal(app, json!({"type":kind,"conv":conv}), users);
}
async fn lock_user(tx: &mut PgConnection, user: &str) -> Result<()> {
    sqlx::query("SELECT pg_advisory_xact_lock(480201,hashtext($1))")
        .bind(user)
        .execute(tx)
        .await?;
    Ok(())
}
async fn validate_users(tx: &mut PgConnection, users: &[String]) -> Result<()> {
    let count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM chat_accounts WHERE status='active' AND id=ANY($1::text[])",
    )
    .bind(users)
    .fetch_one(tx)
    .await?;
    if count != users.len() as i64 {
        return Err(INVALID);
    }
    Ok(())
}
async fn not_blocked(tx: &mut PgConnection, user: &str, peers: &[String]) -> Result<()> {
    let blocked: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM chat_blocks
        WHERE (account_id=$1 AND blocked_id=ANY($2::text[])) OR (blocked_id=$1 AND account_id=ANY($2::text[])))")
        .bind(user).bind(peers).fetch_one(tx).await?;
    if blocked {
        return Err(MEMBER);
    }
    Ok(())
}
async fn can_post(
    tx: &mut PgConnection,
    conv: &str,
    user: &str,
    conversation: &Value,
    member: &Value,
) -> Result<()> {
    if conversation["kind"] == "channel" && member["role"] != "admin" {
        return Err(MEMBER);
    }
    if conversation["kind"] == "direct" {
        let peers = sqlx::query_scalar("SELECT user_id FROM chat_members WHERE conversation_id=$1 AND user_id<>$2 AND left_at IS NULL")
            .bind(conv).bind(user).fetch_all(&mut *tx).await?;
        not_blocked(tx, user, &peers).await?;
    }
    Ok(())
}
pub async fn saved(app: &State, user: &str) -> Result {
    let mut tx = app.db.begin().await?;
    let created: Option<String> = sqlx::query_scalar("WITH created AS (
        INSERT INTO chat_conversations(id,kind,created_by) VALUES($1,'saved',$2)
        ON CONFLICT(created_by) WHERE kind='saved' DO NOTHING RETURNING id
    ), member AS (
        INSERT INTO chat_members(conversation_id,user_id,role,pinned) SELECT id,$2,'admin',true FROM created
    ) SELECT id FROM created UNION ALL SELECT id FROM chat_conversations WHERE kind='saved' AND created_by=$2")
        .bind(id()).bind(user).fetch_optional(&mut *tx).await?;
    let saved = match created {
        Some(id) => id,
        None => {
            sqlx::query_scalar(
                "SELECT id FROM chat_conversations WHERE kind='saved' AND created_by=$1",
            )
            .bind(user)
            .fetch_one(&mut *tx)
            .await?
        }
    };
    tx.commit().await?;
    Ok(json!({"id":saved}))
}
pub async fn list_conversations(app: &State, user: &str) -> Result {
    saved(app, user).await?;
    let mut rows: Vec<Value> = sqlx::query_scalar(include_str!("../sql/list-conversations.sql"))
        .bind(user)
        .fetch_all(&app.db)
        .await?;
    for row in &mut rows {
        let direct = row["kind"] == "direct";
        let mut peer = Value::Null;
        if let Some(people) = row["members"].as_array_mut() {
            for person in people {
                let id = str_field(person, "id")?;
                if direct && id != user {
                    peer = person["name"].clone();
                }
                person["avatar"] =
                    json!(files::directory_avatar(app, person["avatar"].as_str()).await);
            }
        }
        if row["title"].is_null() {
            row["title"] = peer;
        }
        row["last_message"] = format_message(row["last_message"].take());
    }
    Ok(json!({"conversations":rows}))
}
pub fn direct_key(user: &str, peer: &str) -> String {
    let mut pair = [user, peer];
    pair.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    pair.map(files::encode_component).join("|")
}
pub async fn create(app: &State, user: &str, input: &Value) -> Result {
    let kind = input["kind"]
        .as_str()
        .filter(|k| matches!(*k, "direct" | "group"))
        .ok_or(INVALID)?;
    let (mut people, key, title) = if kind == "direct" {
        let peer = text(&input["userId"], 200, false)?;
        if peer == user {
            return Err(INVALID);
        }
        let key = direct_key(user, peer);
        (vec![peer.to_owned()], Some(key), None)
    } else {
        (
            ids(&input["memberIds"], 200)?,
            None,
            Some(text(&input["title"], 200, false)?.trim()),
        )
    };
    people.retain(|id| id != user);
    if people.len() >= 200 {
        return Err(INVALID);
    }
    let mut tx = app.db.begin().await?;
    not_blocked(&mut tx, user, &people).await?;
    people.push(user.to_owned());
    let existing_query =
        format!("SELECT {CONVERSATION} FROM chat_conversations WHERE direct_key=$1");
    if kind == "group" {
        lock_user(&mut tx, user).await?;
        let count: i64 = sqlx::query_scalar("SELECT count(*) FROM chat_conversations WHERE kind='group' AND created_by=$1
            AND created_at>=date_trunc('day',now() AT TIME ZONE 'Asia/Ho_Chi_Minh') AT TIME ZONE 'Asia/Ho_Chi_Minh'")
            .bind(user).fetch_one(&mut *tx).await?;
        if count >= 10 {
            return Err(RATE);
        }
    } else if let Some(existing) = sqlx::query_scalar::<_, Value>(&existing_query)
        .bind(&key)
        .fetch_optional(&mut *tx)
        .await?
    {
        db::member(&mut tx, str_field(&existing, "id")?, user, false).await?;
        tx.commit().await?;
        return Ok(existing);
    }
    validate_users(&mut tx, &people).await?;
    let conv = id();
    let result = sqlx::query_scalar(&format!(
        "INSERT INTO chat_conversations(id,kind,title,direct_key,created_by)
        VALUES($1,$2,$3,$4,$5) ON CONFLICT(direct_key) DO NOTHING RETURNING {CONVERSATION}"
    ))
    .bind(&conv)
    .bind(kind)
    .bind(title)
    .bind(&key)
    .bind(user)
    .fetch_optional(&mut *tx)
    .await?;
    let Some(row) = result else {
        let existing = sqlx::query_scalar(&existing_query)
            .bind(&key)
            .fetch_one(&mut *tx)
            .await?;
        db::member(&mut tx, str_field(&existing, "id")?, user, false).await?;
        tx.commit().await?;
        return Ok(existing);
    };
    sqlx::query(
        "INSERT INTO chat_members(conversation_id,user_id,role) SELECT $1,id,
        CASE WHEN $2='group' AND id=$3 THEN 'admin' ELSE 'member' END FROM unnest($4::text[]) id",
    )
    .bind(&conv)
    .bind(kind)
    .bind(user)
    .bind(&people)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    notify_users(app, &conv, "chat", people);
    Ok(row)
}
pub async fn create_channel(app: &State, user: &str, input: &Value) -> Result {
    let title = text(&input["title"], 200, false)?.trim();
    let conv = id();
    let mut tx = app.db.begin().await?;
    sqlx::query(
        "INSERT INTO chat_conversations(id,kind,title,created_by) VALUES($1,'channel',$2,$3)",
    )
    .bind(&conv)
    .bind(title)
    .bind(user)
    .execute(&mut *tx)
    .await?;
    sqlx::query("INSERT INTO chat_members(conversation_id,user_id,role) VALUES($1,$2,'admin')")
        .bind(&conv)
        .bind(user)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    notify_users(app, &conv, "chat", vec![user.to_owned()]);
    Ok(json!({"id":conv}))
}
pub async fn update(app: &State, user: &str, conv: &str, input: &Value) -> Result {
    input_object(input)?;
    let mut tx = app.db.begin().await?;
    let (conversation, member) = db::conversation(&mut tx, conv, user).await?;
    if conversation["kind"] == "department" {
        return Err(DEPARTMENT);
    }
    if conversation["kind"] != "group" || member["role"] != "admin" {
        return Err(MEMBER);
    }
    let title = maybe_text(input.get("title"), 200, false)?
        .map(str::trim)
        .or_else(|| conversation["title"].as_str());
    let old = conversation["avatar_key"].as_str();
    let avatar = match input.get("avatarKey") {
        None => old,
        Some(Value::Null) => None,
        Some(value) => Some(text(value, 1024, false)?),
    };
    match input.get("pinnedMessageId") {
        None => {}
        Some(Value::Null) => {
            sqlx::query("DELETE FROM chat_pins WHERE conversation_id=$1")
                .bind(conv)
                .execute(&mut *tx)
                .await?;
        }
        Some(value) => write_pin(&mut tx, user, conv, text(value, 200, false)?, true).await?,
    }
    if let Some(avatar) = avatar.filter(|_| avatar != old) {
        let mime: String = sqlx::query_scalar("SELECT mime_type FROM chat_attachments WHERE conversation_id=$1 AND s3_key=$2 AND uploaded_by=$3
            AND uploaded_at>clock_timestamp()-interval '1 hour' AND message_id IS NULL AND revoked_at IS NULL
            AND mime_type IN ('image/png','image/jpeg','image/webp','image/gif','image/avif') FOR UPDATE")
            .bind(conv).bind(avatar).bind(user).fetch_optional(&mut *tx).await?.ok_or(INVALID)?;
        files::validate_group_avatar(&app.storage, avatar, &mime).await?;
    }
    if let Some(old) = old.filter(|_| avatar != old) {
        sqlx::query("UPDATE chat_attachments SET revoked_at=now() WHERE s3_key=$1 AND conversation_id=$2 AND message_id IS NULL")
            .bind(old)
            .bind(conv)
            .execute(&mut *tx)
            .await?;
    }
    let mut result: Value = sqlx::query_scalar(&format!(
        "UPDATE chat_conversations SET title=$2,avatar_key=$3 WHERE id=$1 RETURNING {CONVERSATION}"
    ))
    .bind(conv)
    .bind(title)
    .bind(avatar)
    .fetch_one(&mut *tx)
    .await?;
    result["avatar_attachment_id"] = json!(
        sqlx::query_scalar::<_, String>("SELECT id FROM chat_attachments WHERE s3_key=$1 AND conversation_id=$2 AND message_id IS NULL AND revoked_at IS NULL")
            .bind(avatar)
            .bind(conv)
            .fetch_optional(&mut *tx)
            .await?
    );
    tx.commit().await?;
    notify(app, conv, "chat").await;
    Ok(result)
}
pub async fn change_members(
    app: &State,
    user: &str,
    conv: &str,
    input: &Value,
    remove: bool,
) -> Result {
    let people = if let Some(list) = input.get("memberIds") {
        ids(list, 200)?
    } else {
        vec![text(&input["userId"], 200, false)?.to_owned()]
    };
    if people.is_empty() {
        return Err(INVALID);
    }
    let role = input
        .get("role")
        .filter(|v| !v.is_null())
        .map(|v| {
            v.as_str()
                .filter(|r| matches!(*r, "admin" | "member"))
                .ok_or(INVALID)
        })
        .transpose()?;
    let mut tx = app.db.begin().await?;
    let (conversation, member) = db::conversation(&mut tx, conv, user).await?;
    if conversation["kind"] == "department" {
        return Err(DEPARTMENT);
    }
    if conversation["kind"] != "group" {
        return Err(INVALID);
    }
    if !(member["role"] == "admin" || remove && people.len() == 1 && people[0] == user) {
        return Err(MEMBER);
    }
    if remove {
        sqlx::query("UPDATE chat_members SET left_at=now() WHERE conversation_id=$1 AND user_id=ANY($2::text[]) AND left_at IS NULL")
            .bind(conv).bind(&people).execute(&mut *tx).await?;
    } else {
        validate_users(&mut tx, &people).await?;
        let active: Vec<String> = sqlx::query_scalar(
            "SELECT user_id FROM chat_members WHERE conversation_id=$1 AND left_at IS NULL",
        )
        .bind(conv)
        .fetch_all(&mut *tx)
        .await?;
        let added: Vec<_> = people
            .iter()
            .filter(|p| !active.contains(p))
            .cloned()
            .collect();
        not_blocked(&mut tx, user, &added).await?;
        if active.len()+added.len()>200 || (role==Some("admin") && sqlx::query_scalar::<_,bool>(
            "SELECT EXISTS(SELECT 1 FROM chat_accounts WHERE is_bot AND id=ANY($1::text[]))").bind(&people).fetch_one(&mut *tx).await?) {
            return Err(INVALID);
        }
        sqlx::query("INSERT INTO chat_members(conversation_id,user_id,role,last_read_seq)
            SELECT $1,id,COALESCE($3,'member'),$4 FROM unnest($2::text[]) id
            ON CONFLICT(conversation_id,user_id) DO UPDATE SET
            role=COALESCE($3,CASE WHEN chat_members.left_at IS NULL THEN chat_members.role ELSE 'member' END),
            joined_at=CASE WHEN chat_members.left_at IS NULL THEN chat_members.joined_at ELSE now() END,
            last_read_seq=CASE WHEN chat_members.left_at IS NULL THEN chat_members.last_read_seq ELSE EXCLUDED.last_read_seq END,left_at=NULL")
            .bind(conv).bind(&people).bind(role).bind(seq(&conversation["max_seq"])?).execute(&mut *tx).await?;
    }
    sqlx::query("UPDATE chat_members SET role='admin' WHERE conversation_id=$1 AND user_id=(
        SELECT user_id FROM chat_members WHERE conversation_id=$1 AND left_at IS NULL ORDER BY joined_at,user_id LIMIT 1)
        AND NOT EXISTS(SELECT 1 FROM chat_members WHERE conversation_id=$1 AND left_at IS NULL AND role='admin')")
        .bind(conv).execute(&mut *tx).await?;
    let audience = db::members(&mut tx, conv).await?;
    tx.commit().await?;
    notify_users(app, conv, "chat", audience);
    Ok(json!({"ok":true}))
}
pub async fn update_me(app: &State, user: &str, conv: &str, input: &Value) -> Result {
    input_object(input)?;
    let archived = maybe_bool(input.get("archived"))?;
    let unread = maybe_bool(input.get("markedUnread"))?;
    let draft = maybe_text(input.get("draft"), 4096, true)?;
    let pinned = maybe_bool(input.get("pinned"))?;
    let mute = maybe_text(input.get("mutedUntil").filter(|v| !v.is_null()), 50, false)?
        .map(|value| {
            chrono::DateTime::parse_from_rfc3339(value)
                .map(|value| value.to_rfc3339())
                .map_err(|_| INVALID)
        })
        .transpose()?;
    let mut tx = app.db.begin().await?;
    let (conversation, _) = db::conversation(&mut tx, conv, user).await?;
    if conversation["kind"] == "saved" && (pinned == Some(false) || archived == Some(true)) {
        return Err(INVALID);
    }
    let result = sqlx::query_scalar("WITH changed AS (UPDATE chat_members SET pinned=COALESCE($3,pinned),
        archived=COALESCE($6,archived),marked_unread=COALESCE($7,marked_unread),draft=COALESCE($8,draft),
        muted_until=CASE WHEN $4 THEN $5::text::timestamptz ELSE muted_until END
        WHERE conversation_id=$1 AND user_id=$2 RETURNING pinned,muted_until,archived,marked_unread,draft)
        SELECT to_jsonb(changed) FROM changed")
        .bind(conv).bind(user).bind(pinned).bind(input.get("mutedUntil").is_some()).bind(mute).bind(archived).bind(unread).bind(draft).fetch_one(&mut *tx).await?;
    tx.commit().await?;
    notify_users(app, conv, "chat", vec![user.to_owned()]);
    Ok(result)
}

async fn message(tx: &mut PgConnection, id: &str) -> Result<Option<Value>> {
    Ok(sqlx::query_scalar(&format!(
        "SELECT to_jsonb(row) FROM (SELECT {} FROM chat_messages m WHERE m.id=$1) row",
        db::MESSAGE
    ))
    .bind(id)
    .fetch_optional(tx)
    .await?
    .map(format_message))
}
async fn reference(tx: &mut PgConnection, id: &str) -> Result<String> {
    sqlx::query_scalar("SELECT conversation_id FROM chat_messages WHERE id=$1
        UNION ALL SELECT conversation_id FROM chat_archives WHERE message_ids @> jsonb_build_array($1::text) LIMIT 1")
        .bind(id).fetch_optional(tx).await?.ok_or(MISSING)
}
async fn message_exists(tx: &mut PgConnection, conv: &str, id: &str) -> Result<bool> {
    Ok(sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM chat_messages WHERE conversation_id=$1 AND id=$2
        UNION ALL SELECT 1 FROM chat_archives WHERE conversation_id=$1 AND message_ids @> jsonb_build_array($2::text))")
        .bind(conv).bind(id).fetch_one(tx).await?)
}
async fn read_status(tx: &mut PgConnection, conv: &str, rows: &mut [Value]) -> Result<()> {
    if rows.is_empty() {
        return Ok(());
    }
    let members: Vec<(String,String,i64)> = sqlx::query_as("SELECT cm.user_id,u.display_name,cm.last_read_seq FROM chat_members cm
        JOIN chat_accounts u ON u.id=cm.user_id WHERE cm.conversation_id=$1 AND cm.left_at IS NULL ORDER BY cm.last_read_seq DESC")
        .bind(conv).fetch_all(tx).await?;
    for row in rows {
        let seq = seq(&row["seq"])?;
        let sender = row["sender_id"].as_str();
        let readers: Vec<_> = members
            .iter()
            .take_while(|(_, _, read)| *read >= seq)
            .filter(|(id, _, _)| Some(id.as_str()) != sender)
            .collect();
        row["read_count"] = json!(readers.len());
        if members.len() <= 20 {
            row["read_by"] = json!(
                readers
                    .into_iter()
                    .map(|(id, name, _)| json!({"id":id,"name":name}))
                    .collect::<Vec<_>>()
            );
        }
    }
    Ok(())
}
fn content_key(item: &Value) -> Result<(chrono::DateTime<chrono::FixedOffset>, String)> {
    let time = chrono::DateTime::parse_from_rfc3339(str_field(item, "created_at")?)
        .map_err(|_| INTERNAL)?;
    Ok((time, str_field(item, "id")?.to_owned()))
}

fn content_urls() -> &'static regex::Regex {
    static URLS: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r#"(?i)https?://[^\s<>"']+"#).expect("valid HTTP URL pattern")
    });
    &URLS
}

fn insert_content(
    entries: &mut BTreeMap<(chrono::DateTime<chrono::FixedOffset>, String), Value>,
    cursor: &Option<(chrono::DateTime<chrono::FixedOffset>, String)>,
    limit: usize,
    entry: Value,
) -> Result<()> {
    let key = content_key(&entry)?;
    if cursor.as_ref().is_none_or(|before| &key < before) {
        entries.insert(key, entry);
        if entries.len() > limit {
            entries.pop_first();
        }
    }
    Ok(())
}

fn collect_text_content(
    keys: &KeyRing,
    message: &Value,
    has_files: bool,
    kind: &str,
    search: &str,
    mut visit: impl FnMut(Value) -> Result<()>,
) -> Result<()> {
    let id = str_field(message, "id")?;
    let body = keys.readable(
        BODY,
        message["body"].as_str().unwrap_or_default(),
        message.get("id"),
    );
    let mut add = |entry_id: String, name: &str, kind: &str, url: Option<&str>| -> Result<()> {
        if name.to_lowercase().contains(search) {
            visit(json!({"id":entry_id,"name":name,"size":null,"mime":null,
                "created_at":message["created_at"],"message_id":id,"kind":kind,"url":url}))?;
        }
        Ok(())
    };
    let mut links = content_urls().find_iter(&body).enumerate().peekable();
    if links.peek().is_none() {
        if !has_files && kind != "link" && !body.trim_matches(' ').is_empty() {
            add(format!("{id}:note"), &body, "note", None)?;
        }
    } else if kind != "note" {
        for (index, found) in links {
            let url = found
                .as_str()
                .trim_end_matches(['.', ',', ';', ':', '!', '?', ')', ']', '}']);
            if url
                .split_once("://")
                .is_some_and(|(_, rest)| !rest.is_empty())
            {
                add(format!("{id}:link:{}", index + 1), url, "link", Some(url))?;
            }
        }
    }
    Ok(())
}

pub async fn list_attachments(app: &State, user: &str, conv: &str, query: &Value) -> Result {
    let mut tx = app.db.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
        .execute(&mut *tx)
        .await?;
    db::member(&mut tx, conv, user, false).await?;
    let kind = maybe_text(query.get("kind"), 10, false)?.unwrap_or("all");
    if !matches!(kind, "all" | "media" | "file" | "link" | "note") {
        return Err(INVALID);
    }
    let search = maybe_text(query.get("q"), 200, true)?.unwrap_or_default();
    let before = maybe_text(query.get("before"), 260, true)?.unwrap_or_default();
    let (time, key) = if before.is_empty() {
        (None, None)
    } else {
        let (time, key) = before.split_once('|').ok_or(INVALID)?;
        chrono::DateTime::parse_from_rfc3339(time).map_err(|_| INVALID)?;
        if key.is_empty() {
            return Err(INVALID);
        }
        (Some(time), Some(key))
    };
    let limit = limit(query)?;
    let cursor = time
        .zip(key)
        .map(|(time, key)| {
            chrono::DateTime::parse_from_rfc3339(time)
                .map(|time| (time, key.to_owned()))
                .map_err(|_| INVALID)
        })
        .transpose()?;
    let mut entries = BTreeMap::new();
    let search = search.to_lowercase();
    let size = limit as usize + 1;
    if matches!(kind, "all" | "media" | "file") {
        let mut files = sqlx::query_scalar::<_, Value>(include_str!("../sql/list-attachments.sql"))
            .bind(conv)
            .bind(user)
            .bind(kind)
            .bind(time)
            .bind(key)
            .fetch(&mut *tx);
        while let Some(mut file) = futures_util::TryStreamExt::try_next(&mut files).await? {
            let name =
                app.config
                    .keys
                    .readable(FILE_NAME, str_field(&file, "name")?, file.get("id"));
            if name.to_lowercase().contains(&search) {
                file["name"] = json!(name);
                entries.insert(content_key(&file)?, file);
                if entries.len() == size {
                    break;
                }
            }
        }
    }
    if matches!(kind, "all" | "link" | "note") {
        let mut messages = sqlx::query_scalar::<_, Value>(
            "SELECT to_jsonb(visible) FROM (
             SELECT m.id,m.body,m.created_at,EXISTS(SELECT 1 FROM chat_attachments a WHERE a.message_id=m.id AND a.revoked_at IS NULL) AS has_files
             FROM chat_messages m WHERE m.conversation_id=$1 AND m.recalled_at IS NULL AND m.kind NOT IN ('system','call')
             AND ($3::text IS NULL OR m.created_at <= $3::text::timestamptz)
             AND ($4 <> 'link' OR m.search_v < 3 OR m.has_link)
             AND NOT EXISTS(SELECT 1 FROM chat_hidden_messages h WHERE h.account_id=$2 AND h.message_id=m.id)
             ORDER BY m.created_at DESC,m.id COLLATE \"C\" DESC) visible",
        ).bind(conv).bind(user).bind(time).bind(kind).fetch(&mut *tx);
        while let Some(message) = futures_util::TryStreamExt::try_next(&mut messages).await? {
            let (created, _) = content_key(&message)?;
            if entries.len() == size
                && entries
                    .first_key_value()
                    .is_some_and(|((time, _), _)| created < *time)
            {
                break;
            }
            collect_text_content(
                &app.config.keys,
                &message,
                message["has_files"] == true,
                kind,
                &search,
                |entry| insert_content(&mut entries, &cursor, size, entry),
            )?;
        }
        drop(messages);
        let archives: Vec<Value> = sqlx::query_scalar(
            "SELECT to_jsonb(a) - 'client_keys' - 'message_seqs' - 'message_ids'
             FROM chat_archives a WHERE conversation_id=$1
             AND ($2::text IS NULL OR month <= to_char(($2::text)::timestamptz AT TIME ZONE 'UTC','YYYY-MM'))
             ORDER BY month DESC, part DESC",
        ).bind(conv).bind(time).fetch_all(&mut *tx).await?;
        for item in archives {
            let month = str_field(&item, "month")?;
            if entries.len() > limit as usize
                && entries.first_key_value().is_some_and(|((time, _), _)| {
                    time.with_timezone(&chrono::Utc)
                        .format("%Y-%m")
                        .to_string()
                        .as_str()
                        > month
                })
            {
                break;
            }
            let metadata: Vec<(String, bool, bool)> = sqlx::query_as(
                "SELECT messages.id, EXISTS(SELECT 1 FROM chat_hidden_messages h WHERE h.account_id=$2 AND h.message_id=messages.id),
                 EXISTS(SELECT 1 FROM chat_attachments a WHERE a.message_id=messages.id AND a.revoked_at IS NULL)
                 FROM chat_archives ar CROSS JOIN LATERAL jsonb_array_elements_text(ar.message_ids) AS messages(id)
                 WHERE ar.id=$1",
            ).bind(str_field(&item, "id")?).bind(user).fetch_all(&mut *tx).await?;
            let metadata: std::collections::HashMap<_, _> = metadata
                .into_iter()
                .map(|(id, hidden, has_files)| (id, (hidden, has_files)))
                .collect();
            archive::read(app, &item, |message| {
                let id = str_field(&message, "id")?;
                let (hidden, has_files) = metadata.get(id).copied().ok_or(INTERNAL)?;
                if hidden
                    || !message["recalled_at"].is_null()
                    || matches!(message["kind"].as_str(), Some("system" | "call"))
                {
                    return Ok(());
                }
                collect_text_content(
                    &app.config.keys,
                    &message,
                    has_files,
                    kind,
                    &search,
                    |entry| insert_content(&mut entries, &cursor, size, entry),
                )
            })
            .await?;
        }
    }
    let mut items: Vec<_> = entries.into_values().rev().collect();
    tx.commit().await?;
    let next_before = if items.len() > limit as usize {
        items.pop();
        let last = items.last().ok_or(INTERNAL)?;
        Some(format!(
            "{}|{}",
            str_field(last, "created_at")?,
            str_field(last, "id")?
        ))
    } else {
        None
    };
    Ok(json!({"items":items,"next_before":next_before}))
}

pub async fn list_messages(app: &State, user: &str, conv: &str, query: &Value) -> Result {
    let before = cursor(query, "before")?;
    let after = cursor(query, "after")?;
    let limit = limit(query)?;
    let order = if after.is_some() { "ASC" } else { "DESC" };
    let mut tx = app.db.begin().await?;
    db::member(&mut tx, conv, user, true).await?;
    let mut rows: Vec<Value> = sqlx::query_scalar(&format!("SELECT to_jsonb(row) FROM (SELECT {} FROM chat_messages m
        WHERE m.conversation_id=$1 AND ($2::bigint IS NULL OR m.seq<$2) AND ($3::bigint IS NULL OR m.seq>$3)
        AND NOT EXISTS(SELECT 1 FROM chat_hidden_messages h WHERE h.account_id=$5 AND h.message_id=m.id)
        ORDER BY m.seq {order} LIMIT $4) row",db::MESSAGE)).bind(conv).bind(before).bind(after).bind(limit).bind(user).fetch_all(&mut *tx).await?;
    if after.is_none() {
        rows.reverse();
    }
    let mut rows: Vec<_> = rows.into_iter().map(format_message).collect();
    crate::reactions::attach(&mut tx, user, &mut rows).await?;
    polls::attach(&mut tx, user, &mut rows).await?;
    read_status(&mut tx, conv, &mut rows).await?;
    tx.commit().await?;
    Ok(json!({"messages":rows}))
}
fn erp_link(input: &Value) -> Result<Option<Value>> {
    if input.is_null() {
        return Ok(None);
    }
    let kind = text(&input["type"], 80, false)?;
    if !kind.as_bytes()[0].is_ascii_alphabetic()
        || !kind
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
    {
        return Err(INVALID);
    }
    let mut result = json!({"type":kind,"id":text(&input["id"],200,false)?});
    for (field, limit) in [("planId", 200), ("code", 400)] {
        if !input[field].is_null() {
            result[field] = json!(text(&input[field], limit, false)?);
        }
    }
    Ok(Some(result))
}
async fn mentions(
    tx: &mut PgConnection,
    conv: &str,
    user: &str,
    conversation: &Value,
    member: &Value,
    body: &str,
    input: Option<&Value>,
) -> Result<Vec<String>> {
    let ids = input.map(|v| ids(v, 200)).transpose()?.unwrap_or_default();
    let lower = body.to_ascii_lowercase();
    let all = lower.match_indices("@all").any(|(start, word)| {
        lower[..start]
            .chars()
            .next_back()
            .is_none_or(char::is_whitespace)
            && lower[start + word.len()..]
                .chars()
                .next()
                .is_none_or(|c| c.is_whitespace() || ".,!?;:".contains(c))
    });
    if all && (conversation["kind"] != "group" || member["role"] != "admin") {
        return Err(MEMBER);
    }
    if !all && ids.is_empty() {
        return Ok(ids);
    }
    let members = db::members(tx, conv).await?;
    if ids.iter().any(|id| !members.contains(id)) {
        return Err(INVALID);
    }
    Ok((if all { members } else { ids })
        .into_iter()
        .filter(|id| id != user)
        .collect())
}
pub async fn attachment_names(
    keys: &KeyRing,
    tx: &mut PgConnection,
    id: &str,
) -> Result<Vec<String>> {
    let names: Vec<String> = sqlx::query_scalar(
        "SELECT file_name FROM chat_attachments WHERE message_id=$1 AND revoked_at IS NULL",
    )
    .bind(id)
    .fetch_all(tx)
    .await?;
    names
        .iter()
        .map(|name| {
            keys.decrypt(FILE_NAME, name)
                .map(|value| value.into_owned())
        })
        .collect()
}

async fn refresh_search(keys: &KeyRing, tx: &mut PgConnection, id: &str, body: &str) -> Result<()> {
    let names = attachment_names(keys, tx, id).await?;
    sqlx::query("UPDATE chat_messages SET search=to_tsvector('simple',$2) WHERE id=$1")
        .bind(id)
        .bind(keys.vector(body, &names))
        .execute(tx)
        .await?;
    Ok(())
}

struct Attachments {
    keys: Vec<String>,
    widths: Vec<Option<i32>>,
    heights: Vec<Option<i32>>,
}
impl Attachments {
    fn parse(conv: &str, input: Option<&Value>) -> Result<Self> {
        let mut files = Self {
            keys: Vec::new(),
            widths: Vec::new(),
            heights: Vec::new(),
        };
        let Some(input) = input else {
            return Ok(files);
        };
        let list = input.as_array().filter(|a| a.len() <= 10).ok_or(INVALID)?;
        let prefix = format!("chat/{conv}/");
        let mut seen = HashSet::new();
        let dimension = |v: &Value| -> Result<Option<i32>> {
            if v.is_null() {
                return Ok(None);
            }
            v.as_i64()
                .and_then(|n| i32::try_from(n).ok())
                .filter(|n| *n > 0)
                .map(Some)
                .ok_or(INVALID)
        };
        for file in list {
            let key = text(&file["key"], 1024, false)?;
            if !key.starts_with(&prefix) || !seen.insert(key) {
                return Err(INVALID);
            }
            files.keys.push(key.to_owned());
            files.widths.push(dimension(&file["width"])?);
            files.heights.push(dimension(&file["height"])?);
        }
        Ok(files)
    }
    async fn attach(
        &self,
        tx: &mut PgConnection,
        id: &str,
        conv: &str,
        user: &str,
        voice: bool,
    ) -> Result<()> {
        if self.keys.is_empty() {
            return Ok(());
        }
        let changed = sqlx::query("UPDATE chat_attachments a SET message_id=$1,width=f.width,height=f.height
            FROM unnest($4::text[],$5::int[],$6::int[]) AS f(key,width,height)
            WHERE a.conversation_id=$2 AND a.uploaded_by=$3 AND a.s3_key=f.key AND (a.voice_duration IS NOT NULL)=$7
            AND a.message_id IS NULL AND a.revoked_at IS NULL AND a.uploaded_at>clock_timestamp()-interval '1 hour'
            AND NOT EXISTS(SELECT 1 FROM chat_conversations c WHERE c.avatar_key=a.s3_key)")
            .bind(id).bind(conv).bind(user).bind(&self.keys).bind(&self.widths).bind(&self.heights).bind(voice)
            .execute(tx).await?.rows_affected();
        if changed != self.keys.len() as u64 {
            return Err(INVALID);
        }
        Ok(())
    }
}
pub async fn send(app: &State, user: &str, conv: &str, input: &Value) -> Result {
    send_with_bot(app, user, conv, input, None).await
}
pub async fn send_with_bot(
    app: &State,
    user: &str,
    conv: &str,
    input: &Value,
    bot: Option<(&str, Value)>,
) -> Result {
    input_object(input)?;
    let poll = input
        .get("poll")
        .filter(|v| !v.is_null())
        .map(polls::Poll::parse)
        .transpose()?;
    let sticker = maybe_text(input.get("stickerId").filter(|v| !v.is_null()), 200, false)?;
    let empty = json!("");
    let body = text(
        input.get("body").filter(|v| !v.is_null()).unwrap_or(&empty),
        if bot.is_some() { 4096 } else { 4000 },
        true,
    )?;
    let client = maybe_text(
        input
            .get("clientId")
            .filter(|v| bot.is_none() || !v.is_null()),
        200,
        false,
    )?;
    let reply = maybe_text(input.get("replyToId").filter(|v| !v.is_null()), 200, false)?;
    let link = erp_link(&input["erpLink"])?;
    let files = Attachments::parse(conv, input.get("attachments"))?;
    let waveform = input.get("waveform").filter(|v| !v.is_null());
    let voice = waveform.is_some();
    let kind = if poll.is_some() {
        "poll"
    } else if voice {
        "voice"
    } else if sticker.is_some() {
        "sticker"
    } else {
        "text"
    };
    if let Some(wave) = waveform
        && (files.keys.len() != 1
            || !wave.as_array().is_some_and(|a| {
                a.len() <= 100
                    && a.iter()
                        .all(|v| v.as_f64().is_some_and(|n| (0.0..=1.0).contains(&n)))
            }))
    {
        return Err(INVALID);
    }
    if if kind == "text" {
        body.trim().is_empty() && files.keys.is_empty() && link.is_none()
    } else {
        !body.is_empty()
            || link.is_some()
            || (kind != "voice" && !files.keys.is_empty())
            || (kind != "sticker" && sticker.is_some())
            || (poll.is_some() && voice)
    } {
        return Err(INVALID);
    }
    let meta = waveform.map(|wave| json!({"waveform":wave}));
    let mut tx = app.db.begin().await?;
    lock_user(&mut tx, user).await?;
    if let Some((hash, _)) = &bot {
        sqlx::query_scalar::<_, String>(
            "SELECT b.account_id FROM chat_bots b JOIN chat_accounts a ON a.id=b.account_id
            WHERE b.account_id=$1 AND b.token_hash=$2 AND a.status='active' FOR SHARE OF b",
        )
        .bind(user)
        .bind(hash)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(AUTH)?;
    }

    let (conversation, member) = db::conversation(&mut tx, conv, user).await?;
    can_post(&mut tx, conv, user, &conversation, &member).await?;
    if poll.is_some()
        && !matches!(
            conversation["kind"].as_str(),
            Some("group" | "department" | "channel")
        )
    {
        return Err(INVALID);
    }
    let mentions = mentions(
        &mut tx,
        conv,
        user,
        &conversation,
        &member,
        body,
        input.get("mentionIds"),
    )
    .await?;
    if let Some(client) = client {
        let existing: Option<(String, String)> = sqlx::query_as(
            "SELECT id,conversation_id FROM chat_messages WHERE sender_id=$1 AND client_id=$2",
        )
        .bind(user)
        .bind(client)
        .fetch_optional(&mut *tx)
        .await?;
        if let Some((id, other)) = existing {
            if other != conv {
                return Err(INVALID);
            }
            let mut result = message(&mut tx, &id).await?.ok_or(INTERNAL)?;
            polls::attach(&mut tx, user, std::slice::from_mut(&mut result)).await?;
            tx.commit().await?;
            return Ok(result);
        }
        let archive: Option<Value> = sqlx::query_scalar("SELECT to_jsonb(a) FROM chat_archives a WHERE client_keys @> jsonb_build_array($1::text) LIMIT 1")
            .bind(json!([user,client]).to_string()).fetch_optional(&mut *tx).await?;
        if let Some(archive) = archive {
            if archive["conversation_id"] != conv {
                return Err(INVALID);
            }
            let mut result = None;
            archive::read(app, &archive, |row: Value| {
                if row["sender_id"] == user && row["client_id"] == client {
                    result = Some(row);
                }
                Ok(())
            })
            .await?;
            tx.commit().await?;
            return result.ok_or(INTERNAL);
        }
    }
    if bot.is_some() {
        let (global,direct,group):(i64,i64,i64)=sqlx::query_as("SELECT
            count(*) FILTER (WHERE created_at>clock_timestamp()-interval '1 second'),
            count(*) FILTER (WHERE conversation_id=$2 AND created_at>clock_timestamp()-interval '1 second'),
            count(*) FILTER (WHERE conversation_id=$2)
            FROM chat_messages WHERE sender_id=$1 AND created_at>clock_timestamp()-interval '1 minute'")
            .bind(user).bind(conv).fetch_one(&mut *tx).await?;
        if global >= 30 || (conversation["kind"] == "direct" && direct >= 1) {
            return Err(RATE);
        }
        if conversation["kind"] != "direct" && group >= 20 {
            return Err(crate::bot_api::GROUP_RATE);
        }
    } else {
        let count: i64 = sqlx::query_scalar("SELECT count(*) FROM chat_messages WHERE sender_id=$1 AND created_at>clock_timestamp()-interval '1 minute'")
            .bind(user).fetch_one(&mut *tx).await?;
        if count >= 30 {
            return Err(RATE);
        }
    }
    if let Some(sticker) = sticker {
        sqlx::query_scalar::<_,String>("SELECT s.id FROM chat_stickers s JOIN chat_sticker_packs p ON p.id=s.pack_id
            WHERE s.id=$1 AND s.deleted_at IS NULL AND p.active AND p.deleted_at IS NULL FOR SHARE OF p,s")
            .bind(sticker).fetch_optional(&mut *tx).await?.ok_or(INVALID)?;
    }
    if let Some(reply) = reply
        && !message_exists(&mut tx, conv, reply).await?
    {
        return Err(MISSING);
    }
    let number: i64 = sqlx::query_scalar(
        "UPDATE chat_conversations SET max_seq=max_seq+1 WHERE id=$1 RETURNING max_seq",
    )
    .bind(conv)
    .fetch_one(&mut *tx)
    .await?;
    let id = id();
    sqlx::query("INSERT INTO chat_messages(id,conversation_id,seq,sender_id,sender_name,kind,body,reply_to_id,erp_link,client_id,search,search_v,created_at,mentions,meta,reply_markup,via_bot_id,entities,sticker_id,has_link)
        VALUES($1,$2,$3,$4,(SELECT display_name FROM chat_accounts WHERE id=$4),$5,$6,$7,$8,$9,to_tsvector('simple',$16),3,clock_timestamp(),$10,$11,$12,$13,$14,$15,$17)")
        .bind(&id).bind(conv).bind(number).bind(user).bind(kind).bind(app.config.keys.encrypt(BODY, body)?).bind(reply).bind(link).bind(client)
        .bind(mentions).bind(meta)
        .bind(bot.as_ref().and_then(|(_,markup)|(!markup.is_null()).then_some(markup))).bind(bot.as_ref().map(|_|user))
        .bind(bot.as_ref().map(|_|json!([]))).bind(sticker).bind(app.config.keys.vector(body, &[])).bind(has_link(body)).execute(&mut *tx).await?;
    if let Some(poll) = poll {
        poll.insert(&app.config.keys, &mut tx, &id).await?;
    }
    files.attach(&mut tx, &id, conv, user, voice).await?;
    if !files.keys.is_empty() {
        refresh_search(&app.config.keys, &mut tx, &id, body).await?;
    }
    db::last_message(&mut tx, &id).await?;
    sqlx::query("UPDATE chat_members SET archived=false WHERE conversation_id=$1 AND user_id<>$2 AND left_at IS NULL
        AND archived AND (muted_until IS NULL OR muted_until<=now())").bind(conv).bind(user).execute(&mut *tx).await?;
    sqlx::query("UPDATE chat_members SET last_read_seq=$3 WHERE conversation_id=$1 AND user_id=$2")
        .bind(conv)
        .bind(user)
        .bind(number)
        .execute(&mut *tx)
        .await?;
    let mut result = message(&mut tx, &id).await?.ok_or(INTERNAL)?;
    polls::attach(&mut tx, user, std::slice::from_mut(&mut result)).await?;
    if bot.is_none() {
        crate::bots::enqueue(&app.config.keys, &mut tx, &result, &conversation, user).await?;
    }
    tx.commit().await?;
    notify(app, conv, "chat").await;
    crate::push::message(app, conv, &id, user);
    Ok(result)
}
pub async fn edit(app: &State, user: &str, id: &str, input: &Value, recall: bool) -> Result {
    edit_with_bot(app, user, id, input, recall, None).await
}
pub async fn edit_with_bot(
    app: &State,
    user: &str,
    id: &str,
    input: &Value,
    recall: bool,
    bot: Option<(&str, Option<Value>)>,
) -> Result {
    let body = if recall || (bot.is_some() && input.get("body").is_none()) {
        None
    } else {
        Some(text(
            &input["body"],
            if bot.is_some() { 4096 } else { 4000 },
            false,
        )?)
    };
    let link = if recall {
        None
    } else {
        input.get("erpLink").map(erp_link).transpose()?
    };
    let mut tx = app.db.begin().await?;
    let conv = reference(&mut tx, id).await?;
    if bot.as_ref().is_some_and(|(expected, _)| *expected != conv) {
        return Err(MISSING);
    }
    let (conversation, member) = db::conversation(&mut tx, &conv, user).await?;
    let row: Value = sqlx::query_scalar("SELECT to_jsonb(m) || jsonb_build_object('editable',clock_timestamp()-created_at<=interval '15 minutes')
        FROM chat_messages m WHERE id=$1 FOR UPDATE").bind(id).fetch_optional(&mut *tx).await?.ok_or(EXPIRED)?;
    if bot.is_some() && (row["sender_id"] != user || row["via_bot_id"] != user) {
        return Err(MISSING);
    }
    if (bot.is_none() && (row["sender_id"] != user || row["editable"] != true))
        || (!recall && !row["recalled_at"].is_null())
    {
        return Err(EXPIRED);
    }
    if recall && row["recalled_at"].is_null() {
        sqlx::query("UPDATE chat_messages SET body=$2,has_link=false,sticker_id=NULL,erp_link=NULL,reply_to_id=NULL,reply_markup=NULL,entities=NULL,
            forwarded_from=NULL,mentions='{}',meta=NULL,search=''::tsvector,search_v=3,recalled_at=clock_timestamp() WHERE id=$1")
            .bind(id).bind(app.config.keys.encrypt(BODY, "")?).execute(&mut *tx).await?;
        for statement in [
            "DELETE FROM chat_pins WHERE message_id=$1",
            "DELETE FROM chat_polls WHERE message_id=$1",
            "DELETE FROM chat_reactions WHERE message_id=$1",
            "UPDATE chat_attachments SET revoked_at=now() WHERE message_id=$1",
            "UPDATE chat_conversations SET pinned_message_id=NULL WHERE pinned_message_id=$1",
        ] {
            sqlx::query(statement).bind(id).execute(&mut *tx).await?;
        }
    }
    if let Some(body) = body {
        if row["kind"] != "text" {
            return Err(INVALID);
        }
        mentions(&mut tx, &conv, user, &conversation, &member, body, None).await?;
        let names = attachment_names(&app.config.keys, &mut tx, id).await?;
        sqlx::query("UPDATE chat_messages SET body=$2,search=to_tsvector('simple',$5),search_v=3,has_link=$6,edited_at=clock_timestamp(),
            erp_link=CASE WHEN $3 THEN $4::jsonb ELSE erp_link END WHERE id=$1")
            .bind(id).bind(app.config.keys.encrypt(BODY, body)?).bind(link.is_some()).bind(link.flatten())
            .bind(app.config.keys.vector(body, &names)).bind(has_link(body)).execute(&mut *tx).await?;
    }
    if !recall && let Some((_, markup)) = bot {
        sqlx::query(
            "UPDATE chat_messages SET edited_at=clock_timestamp(),
            reply_markup=CASE WHEN $2 THEN $3::jsonb ELSE reply_markup END WHERE id=$1",
        )
        .bind(id)
        .bind(markup.is_some())
        .bind(markup.filter(|v| !v.is_null()))
        .execute(&mut *tx)
        .await?;
    }
    db::last_message(&mut tx, id).await?;
    let result = message(&mut tx, id).await?.ok_or(INTERNAL)?;
    tx.commit().await?;
    if recall && files::delete_revoked(app, Some(id)).await.is_err() {
        tracing::warn!("could not delete revoked upload");
    }
    notify(app, &conv, "chat").await;
    Ok(result)
}
pub async fn mark_read(app: &State, user: &str, conv: &str, input: &Value) -> Result {
    let number = seq(&input["seq"])?;
    let mut tx = app.db.begin().await?;
    let (conversation, _) = db::conversation(&mut tx, conv, user).await?;
    if number > seq(&conversation["max_seq"])? {
        return Err(INVALID);
    }
    let read: String = sqlx::query_scalar(
        "UPDATE chat_members SET last_read_seq=GREATEST(last_read_seq,$3),marked_unread=false
        WHERE conversation_id=$1 AND user_id=$2 RETURNING last_read_seq::text",
    )
    .bind(conv)
    .bind(user)
    .bind(number)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    notify(app, conv, "chat-read").await;
    Ok(json!({"last_read_seq":read}))
}
pub async fn typing(app: &State, user: &str, conv: &str) -> Result {
    let mut tx = app.db.begin().await?;
    db::member(&mut tx, conv, user, true).await?;
    rate_limit::typing(app, format!("chat-typing:{}", json!([conv, user]))).await?;
    let users = db::members(&mut tx, conv)
        .await?
        .into_iter()
        .filter(|id| id != user)
        .collect();
    tx.commit().await?;
    realtime::signal(
        app,
        json!({"type":"chat-typing","conv":conv,"userId":user}),
        users,
    );
    Ok(json!({"ok":true}))
}

async fn sender_status(tx: &mut PgConnection, rows: &mut [Value]) -> Result<()> {
    let users: Vec<_> = rows
        .iter()
        .filter_map(|r| r["sender_id"].as_str().map(str::to_owned))
        .collect();
    let active: HashSet<String> = sqlx::query_scalar(
        "SELECT id FROM chat_accounts WHERE id=ANY($1::text[]) AND status<>'locked'",
    )
    .bind(users)
    .fetch_all(tx)
    .await?
    .into_iter()
    .collect();
    for row in rows {
        row["sender_retired"] = json!(
            matches!(row["kind"].as_str(), Some("text" | "sticker"))
                && !row["sender_id"]
                    .as_str()
                    .is_some_and(|id| active.contains(id))
        );
    }
    Ok(())
}
async fn without_hidden(tx: &mut PgConnection, user: &str, rows: &mut Vec<Value>) -> Result<()> {
    let ids: Vec<_> = rows.iter().filter_map(|r| r["id"].as_str()).collect();
    let hidden: HashSet<String> = sqlx::query_scalar("SELECT message_id FROM chat_hidden_messages WHERE account_id=$1 AND message_id=ANY($2::text[])")
        .bind(user).bind(&ids).fetch_all(tx).await?.into_iter().collect();
    rows.retain(|v| !v["id"].as_str().is_some_and(|id| hidden.contains(id)));
    Ok(())
}
pub async fn get_message(app: &State, user: &str, id: &str) -> Result {
    let mut tx = app.db.begin().await?;
    let conv = reference(&mut tx, id).await?;
    db::member(&mut tx, &conv, user, true).await?;
    let hidden: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM chat_hidden_messages WHERE account_id=$1 AND message_id=$2)",
    )
    .bind(user)
    .bind(id)
    .fetch_one(&mut *tx)
    .await?;
    if hidden {
        return Err(MISSING);
    }
    let mut row = if let Some(mut row) = message(&mut tx, id).await? {
        crate::reactions::attach(&mut tx, user, std::slice::from_mut(&mut row)).await?;
        polls::attach(&mut tx, user, std::slice::from_mut(&mut row)).await?;
        row
    } else {
        let archive: Value = sqlx::query_scalar(
            "SELECT to_jsonb(a) FROM chat_archives a WHERE conversation_id=$1
            AND message_ids @> jsonb_build_array($2::text) LIMIT 1",
        )
        .bind(&conv)
        .bind(id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(MISSING)?;
        let mut row = None;
        archive::read(app, &archive, |candidate: Value| {
            if candidate["id"] == id {
                row = Some(candidate);
            }
            Ok(())
        })
        .await?;
        let mut row = row.ok_or(MISSING)?;
        sender_status(&mut tx, std::slice::from_mut(&mut row)).await?;
        row
    };
    read_status(&mut tx, &conv, std::slice::from_mut(&mut row)).await?;
    tx.commit().await?;
    Ok(row)
}
pub async fn list_archive(app: &State, user: &str, conv: &str, query: &Value) -> Result {
    let before = cursor(query, "before")?;
    let mut tx = app.db.begin().await?;
    db::member(&mut tx, conv, user, true).await?;
    let archives: Vec<Value> = sqlx::query_scalar("SELECT to_jsonb(r) FROM (
        SELECT a.s3_key,a.sha256,a.message_count,CASE WHEN $2::bigint IS NULL OR a.seq_to<$2 THEN a.seq_to
            ELSE (SELECT max(seq) FROM unnest(a.message_seqs) AS seq WHERE seq<$2) END AS page_top
        FROM chat_archives a WHERE a.conversation_id=$1 AND ($2::bigint IS NULL OR a.seq_from<$2)
        ORDER BY page_top DESC LIMIT 2) r").bind(conv).bind(before).fetch_all(&mut *tx).await?;
    let mut rows = VecDeque::with_capacity(100);
    if let Some(first) = archives.first() {
        let next = archives.get(1).and_then(|row| row["page_top"].as_i64());
        archive::read(app, first, |candidate: Value| {
            let number = seq(&candidate["seq"])?;
            if before.is_none_or(|cursor| number < cursor) && next.is_none_or(|top| number > top) {
                if rows.len() == 100 {
                    rows.pop_front();
                }
                rows.push_back(candidate);
            }
            Ok(())
        })
        .await?;
    }
    let next = rows.front().map(|row| row["seq"].clone());
    let mut rows = Vec::from(rows);
    without_hidden(&mut tx, user, &mut rows).await?;
    sender_status(&mut tx, &mut rows).await?;
    read_status(&mut tx, conv, &mut rows).await?;
    tx.commit().await?;
    Ok(json!({"messages":rows,"next_before":next}))
}
const SEARCH_BAD_FILTER: ChatError = ChatError("SEARCH_BAD_FILTER", 400);
const SEARCH_EMPTY: ChatError = ChatError("SEARCH_EMPTY", 400);

struct SearchFilters<'a> {
    sender: Option<&'a str>,
    since: Option<&'a str>,
    until: Option<&'a str>,
    kind: Option<&'a str>,
}

impl<'a> SearchFilters<'a> {
    fn parse(query: &'a Value) -> Result<Self> {
        let date = |key| -> Result<Option<&'a str>> {
            let value = maybe_text(query.get(key), 10, false).map_err(|_| SEARCH_BAD_FILTER)?;
            if let Some(value) = value {
                let parsed = chrono::NaiveDate::parse_from_str(value, "%Y-%m-%d")
                    .map_err(|_| SEARCH_BAD_FILTER)?;
                if value.len() != 10 || value.starts_with("0000") || parsed.to_string() != value {
                    return Err(SEARCH_BAD_FILTER);
                }
            }
            Ok(value)
        };
        let since = date("since")?;
        let until = date("until")?;
        let kind = maybe_text(query.get("kind"), 5, false).map_err(|_| SEARCH_BAD_FILTER)?;
        if matches!((since, until), (Some(start), Some(end)) if start > end)
            || kind.is_some_and(|kind| !matches!(kind, "file" | "image" | "link"))
        {
            return Err(SEARCH_BAD_FILTER);
        }
        let sender = maybe_text(query.get("from"), 200, false).map_err(|_| SEARCH_BAD_FILTER)?;
        Ok(Self {
            sender,
            since,
            until,
            kind,
        })
    }

    fn active(&self) -> bool {
        self.sender.is_some() || self.since.is_some() || self.until.is_some() || self.kind.is_some()
    }
}

fn search_words(query: &str) -> Vec<&str> {
    crate::crypto_store::words(query)
        .filter(|word| word.chars().count() <= 50)
        .take(8)
        .collect()
}

fn search_cursor(value: &Value) -> Result<(String, String)> {
    let value = text(value, 1200, false).map_err(|_| SEARCH_BAD_FILTER)?;
    let bytes = URL_SAFE_NO_PAD
        .decode(value)
        .map_err(|_| SEARCH_BAD_FILTER)?;
    let (date, id): (String, String) =
        serde_json::from_slice(&bytes).map_err(|_| SEARCH_BAD_FILTER)?;
    let parsed = chrono::DateTime::parse_from_rfc3339(&date)
        .map_err(|_| SEARCH_BAD_FILTER)?
        .to_utc();
    if !(1..=9999).contains(&chrono::Datelike::year(&parsed))
        || id.is_empty()
        || id.chars().count() > 200
        || id.contains('\0')
    {
        return Err(SEARCH_BAD_FILTER);
    }
    Ok((parsed.to_rfc3339(), id))
}

struct BlindSearch<'a> {
    keys: &'a KeyRing,
    terms: Vec<String>,
    short: Vec<&'a str>,
}

async fn match_archive_rows(
    tx: &mut PgConnection,
    user: &str,
    blind: &BlindSearch<'_>,
    filters: &SearchFilters<'_>,
    batch: &mut Vec<Value>,
    matched: &mut BTreeMap<(chrono::DateTime<chrono::FixedOffset>, String), Value>,
    limit: usize,
) -> Result<()> {
    if batch.is_empty() {
        return Ok(());
    }
    let keys = blind.keys;
    let ids: Vec<_> = batch.iter().filter_map(|row| row["id"].as_str()).collect();
    let hidden: HashSet<String> = sqlx::query_scalar(
        "SELECT message_id FROM chat_hidden_messages WHERE account_id=$1 AND message_id=ANY($2::text[])",
    ).bind(user).bind(ids).fetch_all(tx).await?.into_iter().collect();
    for row in batch.drain(..) {
        let key = content_key(&row)?;
        let local_date = (key.0.to_utc() + chrono::TimeDelta::hours(7))
            .date_naive()
            .to_string();
        if hidden.contains(&key.1)
            || filters
                .sender
                .is_some_and(|sender| row["sender_id"] != sender)
            || filters
                .since
                .is_some_and(|since| local_date.as_str() < since)
            || filters
                .until
                .is_some_and(|until| local_date.as_str() > until)
        {
            continue;
        }
        let body = keys.readable(
            BODY,
            row["body"].as_str().unwrap_or_default(),
            row.get("id"),
        );
        let files = row["attachments"].as_array().into_iter().flatten();
        let kind_matches = match filters.kind {
            Some("link") => has_link(&body),
            Some(kind @ ("image" | "file")) => files.clone().any(|file| {
                file["mime_type"].as_str().is_some_and(|mime| {
                    mime.get(..6)
                        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("image/"))
                        == (kind == "image")
                })
            }),
            _ => true,
        };
        if !kind_matches {
            continue;
        }
        let names = files
            .filter_map(|file| {
                file["file_name"]
                    .as_str()
                    .map(|name| keys.readable(FILE_NAME, name, file.get("id")).into_owned())
            })
            .collect::<Vec<_>>();
        if matches_short(&blind.short, &body, &names)
            && keys.matches(
                &blind.terms,
                std::iter::once(body.as_ref()).chain(names.iter().map(String::as_str)),
            )
        {
            matched.insert(key, row);
            if matched.len() > limit {
                matched.pop_first();
            }
        }
    }
    Ok(())
}

pub async fn search(app: &State, user: &str, query: &Value) -> Result {
    let q = maybe_text(query.get("q"), 200, true)
        .map_err(|_| SEARCH_BAD_FILTER)?
        .unwrap_or_default();
    let conv =
        maybe_text(query.get("conversationId"), 200, false).map_err(|_| SEARCH_BAD_FILTER)?;
    let filters = SearchFilters::parse(query)?;
    let limit = cursor(query, "limit")
        .map_err(|_| SEARCH_BAD_FILTER)?
        .unwrap_or(30)
        .min(50);
    if limit == 0 {
        return Err(SEARCH_BAD_FILTER);
    }
    let before = query.get("before").map(search_cursor).transpose()?;
    let archives = match query.get("includeArchive") {
        None => false,
        Some(value) if value == "1" => before.is_none(),
        Some(value) if value == "0" => false,
        _ => return Err(SEARCH_BAD_FILTER),
    };
    let folded = crate::crypto_store::fold(q);
    let mut words = search_words(&folded);
    // Multi-term punctuation-only separators can leave only single-letter tokens.
    let blocked_short_query = words.len() > 1 && words.iter().all(|word| word.chars().count() == 1);
    let allow_short = filters.sender.is_some()
        || conv.is_some()
        || words.iter().any(|word| word.chars().count() >= 2);
    let legacy = q.to_lowercase();
    let mut legacy_words = search_words(&legacy);
    if !allow_short {
        words.retain(|word| word.chars().count() > 1);
        legacy_words.retain(|word| word.chars().count() > 1);
    }
    if words.is_empty() && !filters.active() && conv.is_none() && !blocked_short_query {
        return Err(SEARCH_EMPTY);
    }
    let mut tx = app.db.begin().await?;
    if let Some(conv) = conv {
        db::member(&mut tx, conv, user, true).await?;
    }
    if words.is_empty() && blocked_short_query {
        return Ok(json!({"messages":[],"nextBefore":null}));
    }
    if conv.is_none() && archives {
        sqlx::query("SELECT 1 FROM chat_members WHERE user_id=$1 AND left_at IS NULL ORDER BY conversation_id FOR SHARE")
            .bind(user).execute(&mut *tx).await?;
    }
    let blind = BlindSearch {
        keys: &app.config.keys,
        terms: app.config.keys.query_tokens(&words),
        short: words
            .iter()
            .copied()
            .filter(|word| word.chars().count() == 1)
            .collect(),
    };
    let sql = format!("SELECT to_jsonb(row) FROM (SELECT {},m.search_v FROM chat_messages m
        JOIN chat_members cm ON cm.conversation_id=m.conversation_id AND cm.user_id=$1 AND cm.left_at IS NULL
        WHERE ($3::text IS NULL OR m.conversation_id=$3) AND m.recalled_at IS NULL AND m.kind<>'sticker'
        AND {} AND NOT EXISTS(SELECT 1 FROM chat_hidden_messages h WHERE h.account_id=$1 AND h.message_id=m.id)
        AND (cardinality($2::text[])=0 OR (m.search_v = 3 AND ($12 = '' OR m.search @@ to_tsquery('simple',$12)))
            OR (m.search_v < 3 AND (m.search @@ chat_prefix_query($2)
                OR (m.search_v < 2 AND m.search @@ chat_prefix_query($10)))))
        AND ($4::text IS NULL OR m.sender_id=$4)
        AND ($5::text IS NULL OR m.created_at >= $5::text::date::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')
        AND ($6::text IS NULL OR m.created_at < ($6::text::date + 1)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')
        AND CASE $7::text
            WHEN 'link' THEN m.has_link OR m.search_v < 3
            WHEN 'file' THEN EXISTS (SELECT 1 FROM chat_attachments a WHERE a.message_id=m.id AND a.revoked_at IS NULL AND a.mime_type NOT ILIKE 'image/%')
            WHEN 'image' THEN EXISTS (SELECT 1 FROM chat_attachments a WHERE a.message_id=m.id AND a.revoked_at IS NULL AND a.mime_type ILIKE 'image/%')
            ELSE true END
        AND ($8::text IS NULL OR (m.created_at,m.id) < ($8::text::timestamptz,$9::text))
        ORDER BY m.created_at DESC,m.id DESC LIMIT $11) row",db::MESSAGE,db::ELIGIBLE);
    let mut candidates = sqlx::query_scalar::<_, Value>(&sql)
        .bind(user)
        .bind(&words)
        .bind(conv)
        .bind(filters.sender)
        .bind(filters.since)
        .bind(filters.until)
        .bind(filters.kind)
        .bind(before.as_ref().map(|(date, _)| date))
        .bind(before.as_ref().map(|(_, id)| id))
        .bind(legacy_words)
        .bind((filters.kind != Some("link") && blind.short.is_empty()).then_some(limit + 1))
        .bind(blind.terms.join(" & "))
        .fetch(&mut *tx);
    let mut rows = Vec::new();
    while let Some(mut row) = futures_util::TryStreamExt::try_next(&mut candidates).await? {
        let version = row
            .as_object_mut()
            .ok_or(INTERNAL)?
            .remove("search_v")
            .and_then(|value| value.as_i64())
            .unwrap_or_default();
        if filters.kind == Some("link")
            && version < 3
            && !has_link(
                &blind
                    .keys
                    .readable(BODY, str_field(&row, "body")?, row.get("id")),
            )
        {
            continue;
        }
        if version == 3 && !blind.short.is_empty() {
            let body = blind
                .keys
                .readable(BODY, str_field(&row, "body")?, row.get("id"));
            let names = row["attachments"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|file| {
                    file["file_name"].as_str().map(|name| {
                        blind
                            .keys
                            .readable(FILE_NAME, name, file.get("id"))
                            .into_owned()
                    })
                })
                .collect::<Vec<_>>();
            if !matches_short(&blind.short, &body, &names) {
                continue;
            }
        }
        rows.push(row);
        if rows.len() > limit as usize {
            break;
        }
    }
    drop(candidates);
    let limit = limit as usize;
    let live_count = rows.len();
    if archives {
        let parts: Vec<Value> = sqlx::query_scalar(&format!("SELECT to_jsonb(a) FROM chat_archives a JOIN chat_members cm
            ON cm.conversation_id=a.conversation_id AND cm.user_id=$1 AND cm.left_at IS NULL
            WHERE ($2::text IS NULL OR a.conversation_id=$2) AND {} ORDER BY a.month DESC,a.part DESC,a.id DESC LIMIT 24",db::ELIGIBLE))
            .bind(user).bind(conv).fetch_all(&mut *tx).await?;
        let mut matched = BTreeMap::new();
        for part in parts {
            let mut batch = Vec::with_capacity(128);
            let mut reader = archive::open(app, &part).await?;
            while let Some(candidate) = reader.next_message().await? {
                if candidate["recalled_at"].is_null() && candidate["kind"] != "sticker" {
                    batch.push(candidate);
                }
                if batch.len() == 128 {
                    match_archive_rows(
                        &mut tx,
                        user,
                        &blind,
                        &filters,
                        &mut batch,
                        &mut matched,
                        limit,
                    )
                    .await?;
                }
            }
            match_archive_rows(
                &mut tx,
                user,
                &blind,
                &filters,
                &mut batch,
                &mut matched,
                limit,
            )
            .await?;
        }
        let mut archived_rows: Vec<_> = matched.into_values().collect();
        sender_status(&mut tx, &mut archived_rows).await?;
        let mut seen: HashSet<_> = rows.iter().map(|row| row["id"].clone()).collect();
        rows.extend(
            archived_rows
                .into_iter()
                .filter(|row| seen.insert(row["id"].clone())),
        );
        rows.sort_by(|a, b| {
            let time = |row: &Value| {
                row["created_at"]
                    .as_str()
                    .and_then(|time| chrono::DateTime::parse_from_rfc3339(time).ok())
            };
            time(b)
                .cmp(&time(a))
                .then_with(|| b["id"].as_str().cmp(&a["id"].as_str()))
        });
    }
    rows.truncate(limit);
    let shown_live = rows.iter().filter(|row| row["archived"] != true).count();
    let next = if live_count > shown_live {
        rows.last()
            .map(|row| URL_SAFE_NO_PAD.encode(json!([row["created_at"], row["id"]]).to_string()))
    } else {
        None
    };
    tx.commit().await?;
    Ok(json!({"messages":rows,"nextBefore":next}))
}
pub async fn users(app: &State, query: &Value) -> Result {
    let q = maybe_text(query.get("q"), 200, true)?
        .unwrap_or_default()
        .trim();
    let offset = cursor(query, "offset")?.unwrap_or(0).min(i32::MAX as i64);
    let mut rows: Vec<Value> = sqlx::query_scalar("SELECT to_jsonb(row) FROM (SELECT u.id,u.display_name AS name,u.department_name AS department,
        u.avatar_key AS avatar,u.profile_source,u.job_title,(u.status='locked') AS retired,CASE WHEN u.privacy->'show_phone'='true'::jsonb AND u.phone_verified_at IS NOT NULL THEN u.phone END AS phone
        FROM chat_accounts u WHERE NOT u.is_bot AND u.status='active' AND (strpos(lower(u.display_name),lower($1))>0 OR strpos(lower(COALESCE(u.department_name,'')),lower($1))>0)
        ORDER BY retired,u.display_name,u.id LIMIT $2 OFFSET $3) row")
        .bind(q).bind(limit(query)?).bind(offset).fetch_all(&app.db).await?;
    for row in &mut rows {
        row["avatar"] = json!(files::directory_avatar(app, row["avatar"].as_str()).await);
    }
    Ok(json!({"users":rows}))
}
pub async fn settings(app: &State) -> Result {
    let mut settings: Value = sqlx::query_scalar(&format!(
        "SELECT to_jsonb(s) FROM (SELECT {SETTINGS} FROM chat_settings WHERE id='default') s"
    ))
    .fetch_one(&app.db)
    .await?;
    settings["gif_search_available"] =
        json!(settings["gif_search_enabled"] == true && app.config.tenor);
    Ok(settings)
}
pub async fn update_settings(app: &State, input: &Value) -> Result {
    input_object(input)?;
    let field = |camel, snake| {
        input
            .get(camel)
            .filter(|v| !v.is_null())
            .or_else(|| input.get(snake))
    };
    let days = field("archiveAfterDays", "archive_after_days")
        .map(|v| {
            v.as_i64()
                .and_then(|n| i32::try_from(n).ok())
                .filter(|n| *n >= 1)
                .ok_or(INVALID)
        })
        .transpose()?;
    Ok(sqlx::query_scalar(&format!("WITH s AS (UPDATE chat_settings SET archive_after_days=COALESCE($1,archive_after_days),
        push_preview=COALESCE($2,push_preview),gif_search_enabled=COALESCE($3,gif_search_enabled),link_preview_enabled=COALESCE($4,link_preview_enabled)
        WHERE id='default' RETURNING {SETTINGS}) SELECT to_jsonb(s) FROM s"))
        .bind(days).bind(maybe_bool(field("pushPreview","push_preview"))?).bind(maybe_bool(field("gifSearchEnabled","gif_search_enabled"))?)
        .bind(maybe_bool(input.get("linkPreviewEnabled"))?).fetch_one(&app.db).await?)
}

async fn write_pin(
    tx: &mut PgConnection,
    user: &str,
    conv: &str,
    id: &str,
    add: bool,
) -> Result<()> {
    if !add {
        sqlx::query("DELETE FROM chat_pins WHERE conversation_id=$1 AND message_id=$2")
            .bind(conv)
            .bind(id)
            .execute(tx)
            .await?;
        return Ok(());
    }
    if !message_exists(tx, conv, id).await?
        || sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS(SELECT 1 FROM chat_messages WHERE id=$1 AND recalled_at IS NOT NULL)",
        )
        .bind(id)
        .fetch_one(&mut *tx)
        .await?
    {
        return Err(MISSING);
    }
    let count = sqlx::query("INSERT INTO chat_pins(conversation_id,message_id,pinned_by)
        SELECT $1,$2,$3 WHERE (SELECT count(*) FROM chat_pins WHERE conversation_id=$1)<10 ON CONFLICT DO NOTHING")
        .bind(conv).bind(id).bind(user).execute(&mut *tx).await?.rows_affected();
    if count == 0
        && !sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS(SELECT 1 FROM chat_pins WHERE conversation_id=$1 AND message_id=$2)",
        )
        .bind(conv)
        .bind(id)
        .fetch_one(tx)
        .await?
    {
        return Err(INVALID);
    }
    Ok(())
}

pub async fn pin(app: &State, user: &str, conv: &str, id: &str, add: bool) -> Result {
    let mut tx = app.db.begin().await?;
    let (conversation, member) = db::conversation(&mut tx, conv, user).await?;
    if !matches!(
        conversation["kind"].as_str(),
        Some("group" | "channel" | "saved")
    ) || member["role"] != "admin"
    {
        return Err(MEMBER);
    }
    write_pin(&mut tx, user, conv, id, add).await?;
    tx.commit().await?;
    notify(app, conv, "chat").await;
    Ok(json!({"ok":true}))
}

pub async fn hide(app: &State, user: &str, conv: &str, input: &Value) -> Result {
    let ids = ids(input, 100)?;
    if ids.is_empty() {
        return Err(INVALID);
    }
    let mut tx = app.db.begin().await?;
    db::member(&mut tx, conv, user, true).await?;
    for id in &ids {
        if !message_exists(&mut tx, conv, id).await? {
            return Err(MISSING);
        }
    }
    sqlx::query(
        "INSERT INTO chat_hidden_messages(account_id,message_id)
        SELECT $1,id FROM unnest($2::text[]) id ON CONFLICT DO NOTHING",
    )
    .bind(user)
    .bind(ids)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    notify_users(app, conv, "chat", vec![user.to_owned()]);
    Ok(json!({"ok":true}))
}

pub async fn unread_mentions(app: &State, user: &str) -> Result {
    let rows: Vec<Value> = sqlx::query_scalar(&format!(
        "SELECT to_jsonb(row) FROM (SELECT {} FROM chat_messages m JOIN chat_members cm
        ON cm.conversation_id=m.conversation_id AND cm.user_id=$1 AND cm.left_at IS NULL
        WHERE {} AND m.seq>cm.last_read_seq AND m.recalled_at IS NULL AND m.mentions @> ARRAY[$1::text]
        AND NOT EXISTS(SELECT 1 FROM chat_hidden_messages h WHERE h.account_id=$1 AND h.message_id=m.id)
        ORDER BY m.created_at DESC,m.id DESC LIMIT 100) row", db::MESSAGE,db::ELIGIBLE))
        .bind(user).fetch_all(&app.db).await?;
    Ok(json!({"messages":rows}))
}

pub async fn forward(app: &State, user: &str, source: &str, input: &Value) -> Result {
    let target = text(&input["targetId"], 200, false)?;
    let ids = ids(&input["messageIds"], 100)?;
    if ids.is_empty() {
        return Err(INVALID);
    }
    let mut tx = app.db.begin().await?;
    lock_user(&mut tx, user).await?;
    db::member(&mut tx, source, user, false).await?;
    db::member(&mut tx, target, user, false).await?;
    sqlx::query(
        "SELECT id FROM chat_conversations WHERE id=ANY($1::text[]) ORDER BY id FOR UPDATE",
    )
    .bind([source, target].as_slice())
    .execute(&mut *tx)
    .await?;
    db::member(&mut tx, source, user, true).await?;
    let (conversation, member) = db::conversation(&mut tx, target, user).await?;
    can_post(&mut tx, target, user, &conversation, &member).await?;
    let mut rows: Vec<Value> = sqlx::query_scalar(&format!(
        "SELECT to_jsonb(row) FROM (SELECT {} FROM chat_messages m
        WHERE m.conversation_id=$1 AND m.id=ANY($2::text[]) FOR SHARE OF m) row",
        db::MESSAGE
    ))
    .bind(source)
    .bind(&ids)
    .fetch_all(&mut *tx)
    .await?;
    let missing: HashSet<_> = ids
        .iter()
        .filter(|id| !rows.iter().any(|row| row["id"] == id.as_str()))
        .map(String::as_str)
        .collect();
    if !missing.is_empty() {
        let archives: Vec<Value> = sqlx::query_scalar("SELECT to_jsonb(a) FROM chat_archives a WHERE conversation_id=$1 AND message_ids ?| $2::text[]")
            .bind(source).bind(missing.iter().copied().collect::<Vec<_>>()).fetch_all(&mut *tx).await?;
        for item in archives {
            archive::read(app, &item, |row: Value| {
                if row["id"].as_str().is_some_and(|id| missing.contains(id)) {
                    rows.push(row);
                }
                Ok(())
            })
            .await?;
        }
    }
    let count = rows.len();
    if count != ids.len()
        || rows.iter().any(|row| {
            !row["recalled_at"].is_null() || matches!(row["kind"].as_str(), Some("system" | "call"))
        })
    {
        return Err(INVALID);
    }
    if rows.iter().any(|row| row["kind"] == "poll")
        && !matches!(
            conversation["kind"].as_str(),
            Some("group" | "department" | "channel" | "saved")
        )
    {
        return Err(INVALID);
    }
    without_hidden(&mut tx, user, &mut rows).await?;
    if rows.len() != count {
        return Err(MISSING);
    }
    let mut ordered = rows
        .into_iter()
        .map(|row| Ok((seq(&row["seq"])?, row)))
        .collect::<Result<Vec<_>>>()?;
    ordered.sort_by_key(|(seq, _)| *seq);
    let mut last_id = String::new();
    let mut last_seq = 0;
    for (_, row) in ordered {
        let id = id();
        let number: i64 = sqlx::query_scalar(
            "UPDATE chat_conversations SET max_seq=max_seq+1 WHERE id=$1 RETURNING max_seq",
        )
        .bind(target)
        .fetch_one(&mut *tx)
        .await?;
        let origin = if row["forwarded_from"].is_null() {
            json!({"sender_id":row["sender_id"],"sender_name":row["sender_name"],"date":row["created_at"]})
        } else {
            row["forwarded_from"].clone()
        };
        let body = app.config.keys.decrypt(BODY, str_field(&row, "body")?)?;
        sqlx::query("INSERT INTO chat_messages(id,conversation_id,seq,sender_id,sender_name,kind,body,sticker_id,meta,forwarded_from,search,search_v,has_link)
            VALUES($1,$2,$3,$4,(SELECT display_name FROM chat_accounts WHERE id=$4),$5,$6,$7,$8,$9,''::tsvector,3,$10)")
            .bind(&id).bind(target).bind(number).bind(user).bind(str_field(&row,"kind")?).bind(app.config.keys.encrypt(BODY, &body)?)
            .bind(row["sticker_id"].as_str()).bind(row.get("meta").filter(|v|!v.is_null())).bind(origin).bind(has_link(&body))
            .execute(&mut *tx).await?;
        let original = str_field(&row, "id")?;
        if row["kind"] == "poll" {
            let (question, options, anonymous, multiple): (String, Value, bool, bool) =
                sqlx::query_as("SELECT question,options,anonymous,multiple FROM chat_polls WHERE message_id=$1")
                    .bind(original).fetch_one(&mut *tx).await?;
            let keys = &app.config.keys;
            let question = keys.decrypt(crate::crypto_store::QUESTION, &question)?;
            sqlx::query("INSERT INTO chat_polls(message_id,question,options,anonymous,multiple) VALUES($1,$2,$3,$4,$5)")
                .bind(&id).bind(keys.encrypt(crate::crypto_store::QUESTION, &question)?)
                .bind(keys.encode_options(&options, crate::crypto_store::OptionWrite::Reencrypt)?).bind(anonymous).bind(multiple)
                .execute(&mut *tx).await?;
        }
        let source_files: Vec<(String, String)> = sqlx::query_as(
            "SELECT id,file_name FROM chat_attachments WHERE conversation_id=$1 AND message_id=$2 AND revoked_at IS NULL",
        ).bind(source).bind(original).fetch_all(&mut *tx).await?;
        for (attachment, name) in source_files {
            let name = app.config.keys.decrypt(FILE_NAME, &name)?;
            sqlx::query("INSERT INTO chat_attachments(id,conversation_id,message_id,uploaded_by,s3_key,file_name,file_size,mime_type,width,height,voice_duration)
                SELECT gen_random_uuid()::text,$1,$2,$3,s3_key,$5,file_size,mime_type,width,height,voice_duration
                FROM chat_attachments WHERE id=$4 AND revoked_at IS NULL")
                .bind(target).bind(&id).bind(user).bind(attachment)
                .bind(app.config.keys.encrypt(FILE_NAME, &name)?).execute(&mut *tx).await?;
        }
        refresh_search(&app.config.keys, &mut tx, &id, &body).await?;
        let message = message(&mut tx, &id).await?.ok_or(INTERNAL)?;
        crate::bots::enqueue(&app.config.keys, &mut tx, &message, &conversation, user).await?;
        last_id = id;
        last_seq = number;
    }
    db::last_message(&mut tx, &last_id).await?;
    sqlx::query("UPDATE chat_members SET archived=false WHERE conversation_id=$1 AND user_id<>$2 AND left_at IS NULL
        AND archived AND (muted_until IS NULL OR muted_until<=now())").bind(target).bind(user).execute(&mut *tx).await?;
    sqlx::query("UPDATE chat_members SET last_read_seq=$3 WHERE conversation_id=$1 AND user_id=$2")
        .bind(target)
        .bind(user)
        .bind(last_seq)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    notify(app, target, "chat").await;
    crate::push::message(app, target, &last_id, user);
    Ok(json!({"count":count}))
}
