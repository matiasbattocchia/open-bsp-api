use super::auth::require_session_permission;
use crate::{
    crypto::{generate_random_token, sha256_hash},
    db::DbPool,
    email::EmailService,
    routes::oauth::AppState,
};
use axum::{
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use chrono::{DateTime, Duration, Utc};
use rusqlite::params;
use serde::{Deserialize, Serialize};

#[derive(Debug, Deserialize)]
pub struct CreateInvitationPayload {
    pub email: String,
    #[serde(alias = "roleId")]
    pub role_id: String,
    pub application_ids: Option<Vec<String>>,
    #[serde(alias = "applicationId")]
    pub application_id: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct BulkInvitationPayload {
    pub emails: Vec<String>,
    #[serde(alias = "roleId")]
    pub role_id: String,
    pub application_ids: Option<Vec<String>>,
    #[serde(alias = "applicationId")]
    pub application_id: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct VerifyInvitationQuery {
    pub token: String,
}

#[derive(Debug, Serialize)]
pub struct InvitationItem {
    pub id: String,
    pub email: String,
    pub role_id: String,
    pub role_name: String,
    pub application_name: Option<String>,
    pub status: String,
    pub expires_at: String,
    pub created_at: String,
}

pub async fn list_invitations(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let conn = state.db.lock();
    if let Err(status) = require_session_permission(&conn, &headers, "invitations:read") { return status.into_response(); }
    let mut stmt = conn.prepare(
        "SELECT i.id, i.email, i.role_id, r.name, i.status, i.expires_at, i.created_at,
         (SELECT GROUP_CONCAT(a.name, ', ') FROM invitation_applications ia JOIN applications a ON a.id = ia.application_id WHERE ia.invitation_id = i.id)
         FROM invitations i
         INNER JOIN roles r ON i.role_id = r.id
         ORDER BY i.created_at DESC"
    ).unwrap();

    let items: Vec<InvitationItem> = stmt
        .query_map([], |row| {
            Ok(InvitationItem {
                id: row.get(0)?,
                email: row.get(1)?,
                role_id: row.get(2)?,
                role_name: row.get(3)?,
                status: row.get(4)?,
                expires_at: row.get(5)?,
                created_at: row.get(6)?,
                application_name: row.get(7)?,
            })
        })
        .unwrap()
        .flatten()
        .collect();

    Json(serde_json::json!({ "invitations": items })).into_response()
}

fn store_invitation(
    db: &DbPool,
    id: &str,
    email: &str,
    token_hash: &str,
    role_id: &str,
    expires_at: &str,
    now: &str,
    application_ids: Option<&[String]>,
) -> Result<String, String> {
    let mut conn = db.lock();
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    let role_name: String = tx
        .query_row("SELECT name FROM roles WHERE id = ? AND id != 'role_super_admin'", params![role_id], |r| r.get(0))
        .map_err(|_| "Invalid role_id".to_string())?;

    let apps = application_ids.filter(|apps| !apps.is_empty()).ok_or("Choose a target application")?;
    tx.execute(
        "INSERT INTO invitations (id, email, token_hash, role_id, status, expires_at, created_at)
         VALUES (?, ?, ?, ?, 'pending', ?, ?)",
        params![id, email, token_hash, role_id, expires_at, now],
    ).map_err(|e| e.to_string())?;

    for aid in apps {
        if tx.execute("INSERT OR IGNORE INTO invitation_applications (invitation_id, application_id)
                      SELECT ?1, id FROM applications WHERE id = ?2 AND is_active = 1", params![id, aid]).map_err(|e| e.to_string())? == 0 {
            return Err("Choose a valid active application".to_string());
        }
    }
    tx.commit().map_err(|e| e.to_string())?;

    Ok(role_name)
}

pub async fn create_invitation(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<CreateInvitationPayload>,
) -> Response {
    if let Err(status) = require_session_permission(&state.db.lock(), &headers, "invitations:create") { return status.into_response(); }
    let email = payload.email.trim().to_lowercase();
    let raw_token = generate_random_token(32);
    let token_hash = sha256_hash(&raw_token);
    let id = format!("inv_{}", uuid::Uuid::new_v4());
    let now = Utc::now();
    let expires_at = (now + Duration::days(7)).to_rfc3339();
    let applications = payload.application_ids.or_else(|| payload.application_id.map(|id| vec![id]));

    let role_name = match store_invitation(
        &state.db,
        &id,
        &email,
        &token_hash,
        &payload.role_id,
        &expires_at,
        &now.to_rfc3339(),
        applications.as_deref(),
    ) {
        Ok(r) => r,
        Err(e) => return (StatusCode::BAD_REQUEST, Json(serde_json::json!({ "error": e }))).into_response(),
    };

    let invite_url = format!("{}/accept-invitation?token={}", state.config.app_url, raw_token);
    let email_service = EmailService::new(state.config.clone(), state.db.clone());
    let _ = email_service.send_invitation_email(&email, &invite_url, &role_name, &expires_at).await;

    (
        StatusCode::CREATED,
        Json(serde_json::json!({
            "success": true,
            "invitation": {
                "id": id,
                "email": email,
                "role_name": role_name,
                "invite_url": invite_url
            }
        })),
    ).into_response()
}

pub async fn bulk_invitations(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<BulkInvitationPayload>,
) -> Response {
    if let Err(status) = require_session_permission(&state.db.lock(), &headers, "invitations:create") { return status.into_response(); }
    let mut sent = 0;
    for email in payload.emails {
        let single_payload = CreateInvitationPayload {
            email,
            role_id: payload.role_id.clone(),
            application_ids: payload.application_ids.clone(),
            application_id: payload.application_id.clone(),
        };
        let res = create_invitation(State(state.clone()), headers.clone(), Json(single_payload)).await;
        if res.status().is_success() {
            sent += 1;
        }
    }

    Json(serde_json::json!({ "success": true, "count": sent })).into_response()
}

pub async fn verify_invitation(
    State(state): State<AppState>,
    Query(query): Query<VerifyInvitationQuery>,
) -> Response {
    let token_hash = sha256_hash(&query.token);
    let conn = state.db.lock();

    struct InviteCheck {
        email: String,
        role_name: String,
        status: String,
        expires_at: String,
    }

    let inv = conn.query_row(
        "SELECT i.email, r.name, i.status, i.expires_at
         FROM invitations i
         INNER JOIN roles r ON i.role_id = r.id
         WHERE i.token_hash = ?",
        params![token_hash],
        |row| {
            Ok(InviteCheck {
                email: row.get(0)?,
                role_name: row.get(1)?,
                status: row.get(2)?,
                expires_at: row.get(3)?,
            })
        },
    );

    match inv {
        Ok(i) => {
            if i.status != "pending" {
                return (StatusCode::BAD_REQUEST, Json(serde_json::json!({ "error": "Invitation already used or revoked" }))).into_response();
            }
            if let Ok(exp) = DateTime::parse_from_rfc3339(&i.expires_at) {
                if Utc::now() > exp.with_timezone(&Utc) {
                    return (StatusCode::BAD_REQUEST, Json(serde_json::json!({ "error": "Invitation has expired" }))).into_response();
                }
            }
            let application = conn.query_row(
                "SELECT a.name FROM applications a JOIN invitation_applications ia ON ia.application_id = a.id
                 JOIN invitations i ON i.id = ia.invitation_id WHERE i.token_hash = ? AND a.is_active = 1 LIMIT 1",
                [&token_hash], |row| row.get::<_, String>(0),
            );
            let Ok(application) = application else {
                return (StatusCode::BAD_REQUEST, Json(serde_json::json!({ "error": "This invitation no longer has an active website" }))).into_response();
            };
            Json(serde_json::json!({
                "valid": true,
                "email": i.email,
                "role_name": i.role_name,
                "invitation": { "email": i.email, "application": { "name": application }, "role": { "name": i.role_name } }
            })).into_response()
        }
        Err(_) => (StatusCode::NOT_FOUND, Json(serde_json::json!({ "error": "Invitation not found" }))).into_response(),
    }
}

pub async fn revoke_invitation(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Response {
    let conn = state.db.lock();
    if let Err(status) = require_session_permission(&conn, &headers, "invitations:revoke") { return status.into_response(); }
    let _ = conn.execute("UPDATE invitations SET status = 'revoked' WHERE id = ?", params![id]);
    Json(serde_json::json!({ "success": true, "message": "Invitation revoked" })).into_response()
}

fn update_invitation_for_resend(
    db: &DbPool,
    id: &str,
    token_hash: &str,
    expires_at: &str,
) -> Result<(String, String), String> {
    let conn = db.lock();
    let (email, role_name): (String, String) = conn
        .query_row(
            "SELECT i.email, r.name FROM invitations i INNER JOIN roles r ON i.role_id = r.id WHERE i.id = ?",
            params![id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(|_| "Invitation not found".to_string())?;

    conn.execute(
        "UPDATE invitations SET token_hash = ?, status = 'pending', expires_at = ? WHERE id = ?",
        params![token_hash, expires_at, id],
    ).map_err(|e| e.to_string())?;

    Ok((email, role_name))
}

pub async fn resend_invitation(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Response {
    if let Err(status) = require_session_permission(&state.db.lock(), &headers, "invitations:create") { return status.into_response(); }
    let raw_token = generate_random_token(32);
    let token_hash = sha256_hash(&raw_token);
    let expires_at = (Utc::now() + Duration::days(7)).to_rfc3339();

    let (email, role_name) = match update_invitation_for_resend(&state.db, &id, &token_hash, &expires_at) {
        Ok(res) => res,
        Err(e) => return (StatusCode::NOT_FOUND, Json(serde_json::json!({ "error": e }))).into_response(),
    };

    let invite_url = format!("{}/accept-invitation?token={}", state.config.app_url, raw_token);
    let email_service = EmailService::new(state.config.clone(), state.db.clone());
    let _ = email_service.send_invitation_email(&email, &invite_url, &role_name, &expires_at).await;

    Json(serde_json::json!({ "success": true, "message": "Invitation resent" })).into_response()
}
