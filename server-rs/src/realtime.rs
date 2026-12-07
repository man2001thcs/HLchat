use crate::{State, auth, calls, core::id};
use axum::extract::ws::{CloseFrame, Message, WebSocket};
use serde_json::{Value, json};
use std::time::{Duration, Instant};

#[derive(Clone)]
pub enum Event {
    Signal {
        body: Value,
        users: Vec<String>,
    },
    Revoke {
        account: String,
        session: Option<String>,
        except: Option<String>,
    },
}

fn publish(app: &State, event: Event) {
    #[cfg(feature = "redis")]
    let remote = event.clone();
    let _ = app.events.send(event);
    #[cfg(feature = "redis")]
    if let Ok(permit) = app.redis.publications.clone().try_acquire_owned()
        && app.redis.enabled()
    {
        let (channel, mut data) = match remote {
            Event::Signal { body, users } => ("chat:events", json!({"event":body,"users":users})),
            Event::Revoke {
                account,
                session,
                except,
            } => (
                "chat:revoke",
                json!({"account":account,"session":session,"except":except}),
            ),
        };
        data["origin"] = json!(app.redis.origin);
        let app = app.clone();
        tokio::spawn(async move {
            let _permit = permit;
            let _ = app
                .redis
                .query::<i64>(redis::cmd("PUBLISH").arg(channel).arg(data.to_string()))
                .await;
        });
    }
}
pub fn signal(app: &State, body: Value, users: Vec<String>) {
    publish(app, Event::Signal { body, users });
}
pub fn revoke(app: &State, account: &str, session: Option<&str>, except: Option<&str>) {
    publish(
        app,
        Event::Revoke {
            account: account.into(),
            session: session.map(str::to_owned),
            except: except.map(str::to_owned),
        },
    );
}
pub fn start(_app: &State) {
    #[cfg(feature = "redis")]
    {
        use futures_util::StreamExt;
        let Some(client) = _app.redis.client.clone() else {
            return;
        };
        let app = _app.clone();
        tokio::spawn(async move {
            loop {
                if let Ok(Ok(mut pubsub)) =
                    tokio::time::timeout(Duration::from_secs(2), client.get_async_pubsub()).await
                    && pubsub
                        .subscribe(&["chat:events", "chat:revoke"])
                        .await
                        .is_ok()
                {
                    let mut messages = pubsub.on_message();
                    while let Some(msg) = messages.next().await {
                        let Ok(data) = msg.get_payload::<String>() else {
                            continue;
                        };
                        let Ok(data) = serde_json::from_str::<Value>(&data) else {
                            continue;
                        };
                        if data["origin"] == app.redis.origin {
                            continue;
                        }
                        let event = match msg.get_channel_name() {
                            "chat:events" => {
                                let Some(conv) = data["event"]["conv"].as_str() else {
                                    continue;
                                };
                                let Some(users) = data["users"].as_array() else {
                                    continue;
                                };
                                let Some(kind) = data["event"]["type"].as_str() else {
                                    continue;
                                };
                                let mut body = json!({"type":kind,"conv":conv});
                                match kind {
                                    "chat" | "chat-read" => {}
                                    "chat-typing" => {
                                        let Some(user) = data["event"]["userId"].as_str() else {
                                            continue;
                                        };
                                        body["userId"] = json!(user);
                                    }
                                    "call-ring" | "call-update" | "call-signal" | "call-media" => {
                                        body = data["event"].clone()
                                    }
                                    "bot-answer" if data["event"]["id"].is_string() => {
                                        body["id"] = data["event"]["id"].clone()
                                    }
                                    _ => continue,
                                }
                                Event::Signal {
                                    body,
                                    users: users
                                        .iter()
                                        .filter_map(|v| v.as_str().map(str::to_owned))
                                        .collect(),
                                }
                            }
                            "chat:revoke" => {
                                let Some(account) = data["account"].as_str() else {
                                    continue;
                                };
                                Event::Revoke {
                                    account: account.into(),
                                    session: data["session"].as_str().map(str::to_owned),
                                    except: data["except"].as_str().map(str::to_owned),
                                }
                            }
                            _ => continue,
                        };
                        let _ = app.events.send(event);
                    }
                }
                tokio::time::sleep(Duration::from_secs(1)).await;
            }
        });
    }
}

async fn close(ws: &mut WebSocket, code: u16, reason: &'static str) {
    let _ = ws
        .send(Message::Close(Some(CloseFrame {
            code,
            reason: reason.into(),
        })))
        .await;
}
async fn send(app: &State, ws: &mut WebSocket, data: &Value) -> bool {
    tokio::time::timeout(
        Duration::from_secs(5),
        ws.send(Message::Text(
            app.config
                .keys
                .decrypt_json(data.clone())
                .to_string()
                .into(),
        )),
    )
    .await
    .is_ok_and(|result| result.is_ok())
}
async fn first(ws: &mut WebSocket) -> Option<Message> {
    loop {
        match ws.recv().await?.ok()? {
            Message::Ping(_) | Message::Pong(_) => {}
            other => return Some(other),
        }
    }
}
pub async fn socket(app: State, mut ws: WebSocket, ip: String) {
    let mut events = app.events.subscribe();
    let first = tokio::time::timeout(Duration::from_secs(5), first(&mut ws)).await;
    let raw = match first {
        Ok(Some(Message::Text(raw))) if raw.encode_utf16().count() <= 4096 => raw,
        Ok(Some(Message::Binary(_))) => {
            close(&mut ws, 1008, "Rate or format limit").await;
            return;
        }
        Ok(None | Some(Message::Close(_))) => return,
        Err(_) => {
            close(&mut ws, 4001, "Authentication timeout").await;
            return;
        }
        _ => {
            close(&mut ws, 4001, "Invalid authentication").await;
            return;
        }
    };
    let Ok(input) = serde_json::from_str::<Value>(&raw) else {
        close(&mut ws, 4001, "Invalid authentication").await;
        return;
    };
    let presence = id();
    let device = input
        .get("device")
        .map(Value::as_str)
        .unwrap_or(Some(&presence));
    let Some(token) = input["token"].as_str().filter(|_| {
        device.is_some_and(|device| {
            device.len() == 36
                && device.bytes().enumerate().all(|(i, b)| {
                    if [8, 13, 18, 23].contains(&i) {
                        b == b'-'
                    } else {
                        b.is_ascii_hexdigit()
                    }
                })
        })
    }) else {
        close(&mut ws, 4001, "Invalid authentication").await;
        return;
    };
    let Ok(grant) = auth::authenticate(&app, token, &ip).await else {
        close(&mut ws, 4001, "Invalid authentication").await;
        return;
    };
    if !send(&app, &mut ws, &json!({"type":"hello"})).await {
        return;
    }
    let _online = Presence::new(&app, &grant.sub);
    mark_online(&app, &grant.sub, &presence).await;
    let device = device.expect("validated device");
    if let Ok(initial) = calls::sync(&app, &grant.sub).await {
        for event in initial {
            if !send(&app, &mut ws, &event).await {
                return;
            }
        }
    }
    let mut heartbeat = tokio::time::interval_at(
        tokio::time::Instant::now() + Duration::from_secs(20),
        Duration::from_secs(20),
    );
    let expiry = tokio::time::sleep_until(
        tokio::time::Instant::now()
            + Duration::from_millis(
                (grant.exp * 1000 - chrono::Utc::now().timestamp_millis()).max(0) as u64,
            ),
    );
    tokio::pin!(expiry);
    let mut alive = true;
    let mut rate = (Instant::now(), 0);
    loop {
        tokio::select! {
            _ = &mut expiry => { close(&mut ws,4001,"Token expired").await; break; }
            _ = heartbeat.tick() => {
                if !alive { break; }
                alive = false;
                if ws.send(Message::Ping(Default::default())).await.is_err() { break; }
                if auth::authenticate(&app,token,&ip).await.is_err() { close(&mut ws,4003,"Session revoked").await; break; }
                mark_online(&app,&grant.sub,&presence).await;
                calls::heartbeat(&app,&grant.sub,device).await;
            }
            incoming = ws.recv() => {
                match incoming {
                    Some(Ok(Message::Pong(_))) => alive = true,
                    Some(Ok(Message::Ping(_))) => {}
                    Some(Ok(Message::Binary(_))) => { close(&mut ws,1008,"Rate or format limit").await; break; }
                    Some(Ok(Message::Text(raw))) => {
                        if rate.0.elapsed()>=Duration::from_secs(1) { rate=(Instant::now(),0); }
                        rate.1+=1;
                        if rate.1>50 { close(&mut ws,1008,"Rate or format limit").await; break; }
                        let input = serde_json::from_str::<Value>(&raw).unwrap_or(Value::Null);
                        let kind = input["type"].as_str();
                        let result = if matches!(kind, Some("call-start"|"call-accept"|"call-decline"|"call-end"|"call-signal"|"call-media")) {
                            match auth::authenticate(&app, token, &ip).await {
                                Ok(_) => calls::command(&app,&grant.sub,device,&input).await,
                                Err(error) => Err(error),
                            }
                        } else {
                            Err(crate::core::INVALID)
                        };
                        let Err(error) = result else {continue;};
                        let mut body = json!({"type":"call-error","code":error.0});
                        if let Some(kind) = kind { body["request"] = json!(kind.chars().take(32).collect::<String>()); }
                        if !send(&app, &mut ws,&body).await { break; }
                    }
                    _ => break,
                }
            }
            event = events.recv() => {
                match event {
                    Ok(Event::Signal { body,users }) if users.contains(&grant.sub) && body["targetDevice"].as_str().is_none_or(|target| target==device) => {
                        if !send(&app, &mut ws,&body).await { break; }
                    }
                    Ok(Event::Revoke { account, session, except }) if account==grant.sub
                        && session.as_ref().is_none_or(|s|s==&grant.sid) && except.as_ref()!=Some(&grant.sid) => {
                        close(&mut ws,4003,"Session revoked").await; break;
                    }
                    Err(_) => break,
                    _ => {}
                }
            }
        }
    }
    #[cfg(feature = "redis")]
    if app.redis.enabled() {
        let _ = app
            .redis
            .query::<i64>(
                redis::cmd("ZREM")
                    .arg(format!("chat:online:{}", grant.sub))
                    .arg(&presence),
            )
            .await;
    }
    let _ = sqlx::query("UPDATE chat_accounts SET last_seen_at=clock_timestamp() WHERE id=$1")
        .bind(&grant.sub)
        .execute(&app.db)
        .await;
}

struct Presence<'a> {
    app: &'a State,
    user: &'a str,
}
impl<'a> Presence<'a> {
    fn new(app: &'a State, user: &'a str) -> Self {
        *app.online
            .lock()
            .expect("presence lock")
            .entry(user.into())
            .or_default() += 1;
        Self { app, user }
    }
}
impl Drop for Presence<'_> {
    fn drop(&mut self) {
        let mut online = self.app.online.lock().expect("presence lock");
        if let Some(count) = online.get_mut(self.user) {
            *count -= 1;
            if *count == 0 {
                online.remove(self.user);
            }
        }
    }
}
pub async fn online(app: &State, user: &str) -> bool {
    if app.online.lock().expect("presence lock").contains_key(user) {
        return true;
    }
    #[cfg(feature = "redis")]
    if app.redis.enabled() {
        return app
            .redis
            .query::<i64>(
                redis::cmd("ZCOUNT")
                    .arg(format!("chat:online:{user}"))
                    .arg(format!("({}", chrono::Utc::now().timestamp_millis()))
                    .arg("+inf"),
            )
            .await
            .is_none_or(|count| count > 0);
    }
    false
}
async fn mark_online(_app: &State, _user: &str, _presence: &str) {
    #[cfg(feature = "redis")]
    if _app.redis.enabled() {
        let key = format!("chat:online:{_user}");
        let now = chrono::Utc::now().timestamp_millis();
        let mut pipeline = redis::pipe();
        pipeline
            .atomic()
            .cmd("ZREMRANGEBYSCORE")
            .arg(&key)
            .arg("-inf")
            .arg(now)
            .ignore()
            .cmd("ZADD")
            .arg(&key)
            .arg(now + 60000)
            .arg(_presence)
            .ignore()
            .cmd("PEXPIRE")
            .arg(&key)
            .arg(60000)
            .ignore();
        if let Some(client) = &_app.redis.client {
            let _ = tokio::time::timeout(Duration::from_millis(750), async {
                let mut conn = client.get_multiplexed_async_connection().await?;
                pipeline.query_async::<()>(&mut conn).await
            })
            .await;
        }
    }
}
