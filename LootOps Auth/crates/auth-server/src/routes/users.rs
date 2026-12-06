use crate::{crypto::sha256_hash, routes::oauth::AppState};
use super::auth::get_token_from_headers;
use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};

#[derive(Debug, Serialize, Clone)]
pub struct UserAppItem {
    pub id: String,
    pub name: String,
    pub client_id: String,
}

#[derive(Debug, Serialize)]
pub struct UserListItem {
    pub id: String,
    pub email: String,
    pub first_name: Option<String>,
    pub last_name: Option<String>,
    pub avatar_url: Option<String>,
    pub email_verified: bool,
    pub is_active: bool,
    pub is_suspended: bool,
    pub suspended_reason: Option<String>,
    pub roles: Vec<String>,
    pub applications: Vec<UserAppItem>,
    pub created_at: String,
}

#[derive(Debug, Deserialize)]
pub struct UpdateUserPayload {
    pub first_name: Option<String>,
    pub last_name: Option<String>,
    pub is_active: Option<bool>,
    pub is_suspended: Option<bool>,
    pub suspended_reason: Option<String>,
    pub role_ids: Option<Vec<String>>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateProfilePayload {
    pub first_name: String,
    pub last_name: String,
    pub avatar_url: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct UserAppAccessItem {
    pub id: String,
    pub name: String,
    pub client_id: String,
    pub description: Option<String>,
    pub client_type: String,
    pub is_first_party: bool,
    pub has_access: bool,
}

#[derive(Debug, Deserialize)]
pub struct AssignAppPayload {
    #[serde(alias = "applicationId")]
    pub application_id: String,
}

pub async fn list_users(State(state): State<AppState>) -> Json<serde_json::Value> {
    let conn = state.db.lock();
    let mut stmt = conn.prepare(
        "SELECT id, email, first_name, last_name, email_verified, is_active, is_suspended, suspended_reason, created_at, avatar_url
         FROM users ORDER BY created_at DESC"
    ).unwrap();

    let users = stmt.query_map([], |row| {
        let uid: String = row.get(0)?;
        Ok((
            uid,
            row.get::<_, String>(1)?,
            row.get::<_, Option<String>>(2)?,
            row.get::<_, Option<String>>(3)?,
            row.get::<_, i32>(4)? != 0,
            row.get::<_, i32>(5)? != 0,
            row.get::<_, i32>(6)? != 0,
            row.get::<_, Option<String>>(7)?,
            row.get::<_, String>(8)?,
            row.get::<_, Option<String>>(9)?,
        ))
    }).unwrap();

    let mut list = Vec::new();
    for u in users.flatten() {
        let (id, email, first_name, last_name, email_verified, is_active, is_suspended, suspended_reason, created_at, avatar_url) = u;
        let mut r_stmt = conn.prepare("SELECT r.name FROM roles r INNER JOIN user_roles ur ON r.id = ur.role_id WHERE ur.user_id = ?").unwrap();
        let roles: Vec<String> = r_stmt.query_map(params![&id], |r| r.get(0)).unwrap().flatten().collect();

        let mut app_stmt = conn.prepare(
            "SELECT DISTINCT a.id, a.name, a.client_id
             FROM applications a
             WHERE a.id IN (
                 SELECT application_id FROM user_applications WHERE user_id = ?
                 UNION
                 SELECT application_id FROM application_memberships WHERE user_id = ?
             )
             ORDER BY a.name ASC"
        ).unwrap();
        let applications: Vec<UserAppItem> = app_stmt.query_map(params![&id, &id], |row| {
            Ok(UserAppItem {
                id: row.get(0)?,
                name: row.get(1)?,
                client_id: row.get(2)?,
            })
        }).unwrap().flatten().collect();

        list.push(UserListItem {
            id,
            email,
            first_name,
            last_name,
            avatar_url,
            email_verified,
            is_active,
            is_suspended,
            suspended_reason,
            roles,
            applications,
            created_at,
        });
    }

    Json(serde_json::json!({ "users": list }))
}

pub async fn get_user_applications(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Response {
    let conn = state.db.lock();
    let mut stmt = match conn.prepare(
        "SELECT a.id, a.name, a.client_id, a.description, a.client_type, a.is_first_party,
                EXISTS(
                    SELECT 1 FROM user_applications ua WHERE ua.user_id = ? AND ua.application_id = a.id
                    UNION
                    SELECT 1 FROM application_memberships am WHERE am.user_id = ? AND am.application_id = a.id
                ) AS has_access
         FROM applications a
         ORDER BY a.name ASC"
    ) {
        Ok(s) => s,
        Err(_) => return (StatusCode::INTERNAL_SERVER_ERROR, Json(serde_json::json!({ "error": "Database error" }))).into_response(),
    };

    let apps: Vec<UserAppAccessItem> = stmt.query_map(params![&id, &id], |row| {
        Ok(UserAppAccessItem {
            id: row.get(0)?,
            name: row.get(1)?,
            client_id: row.get(2)?,
            description: row.get(3)?,
            client_type: row.get(4)?,
            is_first_party: row.get::<_, i32>(5)? != 0,
            has_access: row.get::<_, i32>(6)? != 0,
        })
    }).unwrap().flatten().collect();

    Json(serde_json::json!({ "applications": apps })).into_response()
}

pub async fn assign_user_application(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(payload): Json<AssignAppPayload>,
) -> Response {
    let conn = state.db.lock();
    let now = chrono::Utc::now().to_rfc3339();

    let app_exists: bool = conn.query_row(
        "SELECT COUNT(*) FROM applications WHERE id = ?",
        params![&payload.application_id],
        |r| r.get::<_, i64>(0),
    ).map(|c| c > 0).unwrap_or(false);

    if !app_exists {
        return (StatusCode::NOT_FOUND, Json(serde_json::json!({ "error": "Application not found" }))).into_response();
    }

    let default_role_id: String = conn.query_row(
        "SELECT id FROM roles WHERE name = 'Member' LIMIT 1",
        [],
        |r| r.get(0),
    ).unwrap_or_else(|_| "role_member".to_string());

    let _ = conn.execute(
        "INSERT OR IGNORE INTO user_applications (user_id, application_id, created_at) VALUES (?, ?, ?)",
        params![&id, &payload.application_id, &now],
    );

    let _ = conn.execute(
        "INSERT OR IGNORE INTO application_memberships (user_id, application_id, role_id) VALUES (?, ?, ?)",
        params![&id, &payload.application_id, &default_role_id],
    );

    Json(serde_json::json!({ "success": true, "message": "Website access granted" })).into_response()
}

pub async fn remove_user_application(
    State(state): State<AppState>,
    Path((user_id, app_id)): Path<(String, String)>,
) -> Response {
    let conn = state.db.lock();
    let _ = conn.execute(
        "DELETE FROM user_applications WHERE user_id = ? AND application_id = ?",
        params![&user_id, &app_id],
    );
    let _ = conn.execute(
        "DELETE FROM application_memberships WHERE user_id = ? AND application_id = ?",
        params![&user_id, &app_id],
    );
    Json(serde_json::json!({ "success": true, "message": "Website access revoked" })).into_response()
}

pub async fn update_profile(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(payload): Json<UpdateProfilePayload>,
) -> Response {
    let error = |status, message| (status, Json(serde_json::json!({ "error": message }))).into_response();
    let Some(token) = get_token_from_headers(&headers) else {
        return error(StatusCode::UNAUTHORIZED, "Unauthorized");
    };

    let conn = state.db.lock();
    let permission = conn.query_row(
        "SELECT EXISTS (
             SELECT 1 FROM user_roles ur
             JOIN role_permissions rp ON rp.role_id = ur.role_id
             JOIN permissions p ON p.id = rp.permission_id
             WHERE ur.user_id = u.id AND p.name = 'users:update'
         ) FROM sessions s JOIN users u ON u.id = s.user_id
         WHERE s.token_hash = ? AND datetime(s.expires_at) > datetime('now')
           AND u.is_active = 1 AND u.is_suspended = 0",
        [sha256_hash(&token)],
        |row| row.get::<_, bool>(0),
    ).optional();
    match permission {
        Ok(Some(true)) => (),
        Ok(Some(false)) => return error(StatusCode::FORBIDDEN, "Permission denied"),
        Ok(None) => return error(StatusCode::UNAUTHORIZED, "Invalid session"),
        Err(_) => return error(StatusCode::INTERNAL_SERVER_ERROR, "Could not verify permissions"),
    }

    let first_name = payload.first_name.trim();
    let last_name = payload.last_name.trim();
    let avatar_url = payload.avatar_url.as_deref().map(str::trim).filter(|url| !url.is_empty());
    if first_name.chars().count() > 100 || last_name.chars().count() > 100 {
        return error(StatusCode::BAD_REQUEST, "Names must be 100 characters or fewer");
    }
    if avatar_url.is_some_and(|url| url.len() > 2048 || !reqwest::Url::parse(url).is_ok_and(|value| {
        value.scheme() == "https" && value.host().is_some() && value.username().is_empty() && value.password().is_none()
    })) {
        return error(StatusCode::BAD_REQUEST, "Enter a valid HTTPS image URL");
    }

    match conn.execute(
        "UPDATE users SET first_name = NULLIF(?, ''), last_name = NULLIF(?, ''), avatar_url = ?, updated_at = ? WHERE id = ?",
        params![first_name, last_name, avatar_url, chrono::Utc::now().to_rfc3339(), id],
    ) {
        Ok(0) => error(StatusCode::NOT_FOUND, "User not found"),
        Ok(_) => Json(serde_json::json!({ "success": true })).into_response(),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "Could not update profile"),
    }
}

pub async fn update_user(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(payload): Json<UpdateUserPayload>,
) -> Response {
    let conn = state.db.lock();

    if let Some(active) = payload.is_active {
        let _ = conn.execute("UPDATE users SET is_active = ? WHERE id = ?", params![active as i32, id]);
    }
    if let Some(suspended) = payload.is_suspended {
        let _ = conn.execute(
            "UPDATE users SET is_suspended = ?, suspended_reason = ? WHERE id = ?",
            params![suspended as i32, payload.suspended_reason, id],
        );
    }
    if let Some(first) = payload.first_name {
        let _ = conn.execute("UPDATE users SET first_name = ? WHERE id = ?", params![first, id]);
    }
    if let Some(last) = payload.last_name {
        let _ = conn.execute("UPDATE users SET last_name = ? WHERE id = ?", params![last, id]);
    }

    if let Some(role_ids) = payload.role_ids {
        let _ = conn.execute("DELETE FROM user_roles WHERE user_id = ?", params![id]);
        for rid in role_ids {
            let _ = conn.execute("INSERT OR IGNORE INTO user_roles (user_id, role_id) VALUES (?, ?)", params![id, rid]);
        }
    }

    Json(serde_json::json!({ "success": true, "message": "User updated" })).into_response()
}

pub async fn delete_user(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Response {
    let conn = state.db.lock();
    let is_super_admin: bool = conn
        .query_row(
            "SELECT COUNT(*) FROM user_roles ur INNER JOIN roles r ON ur.role_id = r.id WHERE ur.user_id = ? AND r.name = 'Super Admin'",
            params![id],
            |row| row.get::<_, i64>(0),
        )
        .map(|c| c > 0)
        .unwrap_or(false);

    if is_super_admin {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "Cannot delete primary Super Administrator account" })),
        ).into_response();
    }

    let _ = conn.execute("DELETE FROM users WHERE id = ?", params![id]);
    Json(serde_json::json!({ "success": true, "message": "User deleted" })).into_response()
}
