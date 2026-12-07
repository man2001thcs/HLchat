use crate::{State, bot_webhook, bots, core::*, db, files, oauth, realtime, service};
use axum::{
    Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    time::{Duration, Instant},
};

pub const GROUP_RATE: ChatError = ChatError("CHAT_BOT_GROUP_RATE", 429);
const WEBHOOK_ACTIVE: ChatError = ChatError("CHAT_WEBHOOK_ACTIVE", 409);

pub fn response(result: Result) -> Response {
    match result {
        Ok(value) => Json(json!({"ok":true,"result":value})).into_response(),
        Err(error) => {
            let description = match error.1 {
                400 => "Bad Request: invalid parameters",
                401 => "Unauthorized",
                403 => "Forbidden",
                404 => "Not Found",
                409 => "Conflict: webhook is active",
                429 => "Too Many Requests",
                _ => "Internal Server Error",
            };
            let mut body = json!({"ok":false,"error_code":error.1,"description":description});
            if error.1 == 429 {
                body["parameters"] =
                    json!({"retry_after":if error.0=="CHAT_BOT_GROUP_RATE" {60} else {1}});
            }
            (
                StatusCode::from_u16(error.1).expect("HTTP error status"),
                Json(body),
            )
                .into_response()
        }
    }
}
fn field<'a>(data: &'a Value, k: &str) -> Result<&'a str> {
    text(&data[k], 200, false)
}
fn string_default<'a>(data: &'a Value, key: &str, default: &'a Value) -> &'a Value {
    data.get(key).filter(|v| !v.is_null()).unwrap_or(default)
}
fn person(bot: &Value) -> Value {
    json!({"id":bot["account_id"],"display_name":bot["display_name"],"username":bot["username"],
        "first_name":bot["display_name"],"is_bot":true})
}
async fn info(app: &State, user: &str, conv: &str) -> Result {
    let mut tx = app.db.begin().await?;
    db::member(&mut tx, conv, user, false).await?;
    let (kind, title): (String, Option<String>) =
        sqlx::query_as("SELECT kind,title FROM chat_conversations WHERE id=$1")
            .bind(conv)
            .fetch_one(&mut *tx)
            .await?;
    tx.commit().await?;
    Ok(bots::chat(
        &json!(conv),
        &json!(kind),
        Some(&json!(title)),
        false,
    ))
}
async fn destination(app: &State, bot: &Value, target: &str) -> Result<String> {
    let user = field(bot, "account_id")?;
    let kind: Option<String> =
        sqlx::query_scalar("SELECT kind FROM chat_conversations WHERE id=$1")
            .bind(target)
            .fetch_optional(&app.db)
            .await?;
    let initiate = bot["can_initiate"] == true;
    if let Some(kind) = kind {
        db::member(&mut *app.db.acquire().await?, target, user, false).await?;
        if !initiate && kind=="direct" && !sqlx::query_scalar::<_,bool>("SELECT EXISTS(SELECT 1 FROM chat_members m
            JOIN chat_bot_peers p ON p.user_id=m.user_id WHERE m.conversation_id=$1 AND m.left_at IS NULL AND p.bot_id=$2)")
            .bind(target).bind(user).fetch_one(&app.db).await? {return Err(MEMBER);}
        return Ok(target.into());
    }
    if target == user {
        return Err(MEMBER);
    }
    let existing: Option<String> =
        sqlx::query_scalar("SELECT id FROM chat_conversations WHERE direct_key=$1")
            .bind(service::direct_key(user, target))
            .fetch_optional(&app.db)
            .await?;
    if let Some(conv) = existing {
        if !initiate
            && !sqlx::query_scalar::<_, bool>(
                "SELECT EXISTS(SELECT 1 FROM chat_bot_peers WHERE bot_id=$1 AND user_id=$2)",
            )
            .bind(user)
            .bind(target)
            .fetch_one(&app.db)
            .await?
        {
            return Err(MEMBER);
        }
        return Ok(conv);
    }
    if !initiate {
        return Err(MEMBER);
    }
    let conv = service::create(app, user, &json!({"kind":"direct","userId":target})).await?;
    Ok(field(&conv, "id")?.into())
}
fn markup(value: &Value) -> Result {
    if value.is_null() || value == "" {
        return Ok(Value::Null);
    }
    let parsed = bots::object(value)?;
    let rows = parsed["inline_keyboard"]
        .as_array()
        .filter(|rows| rows.len() <= 20)
        .ok_or(INVALID)?;
    let mut result = Vec::new();
    for row in rows {
        let buttons = row
            .as_array()
            .filter(|b| (1..=8).contains(&b.len()))
            .ok_or(INVALID)?;
        let mut output = Vec::new();
        for button in buttons {
            let button = bots::object(button)?;
            let label = text(&button["text"], 128, false)?;
            let result = if let Some(data) = button.get("callback_data") {
                if button.get("url").is_some() {
                    return Err(INVALID);
                }
                let data = text(data, 64, false)?;
                if data.len() > 64 {
                    return Err(INVALID);
                }
                json!({"text":label,"callback_data":data})
            } else {
                let url =
                    reqwest::Url::parse(text(&button["url"], 2048, false)?).map_err(|_| INVALID)?;
                if !matches!(url.scheme(), "http" | "https")
                    || !url.username().is_empty()
                    || url.password().is_some()
                {
                    return Err(INVALID);
                }
                json!({"text":label,"url":url.as_str()})
            };
            output.push(result);
        }
        result.push(output);
    }
    Ok(json!({"inline_keyboard":result}))
}
fn bot_text<'a>(value: &'a Value, mode: &Value, empty: bool) -> Result<&'a str> {
    if !mode.is_null() && !matches!(mode.as_str(), Some("Markdown" | "HTML")) {
        return Err(INVALID);
    }
    text(value, 4096, empty)
}
async fn telegram(app: &State, bot: &Value, row: &Value) -> Result {
    let user = field(bot, "account_id")?;
    let mut result = json!({"message_id":row["id"],"chat":info(app,user,field(row,"conversation_id")?).await?,
        "from":person(bot),"text":row["body"],"date":bots::date(row),"entities":[],"reply_markup":row["reply_markup"],"attachments":row["attachments"]});
    if !row["sticker"].is_null() {
        result["sticker"] = row["sticker"].clone();
    }
    Ok(result)
}
async fn send(
    app: &State,
    bot: &Value,
    method: &str,
    data: &Value,
    file: Option<files::Upload>,
) -> Result {
    let user = field(bot, "account_id")?;
    let media = matches!(method, "sendPhoto" | "sendDocument");
    let default = json!("");
    let sticker = method == "sendSticker";
    let body = if sticker {
        ""
    } else {
        bot_text(
            if media {
                string_default(data, "caption", &default)
            } else {
                &data["text"]
            },
            &data["parse_mode"],
            media,
        )?
    };
    if sticker {
        field(data, "sticker_id")?;
    }
    let keyboard = markup(&data["reply_markup"])?;
    let target: String = if method == "erpSendToUser" {
        sqlx::query_scalar(
            "SELECT id FROM chat_accounts WHERE erp_user_id=$1 AND NOT is_bot AND status='active'",
        )
        .bind(field(data, "erp_user_id")?)
        .fetch_optional(&app.db)
        .await?
        .ok_or(MISSING)?
    } else {
        field(data, "chat_id")?.into()
    };
    if media && file.is_none()
        || (method == "sendPhoto" && file.as_ref().is_some_and(|f| !f.mime.starts_with("image/")))
    {
        return Err(INVALID);
    }
    let conv = destination(app, bot, &target).await?;
    let attachments = if let Some(file) = file {
        vec![files::store_upload(app, user, &conv, file, false).await?]
    } else {
        vec![]
    };
    let input = json!({"body":body,"attachments":attachments,"replyToId":data["reply_to_message_id"],"clientId":data["client_id"],
        "stickerId":if sticker {data["sticker_id"].clone()} else {Value::Null}});
    let row = service::send_with_bot(
        app,
        user,
        &conv,
        &input,
        Some((field(bot, "token_hash")?, keyboard)),
    )
    .await?;
    let mut result = telegram(app, bot, &row).await?;
    if media {
        let first = row["attachments"].get(0).ok_or(INTERNAL)?;
        let attachment = json!({"file_id":first["id"],"file_unique_id":first["id"],"file_size":first["file_size"],
            "file_name":first["file_name"],"mime_type":first["mime_type"]});
        let result = result.as_object_mut().ok_or(INTERNAL)?;
        let caption = result.remove("text").unwrap_or_default();
        let entities = result.remove("entities").unwrap_or_default();
        result.insert("caption".into(), caption);
        result.insert("caption_entities".into(), entities);
        if method == "sendPhoto" {
            result.insert("photo".into(), json!([attachment]));
        } else {
            result.insert("document".into(), attachment);
        }
    }
    Ok(result)
}
async fn updates(app: &State, bot: &Value, data: &Value) -> Result {
    let sequence = |key, default| {
        if data[key].is_null() {
            Ok(default)
        } else {
            seq(&data[key])
        }
    };
    let offset = sequence("offset", 0)?;
    let limit = sequence("limit", 100)?.clamp(1, 100);
    let deadline = Instant::now() + Duration::from_secs(sequence("timeout", 0)?.min(50) as u64);
    let user = field(bot, "account_id")?;
    loop {
        let mut tx = app.db.begin().await?;
        let webhook: Option<String> = sqlx::query_scalar(
            "SELECT b.webhook_url FROM chat_bots b JOIN chat_accounts a ON a.id=b.account_id
            WHERE b.account_id=$1 AND b.token_hash=$2 AND a.status='active' FOR UPDATE OF b",
        )
        .bind(user)
        .bind(field(bot, "token_hash")?)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(AUTH)?;
        if webhook.is_some() {
            return Err(WEBHOOK_ACTIVE);
        }
        sqlx::query("UPDATE chat_bot_updates SET delivered_at=now() WHERE bot_id=$1 AND update_id<$2 AND delivered_at IS NULL")
            .bind(user).bind(offset).execute(&mut *tx).await?;
        let rows: Vec<Value>=sqlx::query_scalar("SELECT payload || jsonb_build_object('update_id',update_id)
            FROM chat_bot_updates WHERE bot_id=$1 AND update_id >= $2 AND delivered_at IS NULL AND created_at>now()-interval '24 hours'
            ORDER BY update_id LIMIT $3").bind(user).bind(offset).bind(limit).fetch_all(&mut *tx).await?;
        tx.commit().await?;
        let remaining = deadline.saturating_duration_since(Instant::now());
        if !rows.is_empty() || remaining.is_zero() {
            return Ok(json!(rows));
        }
        tokio::time::sleep(remaining.min(Duration::from_millis(500))).await;
    }
}
async fn webhook(app: &State, bot: &Value, data: &Value, set: bool) -> Result {
    let (url, secret) = if set {
        let url = text(&data["url"], 2048, false)?;
        let secret = if data["secret_token"].is_null() {
            None
        } else {
            Some(text(&data["secret_token"], 256, false)?)
        };
        if secret.is_some_and(|s| {
            !s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
        }) {
            return Err(INVALID);
        }
        bot_webhook::validate(url).await?;
        (Some(url), secret)
    } else {
        (None, None)
    };
    sqlx::query("UPDATE chat_bots SET webhook_url=$2,webhook_secret_hash=$3,webhook_secret_encrypted=$4,last_error=NULL
        WHERE account_id=$1 AND token_hash=$5").bind(field(bot,"account_id")?).bind(url).bind(secret.map(bots::hash))
        .bind(secret.map(|value|bot_webhook::encrypt(&app.config.secret,value)).transpose()?).bind(field(bot,"token_hash")?)
        .execute(&app.db).await?;
    Ok(json!(true))
}
async fn set_commands(app: &State, bot: &Value, data: &Value) -> Result {
    let list = if let Some(s) = data.as_str() {
        serde_json::from_str(s).map_err(|_| INVALID)?
    } else {
        data.clone()
    };
    let list = list
        .as_array()
        .filter(|list| list.len() <= 100)
        .ok_or(INVALID)?;
    let mut names = HashSet::new();
    let mut result = Vec::new();
    for item in list {
        let item = bots::object(item)?;
        let command = text(&item["command"], 32, false)?.to_owned();
        if !command
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
            || !names.insert(command.clone())
        {
            return Err(INVALID);
        }
        result.push(json!({"command":command,"description":text(&item["description"],256,false)?}));
    }
    sqlx::query("UPDATE chat_bots SET commands=$2 WHERE account_id=$1 AND token_hash=$3")
        .bind(field(bot, "account_id")?)
        .bind(json!(result))
        .bind(field(bot, "token_hash")?)
        .execute(&app.db)
        .await?;
    Ok(json!(true))
}
async fn answer(app: &State, user: &str, data: &Value) -> Result {
    let id = field(data, "callback_query_id")?;
    let default = json!("");
    let message = text(string_default(data, "text", &default), 200, true)?;
    let mut tx = app.db.begin().await?;
    let (update,callback):(i64,Value)=sqlx::query_as("SELECT update_id,payload->'callback_query' FROM chat_bot_updates
        WHERE bot_id=$1 AND payload ? 'callback_query' AND payload->'callback_query'->>'id'=$2 AND answered_at IS NULL
        AND created_at>now()-interval '2 minutes' FOR UPDATE").bind(user).bind(id).fetch_optional(&mut *tx).await?.ok_or(MISSING)?;
    let conv = field(&callback["message"]["chat"], "id")?;
    let from = field(&callback["from"], "id")?;
    db::member(&mut tx, conv, user, false).await?;
    db::member(&mut tx, conv, from, false).await?;
    sqlx::query("UPDATE chat_bot_updates SET answered_at=now(),answer_text=$2,answer_alert=$3 WHERE update_id=$1")
        .bind(update).bind(message).bind(data["show_alert"]==true || data["show_alert"]=="true").execute(&mut *tx).await?;
    tx.commit().await?;
    realtime::signal(
        app,
        json!({"type":"bot-answer","conv":conv,"id":id}),
        vec![from.into()],
    );
    Ok(json!(true))
}
pub async fn read_answer(app: &State, user: &str, id: &str) -> Result {
    let mut tx = app.db.begin().await?;
    let (text,alert,conv):(String,bool,String)=sqlx::query_as("SELECT answer_text,answer_alert,payload->'callback_query'->'message'->'chat'->>'id'
        FROM chat_bot_updates WHERE payload->'callback_query'->>'id'=$1 AND payload->'callback_query'->'from'->>'id'=$2
        AND answered_at>now()-interval '2 minutes'").bind(id).bind(user).fetch_optional(&mut *tx).await?.ok_or(MISSING)?;
    db::member(&mut tx, &conv, user, false).await?;
    tx.commit().await?;
    Ok(json!({"text":text,"alert":alert}))
}
async fn sync_user(app: &State, data: &Value) -> Result {
    let erp = field(data, "erp_user_id")?;
    let inactive = match data["status"].as_str() {
        Some("inactive") => true,
        Some("active") => false,
        _ => return Err(INVALID),
    };
    let optional = |key: &str, limit| {
        if data[key].is_null() {
            Ok(None)
        } else {
            text(&data[key], limit, false).map(Some)
        }
    };
    let name = optional("name", 120)?;
    let key = optional("department_key", 200)?;
    let dept = optional("department_name", 200)?;
    let mut tx = app.db.begin().await?;
    let avatar = oauth::prepare_erp_profile(app, &mut tx, erp, data).await?;
    if !inactive {
        oauth::insert_erp_account(
            &mut tx,
            erp,
            name.unwrap_or("ERP user"),
            key,
            dept,
            "member",
            "active",
        )
        .await?;
    }
    let row: Option<Value>=sqlx::query_scalar("UPDATE chat_accounts SET display_name=COALESCE($2,display_name),
        department_key=CASE WHEN $3 THEN $4 ELSE department_key END,department_name=CASE WHEN $5 THEN $6 ELSE department_name END,
        status=CASE WHEN $7 THEN 'locked' WHEN lock_source='erp' THEN 'active' ELSE status END,
        lock_source=CASE WHEN status='locked' AND lock_source IS DISTINCT FROM 'erp' THEN lock_source WHEN $7 THEN 'erp' ELSE NULL END
        WHERE erp_user_id=$1 AND NOT is_bot RETURNING to_jsonb(chat_accounts)")
        .bind(erp).bind(name).bind(data.get("department_key").is_some()).bind(key).bind(data.get("department_name").is_some()).bind(dept).bind(inactive)
        .fetch_optional(&mut *tx).await?;
    if let Some(row) = row {
        let user = field(&row, "id")?;
        if inactive {
            sqlx::query("UPDATE chat_sessions SET revoked_at=now() WHERE account_id=$1 AND revoked_at IS NULL")
                .bind(user).execute(&mut *tx).await?;
            sqlx::query("DELETE FROM chat_push_subscriptions p USING chat_sessions s WHERE p.session_id=s.id AND s.account_id=$1")
                .bind(user).execute(&mut *tx).await?;
        }
        let key = if row["status"] == "active" {
            row["department_key"].as_str()
        } else {
            None
        };
        let changed = oauth::sync_department(
            &app.config.keys,
            &mut tx,
            user,
            key,
            row["department_name"].as_str(),
        )
        .await?;
        files::commit_erp_profile(app, tx, &row, data, avatar).await?;
        if inactive {
            realtime::revoke(app, user, None, None);
        }
        for conv in changed {
            if !inactive {
                realtime::signal(app, json!({"type":"chat","conv":conv}), vec![user.into()]);
            }
            service::notify(app, &conv, "chat").await;
        }
    }
    Ok(json!(true))
}
async fn sync_departments(app: &State, value: &Value) -> Result {
    let parsed = if let Some(s) = value.as_str() {
        serde_json::from_str(s).map_err(|_| INVALID)?
    } else {
        value.clone()
    };
    let items = parsed
        .as_array()
        .filter(|v| v.len() <= 500)
        .ok_or(INVALID)?;
    let mut tx = app.db.begin().await?;
    sqlx::query("SELECT pg_advisory_xact_lock(480200,2)")
        .execute(&mut *tx)
        .await?;
    let mut changes = Vec::new();
    for item in items {
        let item = bots::object(item)?;
        let key = field(&item, "key")?;
        let name = text(&item["name"], 200, false)?;
        let active = item["active"] != false;
        let conv: Option<String>=sqlx::query_scalar("UPDATE chat_conversations SET title=$2 WHERE kind='department' AND department_key=$1 RETURNING id")
            .bind(key).bind(name).fetch_optional(&mut *tx).await?;
        sqlx::query(
            "UPDATE chat_accounts SET department_name=CASE WHEN $3 THEN $2 END,
            department_key=CASE WHEN $3 THEN department_key END WHERE department_key=$1",
        )
        .bind(key)
        .bind(name)
        .bind(active)
        .execute(&mut *tx)
        .await?;
        if let Some(conv) = conv {
            let removed: Vec<String> = if active {
                vec![]
            } else {
                sqlx::query_scalar("UPDATE chat_members SET left_at=now() WHERE conversation_id=$1 AND left_at IS NULL RETURNING user_id")
                    .bind(&conv).fetch_all(&mut *tx).await?
            };
            changes.push((conv, removed));
        }
    }
    tx.commit().await?;
    for (conv, removed) in changes {
        if !removed.is_empty() {
            realtime::signal(app, json!({"type":"chat","conv":conv}), removed);
        }
        service::notify(app, &conv, "chat").await;
    }
    Ok(json!(true))
}

pub async fn call(
    app: &State,
    bot: &Value,
    method: &str,
    data: &Value,
    file: Option<files::Upload>,
) -> Result {
    let user = field(bot, "account_id")?;
    if method.starts_with("erp") && bot["trusted_erp"] != true {
        return Err(MEMBER);
    }
    match method {
        "getMe"=> {
            let mut result=person(bot);
            result["description"]=bot["description"].clone();
            Ok(result)
        }
        "erpSyncUser"=>sync_user(app,data).await,
        "erpSyncDepartments"=>sync_departments(app,&data["departments"]).await,
        "sendMessage"|"sendSticker"|"sendPhoto"|"sendDocument"|"erpSendToUser"=>send(app,bot,method,data,file).await,
        "editMessageText"|"editMessageReplyMarkup"|"deleteMessage"=>{
            let conv=field(data,"chat_id")?;
            let recall=method=="deleteMessage";
            let markup=if method=="editMessageReplyMarkup" || data.get("reply_markup").is_some() {Some(markup(&data["reply_markup"])?)} else {None};
            info(app,user,conv).await?;
            let id=field(data,"message_id")?;
            let input=if method=="editMessageText" {json!({"body":bot_text(&data["text"],&data["parse_mode"],false)?})} else {json!({})};
            let row=service::edit_with_bot(app,user,id,&input,recall,Some((conv,markup))).await?;
            if recall {Ok(json!(true))} else {telegram(app,bot,&row).await}
        }
        "getUpdates"=>updates(app,bot,data).await,
        "setWebhook"|"deleteWebhook"=>webhook(app,bot,data,method=="setWebhook").await,
        "getWebhookInfo"=>Ok(sqlx::query_scalar("SELECT jsonb_build_object('url',COALESCE(webhook_url,''),'last_error_message',last_error,
            'pending_update_count',(SELECT count(*)::int FROM chat_bot_updates WHERE bot_id=$1 AND delivered_at IS NULL
            AND created_at>now()-interval '24 hours')) FROM chat_bots WHERE account_id=$1")
            .bind(user).fetch_one(&app.db).await?),
        "getChat"=>info(app,user,field(data,"chat_id")?).await,
        "getChatMember"=>{
            let conv=field(data,"chat_id")?;
            let member=field(data,"user_id")?;
            let mut tx=app.db.begin().await?;
            db::member(&mut tx,conv,user,false).await?;
            let row: Value=sqlx::query_scalar("SELECT to_jsonb(t) FROM (SELECT a.id,a.display_name,b.username,a.is_bot,m.role
                FROM chat_members m JOIN chat_accounts a ON a.id=m.user_id LEFT JOIN chat_bots b ON b.account_id=a.id
                WHERE m.conversation_id=$1 AND m.user_id=$2 AND m.left_at IS NULL AND a.status='active') t")
                .bind(conv).bind(member).fetch_optional(&mut *tx).await?.ok_or(MISSING)?;
            tx.commit().await?;
            let mut person=bots::sender(&row,false);
            person["is_bot"]=row["is_bot"].clone();
            Ok(json!({"status":if row["role"]=="admin" {"administrator"} else {"member"},"user":person}))
        }
        "getMyCommands"=>Ok(bot["commands"].clone()),
        "setMyCommands"=>set_commands(app,bot,&data["commands"]).await,
        "getFile"=>files::bot_file(app,field(data,"file_id")?,user).await,
        "sendChatAction"=>{
            if !matches!(data["action"].as_str(), Some("typing" | "upload_document")) {return Err(INVALID);}
            service::typing(app,user,field(data,"chat_id")?).await?;
            Ok(json!(true))
        }
        "answerCallbackQuery"=>answer(app,user,data).await,
        _=>Err(MISSING),
    }
}
