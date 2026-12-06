use crate::{
    crypto::encrypt_aes_gcm,
    routes::oauth::AppState,
};
use axum::{
    extract::State,
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use chrono::Utc;
use rusqlite::params;
use serde::Deserialize;

#[derive(Debug, Deserialize)]
pub struct SaveProviderPayload {
    pub provider: String, // "google" or "github"
    pub enabled: bool,
    pub client_id: Option<String>,
    pub client_secret: Option<String>,
}

pub async fn get_providers_config(State(state): State<AppState>) -> Json<serde_json::Value> {
    let conn = state.db.lock();

    // Google
    let google_enabled: bool = conn
        .query_row("SELECT value FROM system_settings WHERE key = 'google_oauth_enabled'", [], |r| r.get::<_, String>(0))
        .map(|v| v == "true")
        .unwrap_or(!state.config.google_client_id.is_empty());

    let google_client_id: String = conn
        .query_row("SELECT value FROM system_settings WHERE key = 'google_oauth_client_id'", [], |r| r.get(0))
        .unwrap_or_else(|_| state.config.google_client_id.clone());

    let google_has_secret: bool = conn
        .query_row("SELECT value FROM system_settings WHERE key = 'google_oauth_client_secret_enc'", [], |r| r.get::<_, String>(0))
        .is_ok() || !state.config.google_client_secret.is_empty();

    // GitHub
    let github_enabled: bool = conn
        .query_row("SELECT value FROM system_settings WHERE key = 'github_oauth_enabled'", [], |r| r.get::<_, String>(0))
        .map(|v| v == "true")
        .unwrap_or(!state.config.github_client_id.is_empty());

    let github_client_id: String = conn
        .query_row("SELECT value FROM system_settings WHERE key = 'github_oauth_client_id'", [], |r| r.get(0))
        .unwrap_or_else(|_| state.config.github_client_id.clone());

    let github_has_secret: bool = conn
        .query_row("SELECT value FROM system_settings WHERE key = 'github_oauth_client_secret_enc'", [], |r| r.get::<_, String>(0))
        .is_ok() || !state.config.github_client_secret.is_empty();

    let base = &state.config.auth_server_url;

    Json(serde_json::json!({
        "google": {
            "enabled": google_enabled,
            "clientId": google_client_id,
            "hasClientSecret": google_has_secret,
            "callbackUrl": format!("{}/api/v1/auth/social/google/callback", base)
        },
        "github": {
            "enabled": github_enabled,
            "clientId": github_client_id,
            "hasClientSecret": github_has_secret,
            "callbackUrl": format!("{}/api/v1/auth/social/github/callback", base)
        }
    }))
}

pub async fn save_provider_config(
    State(state): State<AppState>,
    Json(payload): Json<SaveProviderPayload>,
) -> Response {
    let provider = payload.provider.to_lowercase();
    if provider != "google" && provider != "github" {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "Invalid provider. Must be google or github." })),
        ).into_response();
    }

    let conn = state.db.lock();
    let now = Utc::now().to_rfc3339();

    let enabled_key = format!("{}_oauth_enabled", provider);
    let client_id_key = format!("{}_oauth_client_id", provider);
    let secret_enc_key = format!("{}_oauth_client_secret_enc", provider);

    let _ = conn.execute(
        "INSERT OR REPLACE INTO system_settings (key, value, updated_at) VALUES (?, ?, ?)",
        params![enabled_key, if payload.enabled { "true" } else { "false" }, now],
    );

    if let Some(cid) = payload.client_id {
        let _ = conn.execute(
            "INSERT OR REPLACE INTO system_settings (key, value, updated_at) VALUES (?, ?, ?)",
            params![client_id_key, cid.trim(), now],
        );
    }

    if let Some(sec) = payload.client_secret {
        if !sec.trim().is_empty() {
            if let Ok(encrypted) = encrypt_aes_gcm(sec.trim(), &state.config.encryption_key) {
                let _ = conn.execute(
                    "INSERT OR REPLACE INTO system_settings (key, value, updated_at) VALUES (?, ?, ?)",
                    params![secret_enc_key, encrypted, now],
                );
            }
        }
    }

    Json(serde_json::json!({
        "success": true,
        "message": format!("{} configuration saved successfully", provider)
    })).into_response()
}
