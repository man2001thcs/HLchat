use crate::core::{INTERNAL, Result};
use aes_gcm::{
    Aes256Gcm, KeyInit, Nonce,
    aead::{Aead, Payload},
};
use base64::{
    Engine,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use hmac::{Hmac, Mac};
use serde_json::Value;
use sha2::Sha256;
use std::{
    borrow::Cow,
    collections::{HashMap, HashSet},
    fmt::Write,
};
use unicode_normalization::UnicodeNormalization;

pub const BODY: &str = "chat_messages.body";
pub const FILE_NAME: &str = "chat_attachments.file_name";
pub const QUESTION: &str = "chat_polls.question";
pub const OPTIONS: &str = "chat_polls.options";
pub const BOT_PAYLOAD: &str = "chat_bot_updates.payload";
pub const UNREADABLE: &str = "[không giải mã được]";

pub enum OptionWrite {
    New,
    Backfill,
    Reencrypt,
}

pub struct KeyRing {
    active: String,
    keys: HashMap<String, [u8; 32]>,
    blind: [u8; 32],
}

fn decode_key(value: &str) -> Option<[u8; 32]> {
    STANDARD.decode(value).ok()?.try_into().ok()
}

impl KeyRing {
    pub fn load(
        data: Option<&str>,
        blind: Option<&str>,
        production: bool,
    ) -> std::result::Result<Self, &'static str> {
        let mut keys = HashMap::new();
        let mut active = None;
        if let Some(data) = data {
            for pair in data.split(',') {
                let invalid = "CHAT_DATA_KEYS invalid";
                let (id, key) = pair.trim().split_once(':').ok_or(invalid)?;
                if id.is_empty()
                    || id.len() > 32
                    || !id
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
                {
                    return Err(invalid);
                }
                let key = decode_key(key).ok_or(invalid)?;
                if keys.insert(id.to_owned(), key).is_some() {
                    return Err(invalid);
                }
                active.get_or_insert_with(|| id.to_owned());
            }
        } else if production {
            return Err("CHAT_DATA_KEYS missing");
        } else {
            tracing::warn!("CHAT_DATA_KEYS missing, using a temporary data key");
            keys.insert("1".to_owned(), rand::random());
            active = Some("1".to_owned());
        }
        let blind = match blind {
            Some(key) => decode_key(key).ok_or("CHAT_BLIND_KEY invalid")?,
            None if production => return Err("CHAT_BLIND_KEY missing"),
            None => {
                tracing::warn!("CHAT_BLIND_KEY missing, using a temporary blind index key");
                rand::random()
            }
        };
        Ok(Self {
            active: active.ok_or("CHAT_DATA_KEYS invalid")?,
            keys,
            blind,
        })
    }

    pub fn ready(&self) -> bool {
        self.keys.contains_key(&self.active)
    }

    pub fn active_key(&self) -> (&str, &[u8; 32]) {
        (&self.active, &self.keys[&self.active])
    }

    pub fn key(&self, id: &str) -> Result<&[u8; 32]> {
        self.keys.get(id).ok_or(INTERNAL)
    }

    pub fn encrypt(&self, aad: &str, text: &str) -> Result<String> {
        let (id, key) = self.active_key();
        let nonce: [u8; 12] = rand::random();
        let ciphertext = Aes256Gcm::new(key.into())
            .encrypt(
                Nonce::from_slice(&nonce),
                Payload {
                    msg: text.as_bytes(),
                    aad: aad.as_bytes(),
                },
            )
            .map_err(|_| INTERNAL)?;
        let mut bytes = nonce.to_vec();
        bytes.extend(ciphertext);
        Ok(format!("enc:v{id}:{}", URL_SAFE_NO_PAD.encode(bytes)))
    }

    pub fn decrypt<'a>(&self, aad: &str, text: &'a str) -> Result<Cow<'a, str>> {
        let Some(value) = text.strip_prefix("enc:v") else {
            return Ok(Cow::Borrowed(text));
        };
        let (id, encoded) = value.split_once(':').ok_or(INTERNAL)?;
        let bytes = URL_SAFE_NO_PAD.decode(encoded).map_err(|_| INTERNAL)?;
        if bytes.len() < 28 {
            return Err(INTERNAL);
        }
        let (nonce, ciphertext) = bytes.split_at(12);
        let plaintext = Aes256Gcm::new(self.key(id)?.into())
            .decrypt(
                Nonce::from_slice(nonce),
                Payload {
                    msg: ciphertext,
                    aad: aad.as_bytes(),
                },
            )
            .map_err(|_| INTERNAL)?;
        String::from_utf8(plaintext)
            .map(Cow::Owned)
            .map_err(|_| INTERNAL)
    }

    pub fn readable<'a>(&self, aad: &str, text: &'a str, id: Option<&Value>) -> Cow<'a, str> {
        self.decrypt(aad, text).unwrap_or_else(|_| {
            tracing::warn!(column = aad, row_id = ?id, "stored chat data could not be decrypted");
            Cow::Borrowed(UNREADABLE)
        })
    }

    pub fn decrypt_json(&self, mut value: Value) -> Value {
        self.visit_json(&mut value, "", None, false);
        value
    }

    pub fn decrypt_bot_payload(&self, mut value: Value) -> Value {
        self.visit_json(&mut value, "", None, true);
        value
    }

    fn visit_json(&self, value: &mut Value, aad: &'static str, id: Option<&Value>, bot: bool) {
        match value {
            Value::String(text) if text.starts_with("enc:v") => {
                *text = self.readable(aad, text, id).into_owned();
            }
            Value::Array(items) => {
                for item in items {
                    self.visit_json(item, aad, id, bot);
                }
            }
            Value::Object(fields) => {
                let row_id = fields
                    .get("id")
                    .or_else(|| fields.get("update_id"))
                    .filter(|id| {
                        id.as_i64().is_some()
                            || id
                                .as_str()
                                .is_some_and(|id| uuid::Uuid::parse_str(id).is_ok())
                    })
                    .cloned();
                let id = row_id.as_ref().or(id);
                for (key, item) in fields {
                    let column = match (bot, key.as_str()) {
                        (
                            true,
                            "text" | "caption" | "question" | "options" | "file_name" | "data",
                        ) => BOT_PAYLOAD,
                        (_, "body" | "text") => BODY,
                        (_, "file_name") => FILE_NAME,
                        (_, "question") => QUESTION,
                        (_, "options") => OPTIONS,
                        _ => "",
                    };
                    self.visit_json(item, column, id, bot);
                }
            }
            _ => {}
        }
    }

    pub fn encode_options(&self, options: &Value, mode: OptionWrite) -> Result<Value> {
        let encrypted = options
            .as_array()
            .ok_or(INTERNAL)?
            .iter()
            .map(|value| {
                let value = value.as_str().ok_or(INTERNAL)?;
                match mode {
                    OptionWrite::New => self.encrypt(OPTIONS, value),
                    OptionWrite::Backfill if value.starts_with("enc:v") => {
                        self.decrypt(OPTIONS, value)?;
                        Ok(value.to_owned())
                    }
                    OptionWrite::Backfill => self.encrypt(OPTIONS, value),
                    OptionWrite::Reencrypt => self.encrypt(OPTIONS, &self.decrypt(OPTIONS, value)?),
                }
            })
            .collect::<Result<Vec<_>>>()?;
        Ok(serde_json::json!(encrypted))
    }

    fn token(&self, domain: &str, word: &str) -> String {
        let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(&self.blind).expect("valid HMAC key");
        mac.update(domain.as_bytes());
        mac.update(word.as_bytes());
        // Tiền tố chữ "x": parser 'simple' của PostgreSQL tách token bắt đầu bằng số (vd "078e488…" thành số mũ) → luôn bắt đầu bằng chữ.
        let mut hex = String::with_capacity(21);
        hex.push('x');
        for byte in &mac.finalize().into_bytes()[..10] {
            write!(hex, "{byte:02x}").expect("write to String");
        }
        hex
    }

    fn tokens(&self, texts: impl IntoIterator<Item = impl AsRef<str>>) -> HashSet<String> {
        let mut tokens = HashSet::new();
        for text in texts {
            let folded = fold(text.as_ref());
            for word in words(&folded) {
                tokens.insert(self.token("w:", word));
                for (count, (start, ch)) in word.char_indices().take(12).enumerate() {
                    if count >= 1 {
                        tokens.insert(self.token("p:", &word[..start + ch.len_utf8()]));
                    }
                }
            }
        }
        tokens
    }

    pub fn vector(&self, body: &str, names: &[String]) -> String {
        let mut tokens: Vec<_> = self
            .tokens(std::iter::once(body).chain(names.iter().map(String::as_str)))
            .into_iter()
            .collect();
        tokens.sort_unstable();
        tokens.join(" ")
    }

    pub fn query_tokens(&self, words: &[&str]) -> Vec<String> {
        words
            .iter()
            .filter(|word| word.chars().count() >= 2)
            .map(|word| {
                self.token(
                    if word.chars().count() <= 12 {
                        "p:"
                    } else {
                        "w:"
                    },
                    word,
                )
            })
            .collect()
    }

    pub fn matches(
        &self,
        query: &[String],
        texts: impl IntoIterator<Item = impl AsRef<str>>,
    ) -> bool {
        if query.is_empty() {
            return true;
        }
        let tokens = self.tokens(texts);
        query.iter().all(|token| tokens.contains(token))
    }
}

pub fn fold(value: &str) -> String {
    const FROM: &str = "àáảãạăằắẳẵặâầấẩẫậèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵđÀÁẢÃẠĂẰẮẲẴẶÂẦẤẨẪẬÈÉẺẼẸÊỀẾỂỄỆÌÍỈĨỊÒÓỎÕỌÔỒỐỔỖỘƠỜỚỞỠỢÙÚỦŨỤƯỪỨỬỮỰỲÝỶỸỴĐ";
    const TO: &str = "aaaaaaaaaaaaaaaaaeeeeeeeeeeeiiiiiooooooooooooooooouuuuuuuuuuuyyyyydaaaaaaaaaaaaaaaaaeeeeeeeeeeeiiiiiooooooooooooooooouuuuuuuuuuuyyyyyd";
    static TABLE: std::sync::LazyLock<HashMap<char, char>> =
        std::sync::LazyLock::new(|| FROM.chars().zip(TO.chars()).collect());
    value
        .nfc()
        .flat_map(char::to_lowercase)
        .map(|ch| TABLE.get(&ch).copied().unwrap_or(ch))
        .collect()
}

pub fn words(text: &str) -> impl Iterator<Item = &str> {
    use unicode_general_category::{GeneralCategory::*, get_general_category};
    text.split(|ch| {
        !matches!(
            get_general_category(ch),
            UppercaseLetter
                | LowercaseLetter
                | TitlecaseLetter
                | ModifierLetter
                | OtherLetter
                | DecimalNumber
                | LetterNumber
                | OtherNumber
        )
    })
    .filter(|word| !word.is_empty())
}

// Single-letter prefixes are permitted only by the search filter rules.
pub fn matches_short(prefixes: &[&str], body: &str, names: &[String]) -> bool {
    if prefixes.is_empty() {
        return true;
    }
    let initials: HashSet<_> = std::iter::once(body)
        .chain(names.iter().map(String::as_str))
        .flat_map(|text| {
            words(&fold(text))
                .filter_map(|word| word.chars().next())
                .collect::<Vec<_>>()
        })
        .collect();
    prefixes.iter().all(|prefix| {
        prefix
            .chars()
            .next()
            .is_some_and(|ch| initials.contains(&ch))
    })
}

pub fn has_link(body: &str) -> bool {
    static LINK: std::sync::LazyLock<regex::Regex> =
        std::sync::LazyLock::new(|| regex::Regex::new("(?i-u)https?://").expect("HTTP scheme"));
    LINK.is_match(body)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn encrypt_rotate_and_reject_invalid_data() {
        let k1 = STANDARD.encode([1; 32]);
        let k2 = STANDARD.encode([2; 32]);
        let old = KeyRing::load(Some(&format!("1:{k1}")), Some(&k1), true).unwrap();
        let rotated = KeyRing::load(Some(&format!("2:{k2},1:{k1}")), Some(&k1), true).unwrap();
        let ciphertext = old.encrypt(BODY, "Báo cáo").unwrap();
        assert!(ciphertext.starts_with("enc:v1:"));
        assert_eq!(rotated.decrypt(BODY, &ciphertext).unwrap(), "Báo cáo");
        assert!(rotated.decrypt(FILE_NAME, &ciphertext).is_err());
        assert!(rotated.decrypt(BODY, "enc:v2:!!!").is_err());
        assert!(rotated.decrypt(BODY, "enc:v2:AA").is_err());
        assert!(rotated.encrypt(BODY, "").unwrap().starts_with("enc:v2:"));
        assert!(KeyRing::load(None, Some(&k1), true).is_err());
        assert!(KeyRing::load(Some(&format!("1:{k1}")), None, true).is_err());
    }

    #[test]
    fn decrypts_nested_json_with_column_aad() {
        use serde_json::json;
        let keys = KeyRing::load(None, None, false).unwrap();
        let body = keys.encrypt(BODY, "enc:v literal content").unwrap();
        let file_name = keys.encrypt(FILE_NAME, "Báo cáo.pdf").unwrap();
        let option = keys.encrypt(OPTIONS, "Có").unwrap();
        let row = keys.decrypt_json(json!({
            "messages":[{"body":body,"attachments":[{"file_name":file_name}],"poll":{"options":[option]}}],
            "wrong_column":{"file_name":body},
            "unreadable":"enc:vmissing:AA",
        }));
        assert_eq!(row["messages"][0]["body"], "enc:v literal content");
        assert_eq!(
            row["messages"][0]["attachments"][0]["file_name"],
            "Báo cáo.pdf"
        );
        assert_eq!(row["messages"][0]["poll"]["options"][0], "Có");
        assert_eq!(row["wrong_column"]["file_name"], UNREADABLE);
        assert_eq!(row["unreadable"], UNREADABLE);
        let text = keys.encrypt(BOT_PAYLOAD, "Bot caption").unwrap();
        let update = keys.decrypt_bot_payload(json!([{"update_id":1,"message":{"caption":text}}]));
        assert_eq!(update[0]["message"]["caption"], "Bot caption");
    }

    #[test]
    fn vietnamese_fold_and_blind_terms() {
        let keys = KeyRing::load(None, None, false).unwrap();
        assert_eq!(
            fold("LỆNH Đa\u{0306}\u{0323}ng, BÁO CÁO 11"),
            "lenh dang, bao cao 11"
        );
        assert_eq!(fold("Ơ Ỡ Ợ Ư Ữ Ự Ỳ Ỹ Ỵ"), "o o o u u u y y y");
        assert!(keys.matches(&keys.query_tokens(&["bao", "ca"]), ["Báo cáo.xlsx"]));
        assert!(!keys.matches(&keys.query_tokens(&["ao"]), ["Báo cáo.xlsx"]));
        assert!(keys.matches(&keys.query_tokens(&["abcdefghijklm"]), ["abcdefghijklm"]));
        assert!(!keys.matches(&keys.query_tokens(&["abcdefghijklm"]), ["abcdefghijklmn"]));
    }
}
