use crate::{
    crypto::{hash_password, sha256_hash, verify_password},
    email::EmailService,
    routes::oauth::AppState,
};
use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use chrono::{DateTime, Duration, Utc};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

#[derive(Debug, Deserialize)]
pub struct LoginPayload {
    pub email: String,
    pub password: String,
}

#[derive(Debug, Deserialize)]
pub struct RegisterPayload {
    pub token: String,
    pub password: String,
    pub first_name: Option<String>,
    pub last_name: Option<String>,
    pub name: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct ForgotPasswordPayload {
    pub email: String,
}

#[derive(Debug, Deserialize)]
pub struct ResetPasswordPayload {
    pub token: String,
    pub password: String,
}

#[derive(Debug, Serialize)]
pub struct AuthResponse {
    pub success: bool,
    pub user: Option<serde_json::Value>,
    pub token: Option<String>,
    pub error: Option<String>,
}

pub async fn login(
    State(state): State<AppState>,
    Json(payload): Json<LoginPayload>,
) -> Response {
    let email = payload.email.trim().to_lowercase();
    let conn = state.db.lock();

    struct UserRecord {
        id: String,
        email: String,
        password_hash: Option<String>,
        first_name: Option<String>,
        last_name: Option<String>,
        email_verified: bool,
        is_active: bool,
        is_suspended: bool,
    }

    let user_res = conn.query_row(
        "SELECT id, email, password_hash, first_name, last_name, email_verified, is_active, is_suspended
         FROM users WHERE lower(email) = ?",
        params![email],
        |row| {
            Ok(UserRecord {
                id: row.get(0)?,
                email: row.get(1)?,
                password_hash: row.get(2)?,
                first_name: row.get(3)?,
                last_name: row.get(4)?,
                email_verified: row.get::<_, i32>(5)? != 0,
                is_active: row.get::<_, i32>(6)? != 0,
                is_suspended: row.get::<_, i32>(7)? != 0,
            })
        },
    );

    let user = match user_res {
        Ok(u) => u,
        Err(_) => {
            return (
                StatusCode::UNAUTHORIZED,
                Json(AuthResponse {
                    success: false,
                    user: None,
                    token: None,
                    error: Some("Invalid email or password".to_string()),
                }),
            ).into_response();
        }
    };

    if user.is_suspended || !user.is_active {
        return (
            StatusCode::FORBIDDEN,
            Json(AuthResponse {
                success: false,
                user: None,
                token: None,
                error: Some("Account is suspended or deactivated".to_string()),
            }),
        ).into_response();
    }

    let password_hash = match user.password_hash {
        Some(ref h) => h,
        None => {
            return (
                StatusCode::UNAUTHORIZED,
                Json(AuthResponse {
                    success: false,
                    user: None,
                    token: None,
                    error: Some("Account must sign in using configured social identity provider".to_string()),
                }),
            ).into_response();
        }
    };

    if !verify_password(&payload.password, password_hash) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(AuthResponse {
                success: false,
                user: None,
                token: None,
                error: Some("Invalid email or password".to_string()),
            }),
        ).into_response();
    }

    // Create session
    let session_token = format!("sess_{}", crate::crypto::generate_random_token(32));
    let token_hash = sha256_hash(&session_token);
    let session_id = format!("s_{}", uuid::Uuid::new_v4());
    let now = Utc::now();
    let expires_at = (now + Duration::days(30)).to_rfc3339();

    let _ = conn.execute(
        "INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)",
        params![session_id, user.id, token_hash, expires_at, now.to_rfc3339()],
    );

    // Fetch user roles and permissions
    let mut stmt = conn.prepare(
        "SELECT r.name FROM roles r INNER JOIN user_roles ur ON r.id = ur.role_id WHERE ur.user_id = ?"
    ).unwrap();
    let roles: Vec<String> = stmt
        .query_map(params![&user.id], |row| row.get(0))
        .unwrap()
        .filter_map(|r| r.ok())
        .collect();

    let mut perm_stmt = conn.prepare(
        "SELECT DISTINCT p.name FROM permissions p
         INNER JOIN role_permissions rp ON p.id = rp.permission_id
         INNER JOIN user_roles ur ON rp.role_id = ur.role_id
         WHERE ur.user_id = ?"
    ).unwrap();
    let permissions: Vec<String> = perm_stmt
        .query_map(params![&user.id], |row| row.get(0))
        .unwrap()
        .filter_map(|r| r.ok())
        .collect();

    let user_json = serde_json::json!({
        "id": user.id,
        "email": user.email,
        "first_name": user.first_name,
        "last_name": user.last_name,
        "email_verified": user.email_verified,
        "roles": roles,
        "permissions": permissions,
    });

    (
        StatusCode::OK,
        [("Set-Cookie", format!("auth_session={}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000", session_token))],
        Json(AuthResponse {
            success: true,
            user: Some(user_json),
            token: Some(session_token),
            error: None,
        }),
    ).into_response()
}

pub async fn register(
    State(state): State<AppState>,
    Json(payload): Json<RegisterPayload>,
) -> Response {
    let token_hash = sha256_hash(&payload.token);
    let mut conn = state.db.lock();

    // Invite-only check: Must have a valid, pending invitation
    struct InviteRecord {
        id: String,
        email: String,
        role_id: String,
        status: String,
        expires_at: String,
    }

    let invite = conn.query_row(
        "SELECT id, email, role_id, status, expires_at FROM invitations WHERE token_hash = ?",
        params![token_hash],
        |row| {
            Ok(InviteRecord {
                id: row.get(0)?,
                email: row.get(1)?,
                role_id: row.get(2)?,
                status: row.get(3)?,
                expires_at: row.get(4)?,
            })
        },
    );

    let inv = match invite {
        Ok(i) => i,
        Err(_) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": "Invalid or expired invitation token" })),
            ).into_response();
        }
    };

    if inv.status != "pending" {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "Invitation has already been used or revoked" })),
        ).into_response();
    }

    if let Ok(exp) = DateTime::parse_from_rfc3339(&inv.expires_at) {
        if Utc::now() > exp.with_timezone(&Utc) {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": "Invitation token has expired" })),
            ).into_response();
        }
    }

    if payload.password.len() < 8 {
        return (StatusCode::BAD_REQUEST, Json(serde_json::json!({ "error": "Password must be at least 8 characters" }))).into_response();
    }
    let result = (|| -> Result<(), &'static str> {
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate).map_err(|_| "Could not accept invitation")?;
        let now = Utc::now().to_rfc3339();
        let updated = tx.execute(
            "UPDATE invitations SET status = 'accepted', accepted_at = ?
             WHERE id = ? AND status = 'pending' AND datetime(expires_at) > datetime('now')",
            params![now, inv.id],
        ).map_err(|_| "Could not accept invitation")?;
        if updated != 1 { return Err("Invalid or expired invitation"); }
        let existing = tx.query_row(
            "SELECT id, password_hash FROM users WHERE email = ? AND is_active = 1 AND is_suspended = 0",
            [&inv.email], |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?)),
        ).optional().map_err(|_| "Could not check account")?;
        let user_id = if let Some((id, hash)) = existing {
            if !hash.is_some_and(|hash| verify_password(&payload.password, &hash)) {
                return Err("Enter your existing account password to accept this invitation");
            }
            id
        } else {
            let id = format!("u_{}", uuid::Uuid::new_v4());
            let password_hash = hash_password(&payload.password).map_err(|_| "Could not create account")?;
            tx.execute(
                "INSERT INTO users (id, email, password_hash, first_name, last_name, email_verified, is_active, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, 1, 1, ?, ?)",
                params![id, inv.email, password_hash, payload.first_name.or(payload.name), payload.last_name, now, now],
            ).map_err(|_| "Could not create account")?;
            tx.execute("INSERT INTO application_scoped_users (user_id) VALUES (?)", [&id]).map_err(|_| "Could not grant access")?;
            id
        };
        let memberships = tx.execute(
            "INSERT INTO application_memberships (user_id, application_id, role_id)
             SELECT ?1, a.id, ?2 FROM invitation_applications ia JOIN applications a ON a.id = ia.application_id
             WHERE ia.invitation_id = ?3 AND a.is_active = 1
             ON CONFLICT(user_id, application_id) DO UPDATE SET role_id = excluded.role_id",
            params![user_id, inv.role_id, inv.id],
        ).map_err(|_| "Could not grant website access")?;

        let _ = tx.execute(
            "INSERT OR IGNORE INTO user_applications (user_id, application_id, created_at)
             SELECT ?1, a.id, ?2 FROM invitation_applications ia JOIN applications a ON a.id = ia.application_id
             WHERE ia.invitation_id = ?3 AND a.is_active = 1",
            params![user_id, now, inv.id],
        );

        if memberships == 0 { return Err("This invitation no longer has an active website. Ask for a new link."); }
        tx.commit().map_err(|_| "Could not accept invitation")
    })();
    if let Err(error) = result {
        return (StatusCode::BAD_REQUEST, Json(serde_json::json!({ "error": error }))).into_response();
    }

    (
        StatusCode::CREATED,
        Json(serde_json::json!({ "success": true, "message": "Account created successfully" })),
    ).into_response()
}

pub async fn me(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Response {
    let conn = state.db.lock();
    let auth_token = get_token_from_headers(&headers);
    let token = match auth_token {
        Some(t) => t,
        None => return (StatusCode::UNAUTHORIZED, Json(serde_json::json!({ "error": "Unauthorized" }))).into_response(),
    };

    let token_hash = sha256_hash(&token);

    struct UserData {
        id: String,
        email: String,
        first_name: Option<String>,
        last_name: Option<String>,
        email_verified: bool,
        avatar_url: Option<String>,
    }

    let user_res = conn.query_row(
        "SELECT u.id, u.email, u.first_name, u.last_name, u.email_verified, u.avatar_url
         FROM users u
         INNER JOIN sessions s ON u.id = s.user_id
         WHERE s.token_hash = ? AND datetime(s.expires_at) > datetime('now')
           AND u.is_active = 1 AND u.is_suspended = 0",
        params![token_hash],
        |row| {
            Ok(UserData {
                id: row.get(0)?,
                email: row.get(1)?,
                first_name: row.get(2)?,
                last_name: row.get(3)?,
                email_verified: row.get::<_, i32>(4)? != 0,
                avatar_url: row.get(5)?,
            })
        },
    );

    let user = match user_res {
        Ok(u) => u,
        Err(_) => return (StatusCode::UNAUTHORIZED, Json(serde_json::json!({ "error": "Invalid session" }))).into_response(),
    };

    let mut stmt = conn.prepare(
        "SELECT r.name FROM roles r INNER JOIN user_roles ur ON r.id = ur.role_id WHERE ur.user_id = ?"
    ).unwrap();
    let roles: Vec<String> = stmt
        .query_map(params![&user.id], |row| row.get(0))
        .unwrap()
        .filter_map(|r| r.ok())
        .collect();

    let mut perm_stmt = conn.prepare(
        "SELECT DISTINCT p.name FROM permissions p
         INNER JOIN role_permissions rp ON p.id = rp.permission_id
         INNER JOIN user_roles ur ON rp.role_id = ur.role_id
         WHERE ur.user_id = ?"
    ).unwrap();
    let permissions: Vec<String> = perm_stmt
        .query_map(params![&user.id], |row| row.get(0))
        .unwrap()
        .filter_map(|r| r.ok())
        .collect();

    let name = [user.first_name.as_deref(), user.last_name.as_deref()]
        .into_iter().flatten().filter(|part| !part.is_empty()).collect::<Vec<_>>().join(" ");
    Json(serde_json::json!({
        "user": {
            "id": user.id,
            "email": user.email,
            "name": if name.is_empty() { None } else { Some(name) },
            "avatarUrl": user.avatar_url,
            "first_name": user.first_name,
            "last_name": user.last_name,
            "email_verified": user.email_verified,
            "roles": roles,
            "permissions": permissions,
        }
    })).into_response()
}

pub async fn logout(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Response {
    if let Some(token) = get_token_from_headers(&headers) {
        let token_hash = sha256_hash(&token);
        let conn = state.db.lock();
        let _ = conn.execute("DELETE FROM sessions WHERE token_hash = ?", params![token_hash]);
    }

    (
        StatusCode::OK,
        [("Set-Cookie", "auth_session=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly")],
        Json(serde_json::json!({ "success": true })),
    ).into_response()
}

/// Dynamic OAuth providers status: returns whether Google and/or GitHub are enabled
pub async fn get_providers(State(state): State<AppState>) -> Json<serde_json::Value> {
    let conn = state.db.lock();

    let google_enabled: bool = conn
        .query_row(
            "SELECT value FROM system_settings WHERE key = 'google_oauth_enabled'",
            [],
            |row| row.get::<_, String>(0),
        )
        .map(|v| v == "true")
        .unwrap_or(!state.config.google_client_id.is_empty());

    let github_enabled: bool = conn
        .query_row(
            "SELECT value FROM system_settings WHERE key = 'github_oauth_enabled'",
            [],
            |row| row.get::<_, String>(0),
        )
        .map(|v| v == "true")
        .unwrap_or(!state.config.github_client_id.is_empty());

    Json(serde_json::json!({
        "providers": {
            "google": google_enabled,
            "github": github_enabled,
        }
    }))
}

pub async fn forgot_password(
    State(state): State<AppState>,
    Json(payload): Json<ForgotPasswordPayload>,
) -> Json<serde_json::Value> {
    let email = payload.email.trim().to_lowercase();
    let token = crate::crypto::generate_random_token(32);
    let token_hash = sha256_hash(&token);
    let conn = state.db.lock();
    let user_id: Option<String> = conn.query_row(
        "SELECT id FROM users WHERE lower(email) = lower(?) AND is_active = 1 AND is_suspended = 0 LIMIT 1",
        params![&email],
        |row| row.get(0),
    ).optional().ok().flatten();

    if let Some(uid) = user_id {
        let _ = conn.execute(
            "INSERT INTO password_reset_tokens (token_hash, user_id, expires_at) VALUES (?, ?, datetime('now', '+1 hour'))",
            params![token_hash, uid],
        );
        let email_service = EmailService::new(state.config.clone(), state.db.clone());
        let reset_url = format!("{}/reset-password?token={}", state.config.app_url, token);
        tokio::spawn(async move {
            let _ = email_service.send_password_reset_email(&email, &reset_url).await;
        });
    }

    // Generic response to prevent user enumeration
    Json(serde_json::json!({
        "success": true,
        "message": "If that email address is in our database, we will send you an email to reset your password."
    }))
}

pub async fn reset_password(
    State(state): State<AppState>,
    Json(payload): Json<ResetPasswordPayload>,
) -> Response {
    if payload.password.len() < 8 {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "Password must be at least 8 characters long" })),
        ).into_response();
    }

    let token_hash = sha256_hash(&payload.token);
    let find_user = |conn: &Connection| conn.query_row(
        "SELECT t.user_id FROM password_reset_tokens t JOIN users u ON u.id = t.user_id
         WHERE t.token_hash = ? AND datetime(t.expires_at) > datetime('now')
           AND u.is_active = 1 AND u.is_suspended = 0",
        [&token_hash],
        |row| row.get::<_, String>(0),
    ).optional();
    let failure = |status, message| (status, Json(serde_json::json!({ "error": message }))).into_response();
    match find_user(&state.db.lock()) {
        Ok(Some(_)) => (),
        Ok(None) => return failure(StatusCode::BAD_REQUEST, "Invalid or expired reset link"),
        Err(_) => return failure(StatusCode::INTERNAL_SERVER_ERROR, "Could not reset password"),
    }

    let password_hash = match hash_password(&payload.password) {
        Ok(h) => h,
        Err(err) => return (StatusCode::INTERNAL_SERVER_ERROR, Json(serde_json::json!({ "error": err }))).into_response(),
    };

    let result = (|| {
        let mut conn = state.db.lock();
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let Some(user_id) = find_user(&tx)? else { return Ok(false) };
        tx.execute("UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?",
            params![password_hash, Utc::now().to_rfc3339(), user_id])?;
        tx.execute("DELETE FROM password_reset_tokens WHERE user_id = ?", [&user_id])?;
        tx.execute("DELETE FROM sessions WHERE user_id = ?", [&user_id])?;
        tx.commit()?;
        Ok::<_, rusqlite::Error>(true)
    })();
    match result {
        Ok(true) => Json(serde_json::json!({ "success": true, "message": "Password reset successfully" })).into_response(),
        Ok(false) => failure(StatusCode::BAD_REQUEST, "Invalid or expired reset link"),
        Err(_) => failure(StatusCode::INTERNAL_SERVER_ERROR, "Could not reset password"),
    }
}

pub(super) fn get_token_from_headers(headers: &HeaderMap) -> Option<String> {
    if let Some(auth_hdr) = headers.get("authorization").and_then(|h| h.to_str().ok()) {
        if let Some(token) = auth_hdr.strip_prefix("Bearer ") {
            return Some(token.trim().to_string());
        }
    }

    if let Some(cookie_hdr) = headers.get("cookie").and_then(|h| h.to_str().ok()) {
        for cookie in cookie_hdr.split(';') {
            let mut parts = cookie.trim().splitn(2, '=');
            if let (Some(name), Some(val)) = (parts.next(), parts.next()) {
                if name == "auth_session" {
                    return Some(val.to_string());
                }
            }
        }
    }

    None
}

pub(super) fn require_session_permission(
    conn: &Connection,
    headers: &HeaderMap,
    permission: &str,
) -> Result<(), StatusCode> {
    let token = get_token_from_headers(headers).ok_or(StatusCode::UNAUTHORIZED)?;
    let allowed = conn.query_row(
        "SELECT EXISTS (
             SELECT 1 FROM user_roles ur
             JOIN role_permissions rp ON rp.role_id = ur.role_id
             JOIN permissions p ON p.id = rp.permission_id
             WHERE ur.user_id = u.id AND p.name = ?1
         ) FROM sessions s JOIN users u ON u.id = s.user_id
         WHERE s.token_hash = ?2 AND datetime(s.expires_at) > datetime('now')
           AND u.is_active = 1 AND u.is_suspended = 0",
        params![permission, sha256_hash(&token)],
        |row| row.get::<_, bool>(0),
    ).optional().map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    match allowed {
        Some(true) => Ok(()),
        Some(false) => Err(StatusCode::FORBIDDEN),
        None => Err(StatusCode::UNAUTHORIZED),
    }
}
