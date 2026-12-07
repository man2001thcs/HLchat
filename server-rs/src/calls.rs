use crate::{State, config::read, core::*, db, push, realtime};
use base64::{Engine, engine::general_purpose::STANDARD};
use hmac::{Hmac, Mac};
use serde_json::{Value, json};
use sqlx::PgConnection;
use std::time::Duration;

const BUSY: ChatError = ChatError("CHAT_CALL_BUSY", 409);
const TOO_MANY: ChatError = ChatError("CHAT_CALL_TOO_MANY", 400);

fn turn(secret: &str, account: &str, now: i64) -> (String, String) {
    let username = format!("{}:{account}", now + 3600);
    let mut mac = Hmac::<sha1::Sha1>::new_from_slice(secret.as_bytes()).expect("HMAC key");
    mac.update(username.as_bytes());
    let credential = STANDARD.encode(mac.finalize().into_bytes());
    (username, credential)
}
pub fn ice(user: &str) -> Value {
    let urls = |name, prefix: &str| -> Vec<String> {
        read(name)
            .unwrap_or_default()
            .split(',')
            .map(str::trim)
            .filter(|url| {
                url.split_once(':').is_some_and(|(scheme, _)| {
                    scheme.eq_ignore_ascii_case(prefix)
                        || scheme.eq_ignore_ascii_case(&format!("{prefix}s"))
                })
            })
            .map(str::to_owned)
            .collect()
    };
    let turns = urls("TURN_URLS", "turn");
    let mut stun = urls("STUN_URLS", "stun");
    if stun.is_empty() {
        for url in &turns {
            let address = url.split_once(':').map_or("", |(_, s)| s);
            let host = if address.starts_with('[') {
                address.find(']').map(|end| &address[..=end])
            } else {
                address.split([':', '?']).next().filter(|s| !s.is_empty())
            };
            if let Some(host) = host {
                let url = format!("stun:{host}:3478");
                if !stun.contains(&url) {
                    stun.push(url);
                }
            }
        }
    }
    let mut servers = Vec::new();
    if !stun.is_empty() {
        servers.push(json!({"urls":stun}));
    }
    if let Some(secret) = read("TURN_SECRET").filter(|_| !turns.is_empty()) {
        let (user, credential) = turn(&secret, user, crate::identity::now());
        servers.push(json!({"urls":turns,"username":user,"credential":credential}));
    }
    json!({"iceServers":servers})
}

pub async fn history(app: &State, user: &str, conv: &str) -> Result {
    let mut tx = app.db.begin().await?;
    db::member(&mut tx, conv, user, true).await?;
    let calls: Vec<Value> = sqlx::query_scalar("SELECT to_jsonb(c) FROM chat_calls c WHERE conversation_id=$1 ORDER BY started_at DESC LIMIT 100")
        .bind(conv).fetch_all(&mut *tx).await?;
    tx.commit().await?;
    Ok(json!({"calls":calls}))
}

async fn people(db: &mut PgConnection, id: &str) -> Result<Vec<Value>> {
    Ok(sqlx::query_scalar("SELECT to_jsonb(p) FROM (SELECT p.account_id,a.display_name AS name,p.state,p.device_id,p.audio,p.video
        FROM chat_call_participants p JOIN chat_accounts a ON a.id=p.account_id WHERE p.call_id=$1) p")
        .bind(id).fetch_all(db).await?)
}
fn field<'a>(value: &'a Value, key: &str) -> &'a str {
    value[key].as_str().unwrap_or_default()
}

fn snapshot(call: &Value, people: &[Value], user: &str, ring: bool) -> Value {
    let mut event = json!({"type":if ring {"call-ring"} else {"call-update"},"callId":call["id"],
        "conv":call["conversation_id"],"media":call["media"],"status":call["status"],"startedBy":call["started_by"],
        "participants":people.iter().cloned().map(|mut p| { p.as_object_mut().expect("participant").remove("device_id"); p }).collect::<Vec<_>>()});
    if let Some(p) = people.iter().find(|p| p["account_id"] == user) {
        event["device"] = p["device_id"].clone();
    }
    if let Some(at) = call["answered_at"]
        .as_str()
        .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
    {
        event["answeredAt"] = json!(
            at.with_timezone(&chrono::Utc)
                .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
        );
    }
    event
}
async fn announce(app: &State, id: &str, ring: bool, added: bool) -> Result<()> {
    let mut tx = app.db.begin().await?;
    lock(&mut tx).await?;
    let call = load(&mut tx, id).await?;
    let conv = field(&call, "conversation_id");
    let audience = db::members(&mut tx, conv).await?;
    let people = people(&mut tx, id).await?;
    for p in &people {
        let user = field(p, "account_id");
        if audience.iter().any(|a| a == user) {
            realtime::signal(
                app,
                snapshot(
                    &call,
                    &people,
                    user,
                    ring && call["status"] == "ringing" && p["state"] == "invited",
                ),
                vec![user.into()],
            );
        }
    }
    if added {
        realtime::signal(app, json!({"type":"chat","conv":conv}), audience);
    }
    tx.commit().await?;
    Ok(())
}
async fn lock(tx: &mut PgConnection) -> Result<()> {
    sqlx::query("SELECT pg_advisory_xact_lock(490202,1)")
        .execute(tx)
        .await?;
    Ok(())
}
async fn load(tx: &mut PgConnection, id: &str) -> Result {
    sqlx::query_scalar("SELECT to_jsonb(c) || jsonb_build_object('expired',started_at<=clock_timestamp()-interval '45 seconds') FROM chat_calls c WHERE id=$1")
        .bind(id).fetch_optional(tx).await?.ok_or(MEMBER)
}
async fn finish(app: &State, tx: &mut PgConnection, call: &Value, status: &str) -> Result<()> {
    let id = field(call, "id");
    let conv = field(call, "conversation_id");
    sqlx::query("UPDATE chat_calls SET status=$2,ended_at=clock_timestamp() WHERE id=$1")
        .bind(id)
        .bind(status)
        .execute(&mut *tx)
        .await?;
    sqlx::query("UPDATE chat_call_participants SET state='left',left_at=clock_timestamp() WHERE call_id=$1 AND state IN ('invited','joined')")
        .bind(id).execute(&mut *tx).await?;
    sqlx::query("WITH seq AS (UPDATE chat_conversations SET max_seq=max_seq+1 WHERE id=$2 RETURNING max_seq)
        INSERT INTO chat_messages(id,conversation_id,seq,kind,body,meta,search,search_v,created_at)
        SELECT c.id,$2,max_seq,'call',$3,jsonb_build_object('callId',c.id,'media',c.media,'status',c.status,
            'durationSec',GREATEST(0,floor(extract(epoch FROM c.ended_at-c.answered_at)))),''::tsvector,3,clock_timestamp()
        FROM seq,chat_calls c WHERE c.id=$1").bind(id).bind(conv).bind(app.config.keys.encrypt(crate::crypto_store::BODY, "")?).execute(&mut *tx).await?;
    db::last_message(tx, id).await
}

async fn accept(tx: &mut PgConnection, id: &str, user: &str, device: &str) -> Result<()> {
    sqlx::query("UPDATE chat_call_participants SET state='joined',device_id=$3,joined_at=clock_timestamp(),heartbeat_at=clock_timestamp()
        WHERE call_id=$1 AND account_id=$2").bind(id).bind(user).bind(device).execute(&mut *tx).await?;
    sqlx::query("UPDATE chat_calls SET status='active',answered_at=COALESCE(answered_at,clock_timestamp()) WHERE id=$1")
        .bind(id).execute(tx).await?;
    Ok(())
}

async fn start(app: &State, user: &str, device: &str, conv: &str, media: &str) -> Result<()> {
    let mut tx = app.db.begin().await?;
    lock(&mut tx).await?;
    let (conversation, _) = db::conversation(&mut tx, conv, user).await?;
    if matches!(conversation["kind"].as_str(), Some("channel" | "saved")) {
        return Err(MEMBER);
    }
    let members: Vec<(String,bool)> = sqlx::query_as(&format!("SELECT a.id,{eligible} FROM chat_members cm
        JOIN chat_accounts a ON a.id=cm.user_id WHERE cm.conversation_id=$1 AND cm.left_at IS NULL AND NOT a.is_bot
        AND (a.id=$2 OR (COALESCE(a.privacy->>'calls','everyone')<>'nobody' AND NOT EXISTS
        (SELECT 1 FROM chat_blocks b WHERE (b.account_id=$2 AND b.blocked_id=a.id) OR (b.account_id=a.id AND b.blocked_id=$2))))",
        eligible=db::ELIGIBLE)).bind(conv).bind(user).fetch_all(&mut *tx).await?;
    if !members.iter().any(|(id, eligible)| id == user && *eligible)
        || members.iter().filter(|m| m.1).count() < 2
    {
        return Err(MEMBER);
    }
    if members.len() > 4 {
        return Err(TOO_MANY);
    }
    let busy: Vec<(String,String)> = sqlx::query_as("SELECT p.account_id,c.id FROM chat_call_participants p JOIN chat_calls c ON c.id=p.call_id
        WHERE p.account_id=ANY($1) AND c.status IN ('active','ringing') AND p.state IN ('invited','joined')")
        .bind(members.iter().map(|m| &m.0).collect::<Vec<_>>()).fetch_all(&mut *tx).await?;
    let existing: Option<String> = sqlx::query_scalar(
        "SELECT id FROM chat_calls WHERE conversation_id=$1 AND status IN ('active','ringing')",
    )
    .bind(conv)
    .fetch_optional(&mut *tx)
    .await?;
    if let Some(id) = existing {
        let call = load(&mut tx, &id).await?;
        let p = people(&mut tx, &id).await?;
        if busy.iter().any(|(a, c)| a == user && c != &id) {
            return Err(BUSY);
        }
        let state = p
            .iter()
            .find(|p| p["account_id"] == user)
            .map(|p| field(p, "state"));
        if !matches!(state, Some("invited" | "joined")) {
            if p.iter()
                .filter(|p| matches!(field(p, "state"), "invited" | "joined"))
                .count()
                >= 4
            {
                return Err(TOO_MANY);
            }
            sqlx::query("INSERT INTO chat_call_participants(call_id,account_id,state) VALUES($1,$2,'invited')
                ON CONFLICT(call_id,account_id) DO UPDATE SET state='invited',left_at=NULL")
                .bind(&id).bind(user).execute(&mut *tx).await?;
        }
        let missed = call["status"] == "ringing" && call["expired"] == true;
        if missed {
            finish(app, &mut tx, &call, "missed").await?;
        } else if state != Some("joined") {
            accept(&mut tx, &id, user, device).await?;
        }
        tx.commit().await?;
        return announce(app, &id, false, missed).await;
    }
    if busy.iter().any(|(a, _)| a == user) {
        return Err(BUSY);
    }
    let id = id();
    sqlx::query("INSERT INTO chat_calls(id,conversation_id,started_by,media,status,started_at) VALUES($1,$2,$3,$4,'ringing',clock_timestamp())")
        .bind(&id).bind(conv).bind(user).bind(media).execute(&mut *tx).await?;
    let mut invited = Vec::new();
    for (account, eligible) in members {
        if !eligible {
            continue;
        }
        let mine = account == user;
        let state = if mine {
            "joined"
        } else if busy.iter().any(|(a, _)| a == &account) {
            "busy"
        } else {
            "invited"
        };
        sqlx::query("INSERT INTO chat_call_participants(call_id,account_id,state,device_id,joined_at,heartbeat_at)
            VALUES($1,$2,$3,$4,CASE WHEN $4::text IS NOT NULL THEN clock_timestamp() END,CASE WHEN $4 IS NOT NULL THEN clock_timestamp() END)")
            .bind(&id).bind(&account).bind(state).bind(mine.then_some(device)).execute(&mut *tx).await?;
        if state == "invited" {
            invited.push(account);
        }
    }
    if invited.is_empty() {
        finish(
            app,
            &mut tx,
            &json!({"id":id,"conversation_id":conv}),
            if busy.is_empty() { "failed" } else { "busy" },
        )
        .await?;
    }
    tx.commit().await?;
    announce(app, &id, !invited.is_empty(), invited.is_empty()).await?;
    if !invited.is_empty() {
        push::call(app, conv, invited);
    }
    Ok(())
}

fn signal(value: &Value) -> Result {
    let bounded = |v: &Value, n| {
        v.as_str()
            .is_some_and(|s| s.len() <= n && !s.contains('\0'))
    };
    let kind = field(value, "type");
    match kind {
        "restart" => Ok(json!({"type":kind})),
        "offer" | "answer"
            if bounded(&value["sdp"], 56000) && field(value, "sdp").starts_with("v=0") =>
        {
            Ok(json!({"type":kind,"sdp":value["sdp"]}))
        }
        "ice" => {
            let c = &value["candidate"];
            let mid = &c["sdpMid"];
            let index = &c["sdpMLineIndex"];
            if !bounded(&c["candidate"], 2048)
                || !field(c, "candidate").starts_with("candidate:")
                || !(mid.is_null() || bounded(mid, 128))
                || !(index.is_null() || index.as_u64().is_some_and(|n| n <= 65535))
                || (mid.is_null() && index.is_null())
            {
                return Err(INVALID);
            }
            let mut candidate =
                json!({"candidate":c["candidate"],"sdpMid":mid,"sdpMLineIndex":index});
            if let Some(fragment) = c.get("usernameFragment") {
                if !bounded(fragment, 256) {
                    return Err(INVALID);
                }
                candidate["usernameFragment"] = fragment.clone();
            }
            Ok(json!({"type":kind,"candidate":candidate}))
        }
        _ => Err(INVALID),
    }
}
pub async fn command(app: &State, user: &str, device: &str, input: &Value) -> Result<()> {
    let kind = field(input, "type");
    if kind == "call-start" {
        let conv = text(&input["conv"], 200, false)?;
        let media = field(input, "media");
        if !matches!(media, "audio" | "video") {
            return Err(INVALID);
        }
        return start(app, user, device, conv, media).await;
    }
    let id = text(&input["callId"], 200, false)?;
    let data = match kind {
        "call-signal" => {
            text(&input["to"], 200, false)?;
            Some(signal(&input["data"])?)
        }
        "call-media" if input["audio"].is_boolean() && input["video"].is_boolean() => None,
        "call-accept" | "call-decline" | "call-end" => None,
        _ => return Err(INVALID),
    };
    let mut tx = app.db.begin().await?;
    lock(&mut tx).await?;
    let call = load(&mut tx, id).await?;
    let conv = field(&call, "conversation_id");
    db::member(&mut tx, conv, user, false).await?;
    let people = people(&mut tx, id).await?;
    let me = people
        .iter()
        .find(|p| p["account_id"] == user)
        .ok_or(MEMBER)?;
    let status = field(&call, "status");
    let joined = me["state"] == "joined" && me["device_id"] == device;
    if matches!(kind, "call-media" | "call-signal") {
        if !joined || !matches!(status, "active" | "ringing") {
            return Err(MEMBER);
        }
        let (event, audience) = if let Some(data) = data {
            let to = field(input, "to");
            if status != "active" || to == user {
                return Err(MEMBER);
            }
            let peer = people
                .iter()
                .find(|p| p["account_id"] == to && p["state"] == "joined")
                .ok_or(MEMBER)?;
            db::member(&mut tx, conv, to, false).await?;
            (
                json!({"type":kind,"callId":id,"conv":conv,"from":user,"data":data,"targetDevice":peer["device_id"]}),
                vec![to.into()],
            )
        } else {
            sqlx::query("UPDATE chat_call_participants SET audio=$3,video=$4 WHERE call_id=$1 AND account_id=$2")
                .bind(id).bind(user).bind(input["audio"].as_bool()).bind(input["video"].as_bool()).execute(&mut *tx).await?;
            let mut audience = db::members(&mut tx, conv).await?;
            audience.retain(|a| {
                people
                    .iter()
                    .any(|p| p["account_id"] == a.as_str() && p["state"] == "joined")
            });
            (
                json!({"type":kind,"callId":id,"conv":conv,"from":user,"audio":input["audio"],"video":input["video"]}),
                audience,
            )
        };
        tx.commit().await?;
        realtime::signal(app, event, audience);
        return Ok(());
    }
    let mut close = None;
    if status == "ringing" && call["expired"] == true {
        close = Some("missed");
    } else if matches!(status, "ringing" | "active") {
        match kind {
            "call-accept" => {
                if me["state"] != "invited" {
                    return Err(if me["state"] == "busy" { BUSY } else { MEMBER });
                }
                if call["expired"] == true {
                    leave(&mut tx, id, user, "left").await?;
                } else {
                    accept(&mut tx, id, user, device).await?;
                }
            }
            "call-decline" if me["state"] == "invited" => {
                leave(&mut tx, id, user, "declined").await?;
                if status == "ringing"
                    && people.iter().filter(|p| p["state"] == "invited").count() == 1
                {
                    close = Some("declined");
                }
            }
            "call-end" if !joined => return Err(MEMBER),
            "call-end" if status == "ringing" => close = Some("missed"),
            "call-end" => {
                leave(&mut tx, id, user, "left").await?;
                if people.iter().filter(|p| p["state"] == "joined").count() <= 2 {
                    close = Some("ended");
                }
            }
            _ => {}
        }
    }
    if let Some(status) = close {
        finish(app, &mut tx, &call, status).await?;
    }
    tx.commit().await?;
    announce(app, id, false, close.is_some()).await
}
async fn leave(tx: &mut PgConnection, id: &str, user: &str, state: &str) -> Result<()> {
    sqlx::query("UPDATE chat_call_participants SET state=$3,left_at=clock_timestamp() WHERE call_id=$1 AND account_id=$2")
        .bind(id).bind(user).bind(state).execute(tx).await?;
    Ok(())
}
pub async fn sync(app: &State, user: &str) -> Result<Vec<Value>> {
    let rows: Vec<Value> = sqlx::query_scalar(&format!(
        "SELECT to_jsonb(c) || jsonb_build_object('state',p.state)
        FROM chat_call_participants p JOIN chat_calls c ON c.id=p.call_id
        JOIN chat_members cm ON cm.conversation_id=c.conversation_id AND cm.user_id=p.account_id
        WHERE p.account_id=$1 AND cm.left_at IS NULL AND {} AND ((c.status IN ('active','ringing')
        AND p.state IN ('joined','invited')) OR c.ended_at>now()-interval '2 minutes')",
        db::ELIGIBLE
    ))
    .bind(user)
    .fetch_all(&app.db)
    .await?;
    let mut db = app.db.acquire().await?;
    let mut result = Vec::new();
    for call in rows {
        let people = people(&mut db, field(&call, "id")).await?;
        result.push(snapshot(
            &call,
            &people,
            user,
            call["state"] == "invited" && call["ended_at"].is_null(),
        ));
    }
    Ok(result)
}
pub async fn heartbeat(app: &State, user: &str, device: &str) {
    let _ = sqlx::query(&format!("UPDATE chat_call_participants p SET heartbeat_at=clock_timestamp() FROM chat_calls c,chat_members cm
        WHERE p.account_id=$1 AND p.device_id=$2 AND p.state='joined' AND c.id=p.call_id AND c.status IN ('ringing','active')
        AND cm.conversation_id=c.conversation_id AND cm.user_id=p.account_id AND cm.left_at IS NULL AND {}",db::ELIGIBLE))
        .bind(user).bind(device).execute(&app.db).await;
}
async fn sweep(app: &State) -> Result<()> {
    let mut tx = app.db.begin().await?;
    if !sqlx::query_scalar::<_, bool>("SELECT pg_try_advisory_xact_lock(490202,1)")
        .fetch_one(&mut *tx)
        .await?
    {
        return Ok(());
    }
    let rows: Vec<Value> = sqlx::query_scalar(
        "SELECT to_jsonb(c) FROM chat_calls c WHERE
        (status='ringing' AND started_at<=now()-interval '45 seconds') OR
        (status='active' AND NOT EXISTS(SELECT 1 FROM chat_call_participants p
        WHERE p.call_id=c.id AND p.state='joined' AND p.heartbeat_at>now()-interval '2 minutes'))",
    )
    .fetch_all(&mut *tx)
    .await?;
    for call in &rows {
        finish(
            app,
            &mut tx,
            call,
            if call["status"] == "ringing" {
                "missed"
            } else {
                "ended"
            },
        )
        .await?;
    }
    let expired: Vec<String> = sqlx::query_scalar("WITH changed AS (UPDATE chat_call_participants p SET state='left',left_at=clock_timestamp()
        FROM chat_calls c WHERE p.call_id=c.id AND p.state='invited' AND c.status='active'
        AND c.started_at<=now()-interval '45 seconds' RETURNING p.call_id) SELECT DISTINCT call_id FROM changed")
        .fetch_all(&mut *tx).await?;
    tx.commit().await?;
    for call in &rows {
        announce(app, field(call, "id"), false, true).await?;
    }
    for call in expired {
        announce(app, &call, false, false).await?;
    }
    Ok(())
}
pub fn jobs(app: &State) {
    let app = app.clone();
    tokio::spawn(async move {
        let mut timer = tokio::time::interval(Duration::from_secs(1));
        loop {
            timer.tick().await;
            if sweep(&app).await.is_err() {
                tracing::warn!("call sweep failed");
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn turn_matches_node() {
        let (username, credential) = turn("test-key", "test-account", 1_700_000_000);
        assert_eq!(username, "1700003600:test-account");
        assert_eq!(credential, "Jf6YCqH/MtzHMKQMuFVKJ1OvLbQ=");
    }
}
