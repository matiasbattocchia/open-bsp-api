use crate::{
    crypto::{generate_client_id, generate_secret_key, hash_password},
    routes::oauth::AppState,
};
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
pub struct AppItem {
    pub id: String,
    pub client_id: String,
    #[serde(rename = "clientId")]
    pub client_id_alias: String,
    pub name: String,
    pub description: Option<String>,
    pub client_type: String,
    #[serde(rename = "isPublic")]
    pub is_public: bool,
    pub is_first_party: bool,
    pub is_active: bool,
    pub redirect_uris: Vec<String>,
    #[serde(rename = "allowedRedirectUris")]
    pub allowed_redirect_uris: Vec<String>,
    pub user_count: i64,
    pub created_at: String,
}

#[derive(Debug, Deserialize)]
pub struct CreateAppPayload {
    pub name: String,
    pub description: Option<String>,
    pub client_type: Option<String>,
    #[serde(alias = "allowedRedirectUris")]
    pub redirect_uris: Option<Vec<String>>,
}

#[derive(Debug, Deserialize)]
pub struct UpdateAppPayload {
    pub name: Option<String>,
    pub description: Option<String>,
    pub is_active: Option<bool>,
    pub redirect_uris: Option<Vec<String>>,
}

pub async fn list_applications(State(state): State<AppState>) -> Json<serde_json::Value> {
    let conn = state.db.lock();
    let mut stmt = conn.prepare(
        "SELECT id, client_id, name, description, client_type, is_first_party, is_active, created_at
         FROM applications ORDER BY created_at DESC"
    ).unwrap();

    let apps = stmt.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, Option<String>>(3)?,
            row.get::<_, String>(4)?,
            row.get::<_, i32>(5)? != 0,
            row.get::<_, i32>(6)? != 0,
            row.get::<_, String>(7)?,
        ))
    }).unwrap();

    let mut list = Vec::new();
    for a in apps.flatten() {
        let (id, client_id, name, description, client_type, is_first_party, is_active, created_at) = a;
        let mut u_stmt = conn.prepare("SELECT uri FROM application_redirect_uris WHERE application_id = ?").unwrap();
        let uris: Vec<String> = u_stmt.query_map(params![&id], |r| r.get(0)).unwrap().flatten().collect();

        let is_public = client_type == "public";
        let user_count = conn.query_row(
            "SELECT COUNT(*) FROM application_memberships m JOIN users u ON u.id = m.user_id
             WHERE m.application_id = ? AND u.is_active = 1 AND u.is_suspended = 0",
            [&id], |row| row.get(0),
        ).unwrap_or(0);
        list.push(AppItem {
            id,
            client_id: client_id.clone(),
            client_id_alias: client_id,
            name,
            description,
            client_type,
            is_public,
            is_first_party,
            is_active,
            redirect_uris: uris.clone(),
            allowed_redirect_uris: uris,
            user_count,
            created_at,
        });
    }

    Json(serde_json::json!({ "applications": list }))
}

pub async fn create_application(
    State(state): State<AppState>,
    Json(payload): Json<CreateAppPayload>,
) -> Response {
    let client_id = generate_client_id();
    let client_type = payload.client_type.unwrap_or_else(|| "public".to_string());
    let id = format!("app_{}", uuid::Uuid::new_v4());
    let now = Utc::now().to_rfc3339();

    let mut plain_secret = None;
    let mut secret_hash = None;

    if client_type == "confidential" {
        let sec = generate_secret_key();
        secret_hash = Some(hash_password(&sec).unwrap());
        plain_secret = Some(sec);
    }

    let conn = state.db.lock();
    let _ = conn.execute(
        "INSERT INTO applications (id, client_id, client_secret_hash, name, description, client_type, is_first_party, is_active, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, 1, ?, ?)",
        params![id, client_id, secret_hash, payload.name, payload.description, client_type, now, now],
    );

    if let Some(uris) = payload.redirect_uris {
        for uri in uris {
            let _ = conn.execute(
                "INSERT INTO application_redirect_uris (id, application_id, uri) VALUES (?, ?, ?)",
                params![uuid::Uuid::new_v4().to_string(), id, uri.trim()],
            );
        }
    }

    (
        StatusCode::CREATED,
        Json(serde_json::json!({
            "success": true,
            "application": {
                "id": id,
                "client_id": client_id,
                "client_secret": plain_secret,
                "name": payload.name,
                "client_type": client_type,
            }
        })),
    ).into_response()
}

pub async fn update_application(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(payload): Json<UpdateAppPayload>,
) -> Response {
    let conn = state.db.lock();

    if let Some(name) = payload.name {
        let _ = conn.execute("UPDATE applications SET name = ?, updated_at = datetime('now') WHERE id = ?", params![name, id]);
    }
    if let Some(desc) = payload.description {
        let _ = conn.execute("UPDATE applications SET description = ?, updated_at = datetime('now') WHERE id = ?", params![desc, id]);
    }
    if let Some(active) = payload.is_active {
        let _ = conn.execute("UPDATE applications SET is_active = ?, updated_at = datetime('now') WHERE id = ?", params![active as i32, id]);
    }

    if let Some(uris) = payload.redirect_uris {
        let _ = conn.execute("DELETE FROM application_redirect_uris WHERE application_id = ?", params![id]);
        for uri in uris {
            let _ = conn.execute(
                "INSERT INTO application_redirect_uris (id, application_id, uri) VALUES (?, ?, ?)",
                params![uuid::Uuid::new_v4().to_string(), id, uri.trim()],
            );
        }
    }

    Json(serde_json::json!({ "success": true, "message": "Application updated" })).into_response()
}

pub async fn delete_application(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Response {
    let conn = state.db.lock();
    let is_first_party: bool = conn
        .query_row("SELECT is_first_party FROM applications WHERE id = ?", params![id], |r| r.get::<_, i32>(0))
        .map(|fp| fp != 0)
        .unwrap_or(false);

    if is_first_party {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "Cannot delete default first-party system application" })),
        ).into_response();
    }

    let _ = conn.execute("DELETE FROM applications WHERE id = ?", params![id]);
    Json(serde_json::json!({ "success": true, "message": "Application deleted" })).into_response()
}
