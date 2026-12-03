use axum::{
    Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use unicode_general_category::{GeneralCategory, get_general_category};
use unicode_normalization::UnicodeNormalization;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ChatError(pub &'static str, pub u16);
pub type Result<T = Value> = std::result::Result<T, ChatError>;
pub const INVALID: ChatError = ChatError("CHAT_INVALID", 400);
pub const AUTH: ChatError = ChatError("CHAT_AUTH_INVALID", 401);
pub const MEMBER: ChatError = ChatError("CHAT_NOT_MEMBER", 403);
pub const MISSING: ChatError = ChatError("CHAT_NOT_FOUND", 404);
pub const EXPIRED: ChatError = ChatError("CHAT_EDIT_EXPIRED", 403);
pub const RATE: ChatError = ChatError("CHAT_RATE_LIMIT", 429);
pub const INTERNAL: ChatError = ChatError("CHAT_ERROR", 500);

impl IntoResponse for ChatError {
    fn into_response(self) -> Response {
        let mut body = json!({"code": self.0});
        if self.0 == "CHAT_CAPTCHA_REQUIRED" {
            body["siteKey"] =
                json!(crate::config::read("CHAT_TURNSTILE_SITE_KEY").unwrap_or_default());
        }
        (
            StatusCode::from_u16(self.1).expect("HTTP error status"),
            Json(body),
        )
            .into_response()
    }
}
impl From<sqlx::Error> for ChatError {
    fn from(error: sqlx::Error) -> Self {
        tracing::warn!(
            sqlstate = error.as_database_error().and_then(|e| e.code()).as_deref(),
            "database operation failed"
        );
        INTERNAL
    }
}
impl From<std::io::Error> for ChatError {
    fn from(_: std::io::Error) -> Self {
        INTERNAL
    }
}

pub fn id() -> String {
    uuid::Uuid::new_v4().to_string()
}
pub fn text(value: &Value, limit: usize, empty: bool) -> Result<&str> {
    value
        .as_str()
        .filter(|s| {
            !s.contains('\0') && s.chars().count() <= limit && (empty || !s.trim().is_empty())
        })
        .ok_or(INVALID)
}
pub fn seq(value: &Value) -> Result<i64> {
    if let Some(s) = value.as_str() {
        return parse_seq(s);
    }
    value
        .as_i64()
        .filter(|n| (0..=9_007_199_254_740_991).contains(n))
        .ok_or(INVALID)
}
pub fn parse_seq(s: &str) -> Result<i64> {
    if s.len() > 19 || !s.bytes().all(|b| b.is_ascii_digit()) {
        return Err(INVALID);
    }
    s.parse().map_err(|_| INVALID)
}
pub fn normalized(s: &str) -> String {
    s.nfd()
        .filter(|c| {
            !matches!(
                get_general_category(*c),
                GeneralCategory::NonspacingMark
                    | GeneralCategory::SpacingMark
                    | GeneralCategory::EnclosingMark
            )
        })
        .map(|c| if matches!(c, 'đ' | 'Đ') { 'd' } else { c })
        .collect::<String>()
        .to_lowercase()
}
pub fn format_message(mut row: Value) -> Value {
    if !row["recalled_at"].is_null() {
        row["body"] = json!("Tin nhắn đã bị thu hồi");
        row["erp_link"] = Value::Null;
        row["reply_to_id"] = Value::Null;
        row["attachments"] = json!([]);
    }
    row
}
