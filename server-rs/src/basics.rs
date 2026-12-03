use crate::{State, core::*, files, realtime};
use serde_json::{Value, json};

pub async fn channels(app: &State, user: &str) -> Result {
    let rows: Vec<Value> = sqlx::query_scalar("SELECT jsonb_build_object('id',c.id,'title',c.title,'joined',EXISTS(
        SELECT 1 FROM chat_members m WHERE m.user_id=$1 AND m.conversation_id=c.id AND m.left_at IS NULL))
        FROM chat_conversations c WHERE c.kind='channel' ORDER BY c.title,c.id").bind(user).fetch_all(&app.db).await?;
    Ok(json!({"channels":rows}))
}

pub async fn join(app: &State, user: &str, id: &str) -> Result {
    let mut tx = app.db.begin().await?;
    let seq: i64 = sqlx::query_scalar(
        "SELECT max_seq FROM chat_conversations WHERE id=$1 AND kind='channel' FOR UPDATE",
    )
    .bind(id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(MISSING)?;
    sqlx::query("INSERT INTO chat_members(conversation_id,user_id,last_read_seq) VALUES($1,$2,$3)
        ON CONFLICT(conversation_id,user_id) DO UPDATE SET left_at=NULL,last_read_seq=EXCLUDED.last_read_seq
        WHERE chat_members.left_at IS NOT NULL").bind(id).bind(user).bind(seq).execute(&mut *tx).await?;
    tx.commit().await?;
    realtime::signal(app, json!({"type":"chat","conv":id}), vec![user.to_owned()]);
    Ok(json!({"id":id}))
}

pub async fn privacy(app: &State, user: &str, patch: Option<&Value>) -> Result {
    let changes = patch.cloned().unwrap_or_else(|| json!({}));
    let entries = changes.as_object().ok_or(INVALID)?;
    if !entries.iter().all(|(key, value)| match key.as_str() {
        "last_seen" | "calls" => matches!(value.as_str(), Some("everyone" | "nobody")),
        "show_phone" | "push_preview" => value.is_boolean(),
        _ => false,
    }) {
        return Err(INVALID);
    }
    let current: Value = if patch.is_some() {
        sqlx::query_scalar(
            "UPDATE chat_accounts SET privacy=privacy || $2 WHERE id=$1 RETURNING privacy",
        )
        .bind(user)
        .bind(changes)
        .fetch_one(&app.db)
        .await?
    } else {
        sqlx::query_scalar("SELECT privacy FROM chat_accounts WHERE id=$1")
            .bind(user)
            .fetch_one(&app.db)
            .await?
    };
    let mut result =
        json!({"last_seen":"everyone","calls":"everyone","show_phone":false,"push_preview":false});
    if let Value::Object(current) = current {
        result.as_object_mut().ok_or(INTERNAL)?.extend(current);
    }
    Ok(result)
}

pub async fn blocks(app: &State, user: &str) -> Result {
    let rows: Vec<Value> = sqlx::query_scalar(
        "SELECT jsonb_build_object('id',a.id,'name',a.display_name) FROM chat_blocks b
        JOIN chat_accounts a ON a.id=b.blocked_id WHERE b.account_id=$1 ORDER BY a.display_name",
    )
    .bind(user)
    .fetch_all(&app.db)
    .await?;
    Ok(json!({"users":rows}))
}

pub async fn block(app: &State, user: &str, peer: &str, add: bool) -> Result {
    if user == peer {
        return Err(INVALID);
    }
    if add {
        let count = sqlx::query(
            "INSERT INTO chat_blocks(account_id,blocked_id) SELECT $1,id FROM chat_accounts
            WHERE id=$2 AND NOT is_bot ON CONFLICT DO NOTHING",
        )
        .bind(user)
        .bind(peer)
        .execute(&app.db)
        .await?
        .rows_affected();
        if count == 0
            && !sqlx::query_scalar::<_, bool>(
                "SELECT EXISTS(SELECT 1 FROM chat_blocks WHERE account_id=$1 AND blocked_id=$2)",
            )
            .bind(user)
            .bind(peer)
            .fetch_one(&app.db)
            .await?
        {
            return Err(MISSING);
        }
    } else {
        sqlx::query("DELETE FROM chat_blocks WHERE account_id=$1 AND blocked_id=$2")
            .bind(user)
            .bind(peer)
            .execute(&app.db)
            .await?;
    }
    Ok(json!({"ok":true}))
}

pub async fn person(app: &State, user: &str, peer: &str) -> Result {
    let mut person: Value = sqlx::query_scalar("SELECT to_jsonb(p) FROM (SELECT a.id,a.display_name AS name,a.department_name AS department,a.avatar_key AS avatar,a.profile_source,a.job_title,
        CASE WHEN a.privacy->'show_phone'='true'::jsonb AND a.phone_verified_at IS NOT NULL THEN a.phone END AS phone,
        COALESCE(a.privacy->>'last_seen','everyone')<>'nobody' AND COALESCE(me.privacy->>'last_seen','everyone')<>'nobody'
          AND NOT b.mutual AS presence_visible, a.last_seen_at,
        EXISTS(SELECT 1 FROM chat_blocks b WHERE b.account_id=$1 AND b.blocked_id=a.id) AS blocked,
        NOT b.mutual AND COALESCE(a.privacy->>'calls','everyone')<>'nobody' AS callable
        FROM chat_accounts a CROSS JOIN chat_accounts me CROSS JOIN LATERAL (
          SELECT EXISTS(SELECT 1 FROM chat_blocks WHERE (account_id=$1 AND blocked_id=$2) OR (account_id=$2 AND blocked_id=$1)) AS mutual
        ) b WHERE a.id=$2 AND me.id=$1 AND NOT a.is_bot AND a.status='active') p")
        .bind(user).bind(peer).fetch_optional(&app.db).await?.ok_or(MISSING)?;
    person["avatar"] = json!(files::directory_avatar(app, person["avatar"].as_str()).await);
    let fields = person.as_object_mut().ok_or(INTERNAL)?;
    if fields.remove("presence_visible") == Some(json!(true)) {
        fields.insert(
            "online".to_owned(),
            json!(realtime::online(app, peer).await),
        );
    } else {
        fields.remove("last_seen_at");
    }
    Ok(person)
}
