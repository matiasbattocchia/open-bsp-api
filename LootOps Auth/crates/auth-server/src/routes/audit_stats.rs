use super::auth::require_session_permission;
use crate::{
    models::{AuditLog, Session, SessionActivityDay, SystemStats},
    routes::oauth::AppState,
};
use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use chrono::Utc;
use rusqlite::params;

pub async fn get_stats_overview(State(state): State<AppState>) -> Json<SystemStats> {
    let conn = state.db.lock();

    let total_users: i64 = conn.query_row("SELECT COUNT(*) FROM users", [], |r| r.get(0)).unwrap_or(0);
    let active_users: i64 = conn.query_row("SELECT COUNT(*) FROM users WHERE is_active = 1 AND is_suspended = 0", [], |r| r.get(0)).unwrap_or(0);
    let total_applications: i64 = conn.query_row("SELECT COUNT(*) FROM applications", [], |r| r.get(0)).unwrap_or(0);
    let pending_invitations: i64 = conn.query_row("SELECT COUNT(*) FROM invitations WHERE status = 'pending'", [], |r| r.get(0)).unwrap_or(0);
    let active_sessions: i64 = conn.query_row("SELECT COUNT(*) FROM sessions WHERE expires_at > datetime('now')", [], |r| r.get(0)).unwrap_or(0);
    let security_events_24h: i64 = conn.query_row("SELECT COUNT(*) FROM audit_logs WHERE created_at > datetime('now', '-1 day')", [], |r| r.get(0)).unwrap_or(0);
    let session_activity = conn.prepare(
        "WITH RECURSIVE days(day) AS (
             SELECT date('now', '-6 days')
             UNION ALL SELECT date(day, '+1 day') FROM days WHERE day < date('now')
         ), counts AS (
             SELECT date(created_at) AS day, COUNT(*) AS count FROM sessions
             WHERE date(created_at) BETWEEN date('now', '-6 days') AND date('now')
             GROUP BY date(created_at)
         )
         SELECT days.day, COALESCE(counts.count, 0) FROM days
         LEFT JOIN counts USING (day) ORDER BY days.day",
    ).and_then(|mut stmt| {
        let rows = stmt.query_map([], |row| Ok(SessionActivityDay { date: row.get(0)?, count: row.get(1)? }))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()
    }).ok();

    Json(SystemStats {
        total_users,
        active_users,
        total_applications,
        pending_invitations,
        active_sessions,
        security_events_24h,
        session_activity,
    })
}

pub async fn list_audit_logs(State(state): State<AppState>) -> Json<serde_json::Value> {
    let conn = state.db.lock();
    let mut stmt = conn.prepare("SELECT id, user_id, user_email, action, resource, details, ip_address, user_agent, status, created_at FROM audit_logs ORDER BY created_at DESC LIMIT 100").unwrap();

    let logs: Vec<AuditLog> = stmt
        .query_map([], |row| {
            Ok(AuditLog {
                id: row.get(0)?,
                user_id: row.get(1)?,
                user_email: row.get(2)?,
                action: row.get(3)?,
                resource: row.get(4)?,
                details: row.get(5)?,
                ip_address: row.get(6)?,
                user_agent: row.get(7)?,
                status: row.get(8)?,
                created_at: chrono::DateTime::parse_from_rfc3339(&row.get::<_, String>(9)?).unwrap().with_timezone(&Utc),
            })
        })
        .unwrap()
        .flatten()
        .collect();

    Json(serde_json::json!({ "logs": logs }))
}

pub async fn list_sessions(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let conn = state.db.lock();
    if let Err(status) = require_session_permission(&conn, &headers, "sessions:read") {
        return status.into_response();
    }
    let mut stmt = conn.prepare(
        "SELECT s.id, s.user_id, u.email, s.ip_address, s.user_agent, s.expires_at, s.created_at
         FROM sessions s
         INNER JOIN users u ON s.user_id = u.id
         WHERE datetime(s.expires_at) > datetime('now')
         ORDER BY s.created_at DESC"
    ).unwrap();

    let sessions: Vec<Session> = stmt
        .query_map([], |row| {
            Ok(Session {
                id: row.get(0)?,
                user_id: row.get(1)?,
                email: row.get(2)?,
                ip_address: row.get(3)?,
                user_agent: row.get(4)?,
                expires_at: chrono::DateTime::parse_from_rfc3339(&row.get::<_, String>(5)?).unwrap().with_timezone(&Utc),
                created_at: chrono::DateTime::parse_from_rfc3339(&row.get::<_, String>(6)?).unwrap().with_timezone(&Utc),
                is_active: true,
            })
        })
        .unwrap()
        .flatten()
        .collect();

    Json(serde_json::json!({ "sessions": sessions })).into_response()
}

pub async fn revoke_session(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Response {
    let conn = state.db.lock();
    if let Err(status) = require_session_permission(&conn, &headers, "sessions:revoke") {
        return status.into_response();
    }
    match conn.execute("DELETE FROM sessions WHERE id = ?", params![id]) {
        Ok(0) => StatusCode::NOT_FOUND.into_response(),
        Ok(_) => Json(serde_json::json!({ "success": true, "message": "Session revoked" })).into_response(),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}
