use crate::{State, core::*, db, service};
use serde_json::{Value, json};
use sqlx::PgConnection;
use std::collections::{HashMap, HashSet};

pub struct Poll<'a> {
    question: &'a str,
    options: Vec<&'a str>,
    anonymous: bool,
    multiple: bool,
}

impl<'a> Poll<'a> {
    pub fn parse(input: &'a Value) -> Result<Self> {
        let options = input["options"]
            .as_array()
            .filter(|options| (2..=10).contains(&options.len()))
            .ok_or(INVALID)?;
        let options: Vec<_> = options
            .iter()
            .map(|option| text(option, 100, false).map(str::trim))
            .collect::<Result<_>>()?;
        if options.iter().collect::<HashSet<_>>().len() != options.len() {
            return Err(INVALID);
        }
        Ok(Self {
            question: text(&input["question"], 300, false)?.trim(),
            options,
            anonymous: input["anonymous"].as_bool().ok_or(INVALID)?,
            multiple: input["multiple"].as_bool().ok_or(INVALID)?,
        })
    }

    pub async fn insert(
        &self,
        keys: &crate::crypto_store::KeyRing,
        db: &mut PgConnection,
        id: &str,
    ) -> Result<()> {
        sqlx::query("INSERT INTO chat_polls(message_id,question,options,anonymous,multiple) VALUES($1,$2,$3,$4,$5)")
            .bind(id).bind(keys.encrypt(crate::crypto_store::QUESTION, self.question)?).bind(keys.encode_options(&json!(self.options), crate::crypto_store::OptionWrite::New)?).bind(self.anonymous).bind(self.multiple).execute(db).await?;
        Ok(())
    }
}

pub async fn attach(db: &mut PgConnection, user: &str, messages: &mut [Value]) -> Result<()> {
    let ids: Vec<_> = messages
        .iter()
        .filter(|m| m["kind"] == "poll" && m["recalled_at"].is_null())
        .filter_map(|m| m["id"].as_str())
        .collect();
    if ids.is_empty() {
        return Ok(());
    }
    let rows: Vec<(String,Value)> = sqlx::query_as("SELECT p.message_id,to_jsonb(p) || jsonb_build_object('results',
        (SELECT COALESCE(jsonb_agg(jsonb_build_object('index',v.option_index,'count',v.count,'mine',v.mine) ||
          CASE WHEN p.anonymous THEN '{}'::jsonb ELSE jsonb_build_object('voters',v.voters) END ORDER BY v.option_index),'[]'::jsonb)
         FROM (SELECT option_index,count(*)::int AS count,bool_or(account_id=$2) AS mine,
             CASE WHEN NOT p.anonymous THEN array_agg(account_id ORDER BY account_id) END AS voters
             FROM chat_poll_votes WHERE message_id=p.message_id GROUP BY option_index) v))
        FROM chat_polls p WHERE p.message_id=ANY($1::text[])")
        .bind(ids).bind(user).fetch_all(db).await?;
    let mut polls: HashMap<_, _> = rows.into_iter().collect();
    for message in messages {
        if let Some(poll) = message["id"].as_str().and_then(|id| polls.remove(id)) {
            message["poll"] = poll;
        }
    }
    Ok(())
}

pub async fn mutate(app: &State, user: &str, id: &str, input: &Value) -> Result {
    let mut tx = app.db.begin().await?;
    let conv: String = sqlx::query_scalar("SELECT conversation_id FROM chat_messages WHERE id=$1")
        .bind(id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(MISSING)?;
    let (_, member) = db::conversation(&mut tx, &conv, user).await?;
    let poll: Value = sqlx::query_scalar("SELECT to_jsonb(p) || jsonb_build_object('sender_id',m.sender_id)
        FROM chat_polls p JOIN chat_messages m ON m.id=p.message_id WHERE p.message_id=$1 AND m.recalled_at IS NULL
        AND NOT EXISTS(SELECT 1 FROM chat_hidden_messages WHERE account_id=$2 AND message_id=p.message_id) FOR UPDATE OF p")
        .bind(id).bind(user).fetch_optional(&mut *tx).await?.ok_or(MISSING)?;
    if input["close"] == true {
        if poll["sender_id"] != user && member["role"] != "admin" {
            return Err(MEMBER);
        }
        sqlx::query(
            "UPDATE chat_polls SET closed_at=COALESCE(closed_at,now()) WHERE message_id=$1",
        )
        .bind(id)
        .execute(&mut *tx)
        .await?;
    } else {
        let options = poll["options"].as_array().ok_or(INTERNAL)?.len();
        let max = if poll["multiple"] == true { options } else { 1 };
        let choices = input["choices"]
            .as_array()
            .filter(|choices| choices.len() <= max && poll["closed_at"].is_null())
            .ok_or(INVALID)?;
        let choices: HashSet<i32> = choices
            .iter()
            .map(|choice| {
                choice
                    .as_f64()
                    .filter(|n| *n >= 0.0 && *n < (options as f64) && n.fract() == 0.0)
                    .map(|n| n as i32)
                    .ok_or(INVALID)
            })
            .collect::<Result<_>>()?;
        sqlx::query("DELETE FROM chat_poll_votes WHERE message_id=$1 AND account_id=$2")
            .bind(id)
            .bind(user)
            .execute(&mut *tx)
            .await?;
        sqlx::query("INSERT INTO chat_poll_votes(message_id,account_id,option_index) SELECT $1,$2,idx FROM unnest($3::int[]) AS idx")
            .bind(id).bind(user).bind(choices.into_iter().collect::<Vec<_>>()).execute(&mut *tx).await?;
    }
    tx.commit().await?;
    service::notify(app, &conv, "chat").await;
    service::get_message(app, user, id).await
}
