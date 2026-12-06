use crate::routes::oauth::AppState;
use axum::{
    extract::State,
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use chrono::Utc;
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};

pub const DEFAULT_WINDOW_MS: u64 = 900_000;
pub const DEFAULT_MAX_REQUESTS: u64 = 100;
pub const DEFAULT_AUTH_MAX_REQUESTS: u64 = 10;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RateLimitSettings {
    pub window_ms: u64,
    pub max: u64,
    pub auth_max: u64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveRateLimitPayload {
    pub window_ms: u64,
    pub max: u64,
    pub auth_max: u64,
}

fn read_u64_setting(conn: &Connection, key: &str, default: u64) -> u64 {
    conn.query_row(
        "SELECT value FROM system_settings WHERE key = ?",
        [key],
        |row| row.get::<_, String>(0),
    )
    .ok()
    .and_then(|v| v.parse::<u64>().ok())
    .unwrap_or(default)
}

pub fn load_rate_limit_settings(conn: &Connection) -> RateLimitSettings {
    RateLimitSettings {
        window_ms: read_u64_setting(conn, "rate_limit_window_ms", DEFAULT_WINDOW_MS),
        max: read_u64_setting(conn, "rate_limit_max", DEFAULT_MAX_REQUESTS),
        auth_max: read_u64_setting(conn, "auth_rate_limit_max", DEFAULT_AUTH_MAX_REQUESTS),
    }
}

pub async fn get_rate_limit_settings(State(state): State<AppState>) -> Json<serde_json::Value> {
    let conn = state.db.lock();
    let settings = load_rate_limit_settings(&conn);
    Json(serde_json::json!({ "rateLimit": settings }))
}

pub async fn save_rate_limit_settings(
    State(state): State<AppState>,
    Json(payload): Json<SaveRateLimitPayload>,
) -> Response {
    if payload.window_ms < 1_000 || payload.max == 0 || payload.auth_max == 0 {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({
                "error": "windowMs must be at least 1000ms, and max / authMax must be greater than 0."
            })),
        )
            .into_response();
    }

    let now = Utc::now().to_rfc3339();
    let conn = state.db.lock();
    let entries = [
        ("rate_limit_window_ms", payload.window_ms.to_string()),
        ("rate_limit_max", payload.max.to_string()),
        ("auth_rate_limit_max", payload.auth_max.to_string()),
    ];

    for (key, value) in entries {
        if let Err(err) = conn.execute(
            "INSERT OR REPLACE INTO system_settings (key, value, updated_at) VALUES (?, ?, ?)",
            params![key, value, now],
        ) {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": format!("Failed to save setting {}: {}", key, err) })),
            )
                .into_response();
        }
    }

    let updated = load_rate_limit_settings(&conn);
    Json(serde_json::json!({ "success": true, "rateLimit": updated })).into_response()
}
