use super::{auth::get_token_from_headers, oauth::AppState, users::{save_profile, UpdateProfilePayload}};
use crate::crypto::sha256_hash;
use axum::{extract::{Path, State}, http::{HeaderMap, StatusCode}, response::{IntoResponse, Response}, Json};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::json;

fn session_identity(conn: &Connection, headers: &HeaderMap) -> Result<(String, String), StatusCode> {
    let token = get_token_from_headers(headers).ok_or(StatusCode::UNAUTHORIZED)?;
    conn.query_row(
        "SELECT u.id, s.id FROM sessions s JOIN users u ON u.id = s.user_id
         WHERE s.token_hash = ? AND datetime(s.expires_at) > datetime('now')
           AND u.is_active = 1 AND u.is_suspended = 0",
        [sha256_hash(&token)], |row| Ok((row.get(0)?, row.get(1)?)),
    ).optional().map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?.ok_or(StatusCode::UNAUTHORIZED)
}

pub async fn update_profile(State(state): State<AppState>, headers: HeaderMap, Json(payload): Json<UpdateProfilePayload>) -> Response {
    let conn = state.db.lock();
    match session_identity(&conn, &headers) {
        Ok((user, _)) => save_profile(&conn, &user, payload),
        Err(status) => status.into_response(),
    }
}

pub async fn list_sessions(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let conn = state.db.lock();
    let (user, current) = match session_identity(&conn, &headers) {
        Ok(identity) => identity,
        Err(status) => return status.into_response(),
    };
    let rows = conn.prepare(
        "SELECT id, ip_address, created_at, expires_at, id = ?1 FROM sessions
         WHERE user_id = ?2 AND datetime(expires_at) > datetime('now') ORDER BY created_at DESC",
    ).and_then(|mut stmt| {
        let rows = stmt.query_map(params![current, user], |row| Ok(json!({
            "id": row.get::<_, String>(0)?, "ipAddress": row.get::<_, Option<String>>(1)?,
            "createdAt": row.get::<_, String>(2)?, "expiresAt": row.get::<_, String>(3)?,
            "current": row.get::<_, bool>(4)?,
        })))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()
    });
    match rows {
        Ok(sessions) => Json(json!({ "sessions": sessions })).into_response(),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

pub async fn revoke_session(State(state): State<AppState>, Path(id): Path<String>, headers: HeaderMap) -> Response {
    let conn = state.db.lock();
    let (user, current) = match session_identity(&conn, &headers) {
        Ok(identity) => identity,
        Err(status) => return status.into_response(),
    };
    match conn.execute("DELETE FROM sessions WHERE id = ? AND user_id = ? AND id != ?", params![id, user, current]) {
        Ok(1) => Json(json!({ "success": true })).into_response(),
        Ok(_) => StatusCode::NOT_FOUND.into_response(),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}
