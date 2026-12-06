use crate::{db::ALL_PERMISSIONS, routes::oauth::AppState};
use axum::{
    extract::{Path, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use chrono::Utc;
use rusqlite::params;
use serde::{Deserialize, Serialize};

#[derive(Debug, Serialize)]
pub struct RoleItem {
    pub id: String,
    pub name: String,
    pub description: Option<String>,
    pub is_system: bool,
    pub priority: i32,
    pub permissions: Vec<String>,
    pub user_count: i64,
}

#[derive(Debug, Deserialize)]
pub struct CreateRolePayload {
    pub name: String,
    pub description: Option<String>,
    pub permission_ids: Vec<String>,
}

#[derive(Debug, Deserialize)]
pub struct UpdateRolePayload {
    pub name: Option<String>,
    pub description: Option<String>,
    pub permission_ids: Option<Vec<String>>,
}

pub async fn list_roles(State(state): State<AppState>) -> Json<serde_json::Value> {
    let conn = state.db.lock();
    let mut stmt = conn.prepare(
        "SELECT id, name, description, is_system, priority FROM roles ORDER BY priority DESC"
    ).unwrap();

    let roles = stmt.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, Option<String>>(2)?,
            row.get::<_, i32>(3)? != 0,
            row.get::<_, i32>(4)?,
        ))
    }).unwrap();

    let mut list = Vec::new();
    for r in roles.flatten() {
        let (id, name, description, is_system, priority) = r;
        let mut p_stmt = conn.prepare("SELECT p.name FROM permissions p INNER JOIN role_permissions rp ON p.id = rp.permission_id WHERE rp.role_id = ?").unwrap();
        let perms: Vec<String> = p_stmt.query_map(params![&id], |row| row.get(0)).unwrap().flatten().collect();

        let count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM user_roles WHERE role_id = ?",
            params![&id],
            |row| row.get(0),
        ).unwrap_or(0);

        list.push(RoleItem {
            id,
            name,
            description,
            is_system,
            priority,
            permissions: perms,
            user_count: count,
        });
    }

    Json(serde_json::json!({ "roles": list }))
}

pub async fn list_permissions() -> Json<serde_json::Value> {
    let list: Vec<serde_json::Value> = ALL_PERMISSIONS
        .iter()
        .map(|(name, desc, cat)| {
            serde_json::json!({
                "id": format!("perm_{}", name),
                "name": name,
                "description": desc,
                "category": cat
            })
        })
        .collect();

    Json(serde_json::json!({ "permissions": list }))
}

pub async fn create_role(
    State(state): State<AppState>,
    Json(payload): Json<CreateRolePayload>,
) -> Response {
    let id = format!("role_{}", uuid::Uuid::new_v4());
    let now = Utc::now().to_rfc3339();
    let conn = state.db.lock();

    let _ = conn.execute(
        "INSERT INTO roles (id, name, description, is_system, priority, created_at, updated_at)
         VALUES (?, ?, ?, 0, 10, ?, ?)",
        params![id, payload.name, payload.description, now, now],
    );

    for pid in payload.permission_ids {
        let _ = conn.execute(
            "INSERT OR IGNORE INTO role_permissions (role_id, permission_id) VALUES (?, ?)",
            params![id, pid],
        );
    }

    (
        StatusCode::CREATED,
        Json(serde_json::json!({ "success": true, "message": "Role created" })),
    ).into_response()
}

pub async fn update_role(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(payload): Json<UpdateRolePayload>,
) -> Response {
    let conn = state.db.lock();

    if let Some(name) = payload.name {
        let _ = conn.execute("UPDATE roles SET name = ? WHERE id = ?", params![name, id]);
    }
    if let Some(desc) = payload.description {
        let _ = conn.execute("UPDATE roles SET description = ? WHERE id = ?", params![desc, id]);
    }

    if let Some(pids) = payload.permission_ids {
        let _ = conn.execute("DELETE FROM role_permissions WHERE role_id = ?", params![id]);
        for pid in pids {
            let _ = conn.execute(
                "INSERT OR IGNORE INTO role_permissions (role_id, permission_id) VALUES (?, ?)",
                params![id, pid],
            );
        }
    }

    Json(serde_json::json!({ "success": true, "message": "Role updated" })).into_response()
}

pub async fn delete_role(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Response {
    let conn = state.db.lock();
    let is_system: bool = conn
        .query_row("SELECT is_system FROM roles WHERE id = ?", params![id], |r| r.get::<_, i32>(0))
        .map(|s| s != 0)
        .unwrap_or(false);

    if is_system {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "Cannot delete core system role" })),
        ).into_response();
    }

    let _ = conn.execute("DELETE FROM roles WHERE id = ?", params![id]);
    Json(serde_json::json!({ "success": true, "message": "Role deleted" })).into_response()
}
