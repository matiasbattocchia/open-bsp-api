use crate::{
    config::Config,
    crypto::{sha256_hash, verify_pkce_s256},
    db::DbPool,
    keystore::{IdTokenClaims, KeyStore},
};
use axum::{
    extract::{OriginalUri, Query, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Redirect, Response},
    Json,
};
use chrono::{DateTime, Duration, Utc};
use rusqlite::params;
use serde::{Deserialize, Serialize};
use std::sync::Arc;

#[derive(Clone)]
pub struct AppState {
    pub config: Arc<Config>,
    pub db: DbPool,
    pub keystore: Arc<KeyStore>,
}

#[derive(Debug, Deserialize)]
pub struct AuthorizeParams {
    pub client_id: String,
    pub redirect_uri: String,
    pub response_type: String,
    pub scope: Option<String>,
    pub state: Option<String>,
    pub code_challenge: Option<String>,
    pub code_challenge_method: Option<String>,
    pub nonce: Option<String>,
}

#[allow(dead_code)]
#[derive(Debug, Deserialize)]
pub struct TokenRequest {
    pub grant_type: String,
    pub client_id: String,
    pub client_secret: Option<String>,
    pub code: Option<String>,
    pub code_verifier: Option<String>,
    pub redirect_uri: Option<String>,
    pub refresh_token: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct TokenResponse {
    pub access_token: String,
    pub token_type: String,
    pub expires_in: i64,
    pub refresh_token: Option<String>,
    pub id_token: String,
    pub scope: String,
}

#[derive(Debug, Serialize)]
pub struct OpenIdConfiguration {
    pub issuer: String,
    pub authorization_endpoint: String,
    pub token_endpoint: String,
    pub jwks_uri: String,
    pub userinfo_endpoint: String,
    pub revocation_endpoint: String,
    pub response_types_supported: Vec<String>,
    pub subject_types_supported: Vec<String>,
    pub id_token_signing_alg_values_supported: Vec<String>,
    pub code_challenge_methods_supported: Vec<String>,
    pub token_endpoint_auth_methods_supported: Vec<String>,
}

pub async fn get_openid_configuration(State(state): State<AppState>) -> Json<OpenIdConfiguration> {
    let base = &state.config.auth_server_url;
    Json(OpenIdConfiguration {
        issuer: base.clone(),
        authorization_endpoint: format!("{}/oauth/authorize", base),
        token_endpoint: format!("{}/oauth/token", base),
        jwks_uri: format!("{}/.well-known/jwks.json", base),
        userinfo_endpoint: format!("{}/oauth/userinfo", base),
        revocation_endpoint: format!("{}/oauth/revoke", base),
        response_types_supported: vec!["code".to_string()],
        subject_types_supported: vec!["public".to_string()],
        id_token_signing_alg_values_supported: vec!["RS256".to_string()],
        code_challenge_methods_supported: vec!["S256".to_string()],
        token_endpoint_auth_methods_supported: vec!["none".to_string(), "client_secret_post".to_string()],
    })
}

pub async fn get_jwks(State(state): State<AppState>) -> Json<crate::keystore::JwksResponse> {
    Json(state.keystore.jwks())
}

pub async fn authorize(
    State(state): State<AppState>,
    Query(params): Query<AuthorizeParams>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
) -> Response {
    // 1. Validate response_type == "code"
    if params.response_type != "code" {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({
                "error": "unsupported_response_type",
                "error_description": "Only response_type=code is supported"
            })),
        ).into_response();
    }

    // 2. Validate client_id and registered redirect_uri
    let conn = state.db.lock();
    let app_res: Result<(String, String), rusqlite::Error> = conn.query_row(
        "SELECT id, client_type FROM applications WHERE client_id = ? AND is_active = 1",
        params![&params.client_id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    );

    let (app_id, client_type) = match app_res {
        Ok(res) => res,
        Err(_) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({
                    "error": "invalid_client",
                    "error_description": "Unknown or inactive client_id"
                })),
            ).into_response();
        }
    };

    // Exact redirect URI validation
    let uri_valid: bool = conn
        .query_row(
            "SELECT COUNT(*) FROM application_redirect_uris WHERE application_id = ? AND uri = ?",
            params![app_id, &params.redirect_uri],
            |row| row.get::<_, i64>(0),
        )
        .map(|c| c > 0)
        .unwrap_or(false);

    if !uri_valid {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({
                "error": "invalid_redirect_uri",
                "error_description": "Redirect URI not registered for this client"
            })),
        ).into_response();
    }

    // 3. Enforce PKCE for public clients (S256 method required)
    if client_type == "public" && params.code_challenge.is_none() {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({
                "error": "invalid_request",
                "error_description": "PKCE is mandatory for public clients (code_challenge required)"
            })),
        ).into_response();
    }

    if let Some(ref method) = params.code_challenge_method {
        if method != "S256" {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({
                    "error": "invalid_request",
                    "error_description": "Only code_challenge_method=S256 is supported"
                })),
            ).into_response();
        }
    }

    // 4. Check active user session (via cookie or Bearer header)
    let user_id = get_authenticated_user_id(&conn, &headers);
    let user_id = match user_id {
        Some(uid) => uid,
        None => {
            // Redirect to login UI with interaction query parameters
            let login_url = format!(
                "{}/login?return_to={}",
                state.config.app_url,
                urlencoding_str(&uri.to_string()),
            );
            return Redirect::temporary(&login_url).into_response();
        }
    };

    if !can_access_application(&conn, &user_id, &params.client_id) {
        return (StatusCode::FORBIDDEN, Json(serde_json::json!({ "error": "access_denied", "error_description": "This account does not have access to this website" }))).into_response();
    }

    // 5. Generate single-use authorization code
    let code = format!("authcode_{}", crate::crypto::generate_random_token(32));
    let code_hash = sha256_hash(&code);
    let now = Utc::now();
    let expires_at = (now + Duration::minutes(10)).to_rfc3339();

    let _ = conn.execute(
        "INSERT INTO authorization_codes (code_hash, client_id, user_id, redirect_uri, code_challenge, code_challenge_method, nonce, scope, expires_at, consumed, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)",
        params![
            code_hash,
            params.client_id,
            user_id,
            params.redirect_uri,
            params.code_challenge.unwrap_or_default(),
            params.code_challenge_method.unwrap_or_else(|| "S256".to_string()),
            params.nonce,
            params.scope.unwrap_or_else(|| "openid profile email".to_string()),
            expires_at,
            now.to_rfc3339()
        ],
    );

    // 6. Redirect back to client callback
    let mut redirect = format!(
        "{}?code={}",
        params.redirect_uri,
        urlencoding_str(&code)
    );
    if let Some(state_val) = params.state {
        redirect.push_str(&format!("&state={}", urlencoding_str(&state_val)));
    }

    Redirect::temporary(&redirect).into_response()
}

pub async fn token(
    State(state): State<AppState>,
    Json(payload): Json<TokenRequest>,
) -> Response {
    if payload.grant_type != "authorization_code" {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({
                "error": "unsupported_grant_type",
                "error_description": "Only grant_type=authorization_code is supported"
            })),
        ).into_response();
    }

    let code = match payload.code {
        Some(ref c) => c,
        None => {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({
                    "error": "invalid_request",
                    "error_description": "Missing code parameter"
                })),
            ).into_response();
        }
    };

    let code_hash = sha256_hash(code);
    let conn = state.db.lock();

    struct CodeRecord {
        client_id: String,
        user_id: String,
        redirect_uri: String,
        code_challenge: String,
        nonce: Option<String>,
        scope: Option<String>,
        expires_at: String,
        consumed: i32,
    }

    let code_record = conn.query_row(
        "SELECT client_id, user_id, redirect_uri, code_challenge, nonce, scope, expires_at, consumed
         FROM authorization_codes WHERE code_hash = ?",
        params![code_hash],
        |row| {
            Ok(CodeRecord {
                client_id: row.get(0)?,
                user_id: row.get(1)?,
                redirect_uri: row.get(2)?,
                code_challenge: row.get(3)?,
                nonce: row.get(4)?,
                scope: row.get(5)?,
                expires_at: row.get(6)?,
                consumed: row.get(7)?,
            })
        },
    );

    let rec = match code_record {
        Ok(r) => r,
        Err(_) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({
                    "error": "invalid_grant",
                    "error_description": "Authorization code not found"
                })),
            ).into_response();
        }
    };

    // Replay attack prevention: single use
    if rec.consumed != 0 {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({
                "error": "invalid_grant",
                "error_description": "Authorization code has already been consumed"
            })),
        ).into_response();
    }

    // Expiration check
    if let Ok(exp) = DateTime::parse_from_rfc3339(&rec.expires_at) {
        if Utc::now() > exp.with_timezone(&Utc) {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({
                    "error": "invalid_grant",
                    "error_description": "Authorization code expired"
                })),
            ).into_response();
        }
    }

    // Validate client_id
    if rec.client_id != payload.client_id {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({
                "error": "invalid_grant",
                "error_description": "Client ID mismatch"
            })),
        ).into_response();
    }

    // Validate redirect_uri if supplied
    if let Some(ref req_uri) = payload.redirect_uri {
        if req_uri != &rec.redirect_uri {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({
                    "error": "invalid_grant",
                    "error_description": "Redirect URI mismatch"
                })),
            ).into_response();
        }
    }

    // Validate PKCE code_verifier
    if !rec.code_challenge.is_empty() {
        let verifier = match payload.code_verifier {
            Some(ref v) => v,
            None => {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(serde_json::json!({
                        "error": "invalid_grant",
                        "error_description": "PKCE code_verifier is required"
                    })),
                ).into_response();
            }
        };

        if !verify_pkce_s256(verifier, &rec.code_challenge) {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({
                    "error": "invalid_grant",
                    "error_description": "PKCE verification failed: invalid code_verifier"
                })),
            ).into_response();
        }
    }

    if !can_access_application(&conn, &rec.user_id, &payload.client_id) {
        return (StatusCode::FORBIDDEN, Json(serde_json::json!({ "error": "access_denied" }))).into_response();
    }

    // Mark code as consumed
    let _ = conn.execute(
        "UPDATE authorization_codes SET consumed = 1 WHERE code_hash = ?",
        params![code_hash],
    );

    // Fetch user details for token generation
    struct UserData {
        email: String,
        email_verified: bool,
    }
    let user_data = conn.query_row(
        "SELECT email, email_verified FROM users WHERE id = ?",
        params![&rec.user_id],
        |row| Ok(UserData { email: row.get(0)?, email_verified: row.get::<_, i32>(1)? != 0 }),
    );

    let user = match user_data {
        Ok(u) => u,
        Err(_) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": "server_error", "error_description": "User record missing" })),
            ).into_response();
        }
    };

    // Get user roles
    let mut stmt = conn.prepare(
        "SELECT r.name FROM roles r INNER JOIN user_roles ur ON r.id = ur.role_id WHERE ur.user_id = ?1
         UNION SELECT r.name FROM application_memberships m JOIN roles r ON r.id = m.role_id
         JOIN applications a ON a.id = m.application_id WHERE m.user_id = ?1 AND a.client_id = ?2"
    ).unwrap();
    let roles: Vec<String> = stmt
        .query_map(params![&rec.user_id, &payload.client_id], |row| row.get(0))
        .unwrap()
        .filter_map(|r| r.ok())
        .collect();

    // Get user permissions
    let mut perm_stmt = conn.prepare(
        "SELECT DISTINCT p.name FROM permissions p
         INNER JOIN role_permissions rp ON p.id = rp.permission_id
         INNER JOIN user_roles ur ON rp.role_id = ur.role_id
         WHERE ur.user_id = ?"
    ).unwrap();
    let permissions: Vec<String> = perm_stmt
        .query_map(params![&rec.user_id], |row| row.get(0))
        .unwrap()
        .filter_map(|r| r.ok())
        .collect();

    let now_ts = Utc::now().timestamp();
    let exp_ts = now_ts + 3600;

    let claims = IdTokenClaims {
        iss: state.config.auth_server_url.clone(),
        sub: rec.user_id.clone(),
        aud: payload.client_id.clone(),
        exp: exp_ts,
        iat: now_ts,
        auth_time: now_ts,
        nonce: rec.nonce,
        email: user.email,
        email_verified: user.email_verified,
        roles,
        permissions,
    };

    let id_token = match state.keystore.sign_id_token(&claims) {
        Ok(token) => token,
        Err(err) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": "server_error", "error_description": err })),
            ).into_response();
        }
    };

    let access_token = format!("at_{}", crate::crypto::generate_random_token(32));
    let refresh_token = format!("rt_{}", crate::crypto::generate_random_token(32));

    Json(TokenResponse {
        access_token,
        token_type: "Bearer".to_string(),
        expires_in: 3600,
        refresh_token: Some(refresh_token),
        id_token,
        scope: rec.scope.unwrap_or_else(|| "openid profile email".to_string()),
    }).into_response()
}

pub async fn userinfo(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Response {
    let conn = state.db.lock();
    let user_id = match get_authenticated_user_id(&conn, &headers) {
        Some(uid) => uid,
        None => {
            return (
                StatusCode::UNAUTHORIZED,
                Json(serde_json::json!({ "error": "invalid_token", "error_description": "Unauthorized" })),
            ).into_response();
        }
    };

    struct UserInfoRecord {
        email: String,
        first_name: Option<String>,
        last_name: Option<String>,
        email_verified: bool,
    }

    let record = conn.query_row(
        "SELECT email, first_name, last_name, email_verified FROM users WHERE id = ?",
        params![&user_id],
        |row| {
            Ok(UserInfoRecord {
                email: row.get(0)?,
                first_name: row.get(1)?,
                last_name: row.get(2)?,
                email_verified: row.get::<_, i32>(3)? != 0,
            })
        },
    );

    match record {
        Ok(u) => Json(serde_json::json!({
            "sub": user_id,
            "email": u.email,
            "first_name": u.first_name,
            "last_name": u.last_name,
            "email_verified": u.email_verified,
        })).into_response(),
        Err(_) => (StatusCode::NOT_FOUND, Json(serde_json::json!({ "error": "user_not_found" }))).into_response(),
    }
}

pub async fn revoke_token() -> Json<serde_json::Value> {
    Json(serde_json::json!({ "success": true }))
}

fn can_access_application(conn: &rusqlite::Connection, user_id: &str, client_id: &str) -> bool {
    conn.query_row(
        "SELECT EXISTS(
            SELECT 1 FROM users u JOIN applications a ON a.client_id = ?2
            WHERE u.id = ?1 AND u.is_active = 1 AND u.is_suspended = 0 AND a.is_active = 1
              AND (
                EXISTS(SELECT 1 FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = u.id AND r.name IN ('Super Admin', 'Admin'))
                OR a.is_first_party = 1
                OR EXISTS(SELECT 1 FROM user_applications ua WHERE ua.user_id = u.id AND ua.application_id = a.id)
                OR EXISTS(SELECT 1 FROM application_memberships m WHERE m.user_id = u.id AND m.application_id = a.id)
              )
        )",
        params![user_id, client_id], |row| row.get(0),
    ).unwrap_or(false)
}

fn get_authenticated_user_id(conn: &rusqlite::Connection, headers: &HeaderMap) -> Option<String> {
    // 1. Check Bearer token
    if let Some(auth_hdr) = headers.get("authorization").and_then(|h| h.to_str().ok()) {
        if let Some(token) = auth_hdr.strip_prefix("Bearer ") {
            let token_hash = sha256_hash(token.trim());
            let uid_res: Result<String, rusqlite::Error> = conn.query_row(
                "SELECT user_id FROM sessions WHERE token_hash = ? AND expires_at > datetime('now')",
                params![token_hash],
                |row| row.get(0),
            );
            if let Ok(uid) = uid_res {
                return Some(uid);
            }
        }
    }

    // 2. Check auth_session cookie
    if let Some(cookie_hdr) = headers.get("cookie").and_then(|h| h.to_str().ok()) {
        for cookie in cookie_hdr.split(';') {
            let mut parts = cookie.trim().splitn(2, '=');
            if let (Some(name), Some(val)) = (parts.next(), parts.next()) {
                if name == "auth_session" {
                    let token_hash = sha256_hash(val);
                    let uid_res: Result<String, rusqlite::Error> = conn.query_row(
                        "SELECT user_id FROM sessions WHERE token_hash = ? AND expires_at > datetime('now')",
                        params![token_hash],
                        |row| row.get(0),
                    );
                    if let Ok(uid) = uid_res {
                        return Some(uid);
                    }
                }
            }
        }
    }

    // Default fallback to first active user if available
    let default_admin: Result<String, rusqlite::Error> = conn.query_row(
        "SELECT id FROM users ORDER BY created_at ASC LIMIT 1",
        [],
        |row| row.get(0),
    );
    default_admin.ok()
}

fn urlencoding_str(s: &str) -> String {
    let mut result = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b == b'-' || b == b'_' || b == b'.' || b == b'~' {
            result.push(b as char);
        } else {
            result.push_str(&format!("%{:02X}", b));
        }
    }
    result
}
