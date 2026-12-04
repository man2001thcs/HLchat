use crate::{State, core::*, files, identity, reactions};
use axum::{http::header, response::Response};
use serde_json::{Value, json};
use sqlx::PgConnection;

pub const MAX: i64 = 512 * 1024;

fn image(bytes: &[u8]) -> Result<&'static str> {
    if !(30..=MAX as usize).contains(&bytes.len()) {
        return Err(INVALID);
    }
    let be = |at| u32::from_be_bytes(bytes[at..at + 4].try_into().expect("four bytes"));
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        if be(8) != 13 || &bytes[12..16] != b"IHDR" {
            return Err(INVALID);
        }
        dimensions(be(16), be(20))?;
        let mut found = false;
        let mut at = 8;
        while at + 12 <= bytes.len() {
            let size = be(at) as usize;
            let tag = &bytes[at + 4..at + 8];
            at += size + 12;
            if tag == b"IDAT" && size > 0 {
                found = true;
            }
            if tag == b"acTL" {
                return Err(INVALID);
            }
            if tag == b"IEND" && size == 0 && at == bytes.len() && found {
                return Ok("png");
            }
        }
        return Err(INVALID);
    }
    if &bytes[..4] != b"RIFF"
        || &bytes[8..12] != b"WEBP"
        || u32::from_le_bytes(bytes[4..8].try_into().expect("four bytes")) as usize
            != bytes.len() - 8
    {
        return Err(INVALID);
    }
    webp(&bytes[12..], false)?.then_some("webp").ok_or(INVALID)
}

fn dimensions(w: u32, h: u32) -> Result<()> {
    ((1..=512).contains(&w) && (1..=512).contains(&h))
        .then_some(())
        .ok_or(INVALID)
}

fn webp(mut bytes: &[u8], frame: bool) -> Result<bool> {
    let mut found = false;
    while bytes.len() >= 8 {
        let size = u32::from_le_bytes(bytes[4..8].try_into().expect("four bytes")) as usize;
        let data = bytes.get(8..8 + size).ok_or(INVALID)?;
        let u24 = |at| u32::from_le_bytes([data[at], data[at + 1], data[at + 2], 0]);
        match &bytes[..4] {
            b"VP8X" if !frame && size == 10 => dimensions(u24(4) + 1, u24(7) + 1)?,
            b"VP8 " if size >= 10 && data[3..6] == [0x9d, 0x01, 0x2a] => {
                dimensions(
                    u32::from(u16::from_le_bytes([data[6], data[7]]) & 0x3fff),
                    u32::from(u16::from_le_bytes([data[8], data[9]]) & 0x3fff),
                )?;
                found = true;
            }
            b"VP8L" if size >= 5 && data[0] == 0x2f => {
                let bits = u32::from_le_bytes(data[1..5].try_into().expect("four bytes"));
                dimensions((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1)?;
                found = true;
            }
            b"ANMF" if !frame && size >= 24 => {
                dimensions(u24(6) + 1, u24(9) + 1)?;
                if !webp(&data[16..], true)? {
                    return Err(INVALID);
                }
                found = true;
            }
            b"VP8X" | b"VP8 " | b"VP8L" | b"ANMF" => return Err(INVALID),
            _ => {}
        }
        bytes = bytes.get(8 + size + (size & 1)..).ok_or(INVALID)?;
    }
    Ok(found && bytes.is_empty())
}

fn signature(app: &State, id: &str, key: &str, user: &str, exp: &str) -> String {
    identity::mac(
        &app.config.secret,
        &json!(["sticker", id, key, user, exp]).to_string(),
    )
}

fn image_url(app: &State, id: &str, key: &str, user: &str) -> Result<String> {
    let exp = (identity::now() + 300).to_string();
    let sig = signature(app, id, key, user, &exp);
    let params = serde_urlencoded::to_string([("user", user), ("exp", &exp), ("sig", &sig)])
        .map_err(|_| INTERNAL)?;
    Ok(format!(
        "/chat-api/sticker-images/{}?{params}",
        files::encode_component(id)
    ))
}

async fn key(app: &State, id: &str) -> Result<String> {
    sqlx::query_scalar::<_,Option<String>>("SELECT s3_key FROM chat_stickers WHERE id=$1 UNION ALL SELECT cover_key FROM chat_sticker_packs WHERE id=$1")
        .bind(id).fetch_optional(&app.db).await?.flatten().filter(|key|key.starts_with("chat/stickers/")).ok_or(MISSING)
}

pub async fn link(app: &State, user: &str, id: &str) -> Result {
    Ok(json!({"link":image_url(app,id,&key(app,id).await?,user)?}))
}

pub async fn serve(app: &State, id: &str, query: &Value) -> Result<Response> {
    let user = query["user"].as_str().ok_or(MEMBER)?;
    let exp = query["exp"]
        .as_str()
        .filter(|s| s.len() == 10 && parse_seq(s).is_ok_and(|time| time > identity::now()))
        .ok_or(MEMBER)?;
    let sig = query["sig"]
        .as_str()
        .filter(|s| {
            s.len() == 43
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        })
        .ok_or(MEMBER)?;
    let key = key(app, id).await?;
    if !identity::equal(&signature(app, id, &key, user, exp), sig) {
        return Err(MEMBER);
    }
    sqlx::query_scalar::<_, i32>("SELECT 1 FROM chat_accounts WHERE id=$1 AND status='active'")
        .bind(user)
        .fetch_optional(&app.db)
        .await?
        .ok_or(MEMBER)?;
    let mime = if key.ends_with(".png") {
        "image/png"
    } else {
        "image/webp"
    };
    let mut response = files::streamed(app.storage.open(&key, None).await?, mime)?;
    response.headers_mut().insert(
        header::CONTENT_SECURITY_POLICY,
        header::HeaderValue::from_static("sandbox; default-src 'none'"),
    );
    Ok(response)
}

pub async fn list(app: &State, user: &str, admin: bool) -> Result {
    let mut packs: Vec<Value> = sqlx::query_scalar("SELECT to_jsonb(row) FROM (SELECT p.id,p.title,p.description,p.active,p.cover_key,
        u.account_id IS NOT NULL AS mine,COALESCE(jsonb_agg(jsonb_build_object('id',s.id,'emoji',s.emoji,'sort',s.sort,'key',s.s3_key)
        ORDER BY s.sort,s.id) FILTER (WHERE s.id IS NOT NULL),'[]') AS stickers
        FROM chat_sticker_packs p LEFT JOIN chat_user_sticker_packs u ON u.pack_id=p.id AND u.account_id=$1
        LEFT JOIN chat_stickers s ON s.pack_id=p.id AND s.deleted_at IS NULL WHERE p.deleted_at IS NULL AND ($2 OR p.active)
        GROUP BY p.id,u.account_id,u.sort ORDER BY u.sort NULLS LAST,p.title,p.id) row").bind(user).bind(admin).fetch_all(&app.db).await?;
    for pack in &mut packs {
        let pack_id = pack["id"].as_str().ok_or(INTERNAL)?;
        let cover = pack["cover_key"]
            .as_str()
            .map(|key| image_url(app, pack_id, key, user))
            .transpose()?;
        pack.as_object_mut().ok_or(INTERNAL)?.remove("cover_key");
        pack["cover"] = json!(cover);
        for sticker in pack["stickers"].as_array_mut().ok_or(INTERNAL)? {
            let fields = sticker.as_object_mut().ok_or(INTERNAL)?;
            let key = fields.remove("key").ok_or(INTERNAL)?;
            let url = image_url(
                app,
                fields["id"].as_str().ok_or(INTERNAL)?,
                key.as_str().ok_or(INTERNAL)?,
                user,
            )?;
            fields.insert("url".to_owned(), json!(url));
        }
    }
    Ok(json!(packs))
}

pub async fn my_pack(app: &State, user: &str, raw: &Value, add: bool) -> Result {
    let id = text(raw, 200, false)?;
    let mut tx = app.db.begin().await?;
    if add {
        sqlx::query_scalar::<_,i32>("SELECT 1 FROM chat_sticker_packs WHERE id=$1 AND active AND deleted_at IS NULL FOR SHARE")
            .bind(id).fetch_optional(&mut *tx).await?.ok_or(INVALID)?;
        sqlx::query("INSERT INTO chat_user_sticker_packs(account_id,pack_id) VALUES($1,$2) ON CONFLICT DO NOTHING")
            .bind(user).bind(id).execute(&mut *tx).await?;
    } else {
        sqlx::query("DELETE FROM chat_user_sticker_packs WHERE account_id=$1 AND pack_id=$2")
            .bind(user)
            .bind(id)
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;
    Ok(json!({"ok":true}))
}

pub async fn pack(
    app: &State,
    user: &str,
    id: Option<&str>,
    input: &Value,
    remove: bool,
) -> Result {
    let title = if id.is_none() || input.get("title").is_some() {
        Some(text(&input["title"], 120, false)?)
    } else {
        None
    };
    let desc = input
        .get("description")
        .map(|v| text(v, 512, true))
        .transpose()?;
    let active = input
        .get("active")
        .map(|v| v.as_bool().ok_or(INVALID))
        .transpose()?;
    let id = if let Some(id) = id {
        sqlx::query_scalar("UPDATE chat_sticker_packs SET title=COALESCE($2,title),description=COALESCE($3,description),
            active=CASE WHEN $5 THEN false ELSE COALESCE($4,active) END,deleted_at=CASE WHEN $5 THEN now() ELSE deleted_at END
            WHERE id=$1 AND deleted_at IS NULL RETURNING id")
            .bind(id).bind(title).bind(desc).bind(active).bind(remove).fetch_optional(&app.db).await?.ok_or(MISSING)?
    } else {
        sqlx::query_scalar::<_,String>("INSERT INTO chat_sticker_packs(id,title,description,created_by,active) VALUES($1,$2,$3,$4,$5) RETURNING id")
            .bind(crate::core::id()).bind(title).bind(desc.unwrap_or_default()).bind(user).bind(active.unwrap_or(true)).fetch_one(&app.db).await?
    };
    Ok(json!({"id":id}))
}

pub async fn manage(app: &State, id: &str, input: &Value, remove: bool) -> Result {
    let emoji = input
        .get("emoji")
        .map(|v| reactions::emoji(v, 64))
        .transpose()?;
    let sort = input
        .get("sort")
        .filter(|v| !v.is_null())
        .map(|v| {
            v.as_f64()
                .filter(|n| (0.0..=f64::from(i32::MAX)).contains(n) && n.fract() == 0.0)
                .map(|n| n as i32)
                .ok_or(INVALID)
        })
        .transpose()?;
    let changed = sqlx::query(
        "UPDATE chat_stickers SET emoji=COALESCE($2,emoji),sort=COALESCE($3,sort),
        deleted_at=CASE WHEN $4 THEN now() ELSE deleted_at END WHERE id=$1 AND deleted_at IS NULL",
    )
    .bind(id)
    .bind(emoji)
    .bind(sort)
    .bind(remove)
    .execute(&app.db)
    .await?;
    if changed.rows_affected() == 0 {
        return Err(MISSING);
    }
    Ok(json!({"ok":true}))
}

async fn insert_upload(
    db: &mut PgConnection,
    pack: &str,
    id: &str,
    key: &str,
    emoji: Option<&str>,
    sort: i32,
) -> Result<()> {
    if let Some(emoji) = emoji {
        sqlx::query(
            "INSERT INTO chat_stickers(id,pack_id,s3_key,emoji,sort) VALUES($1,$2,$3,$4,$5)",
        )
        .bind(id)
        .bind(pack)
        .bind(key)
        .bind(emoji)
        .bind(sort.saturating_add(1))
        .execute(db)
        .await?;
    } else {
        sqlx::query("UPDATE chat_sticker_packs SET cover_key=$2 WHERE id=$1")
            .bind(pack)
            .bind(key)
            .execute(db)
            .await?;
    }
    Ok(())
}

pub async fn upload(
    app: &State,
    pack: &str,
    file: files::Upload,
    raw: &Value,
    cover: bool,
) -> Result {
    let ext = image(&tokio::fs::read(file.file.path()).await?)?;
    let emoji = if cover {
        None
    } else {
        Some(reactions::emoji(raw, 64).map_err(|_| ChatError("CHAT_STICKER_EMOJI_INVALID", 400))?)
    };
    let id = if cover { pack.to_owned() } else { id() };
    let key = format!("chat/stickers/{pack}/{}.{ext}", crate::core::id());
    let mut tx = app.db.begin().await?;
    let previous: Option<String> = sqlx::query_scalar(
        "SELECT cover_key FROM chat_sticker_packs WHERE id=$1 AND deleted_at IS NULL FOR UPDATE",
    )
    .bind(pack)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(MISSING)?;
    let (count,sort): (i64,i32) = sqlx::query_as("SELECT count(*),coalesce(max(sort),0) FROM chat_stickers WHERE pack_id=$1 AND deleted_at IS NULL")
        .bind(pack).fetch_one(&mut *tx).await?;
    if !cover && count >= 120 {
        return Err(ChatError("CHAT_STICKER_PACK_FULL", 400));
    }
    let result: Result<()> = async {
        app.storage
            .put(&key, file.file.path(), &format!("image/{ext}"))
            .await?;
        insert_upload(&mut tx, pack, &id, &key, emoji, sort).await?;
        tx.commit().await?;
        Ok(())
    }
    .await;
    if let Err(error) = result {
        let _ = app.storage.delete(&key).await;
        return Err(error);
    }
    if cover && let Some(previous) = previous {
        let _ = app.storage.delete(&previous).await;
    }
    Ok(json!({"id":id}))
}
