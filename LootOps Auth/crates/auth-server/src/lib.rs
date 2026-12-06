pub mod config;
pub mod crypto;
pub mod db;
pub mod email;
pub mod keystore;
pub mod models;
pub mod routes;

use axum::{
    routing::{delete, get, patch, post, put},
    Json, Router,
};
use config::Config;
use db::init_db;
use keystore::KeyStore;
use routes::oauth::AppState;
use std::sync::Arc;
use tower_http::cors::CorsLayer;

pub fn build_app(config: Arc<Config>) -> Result<Router, Box<dyn std::error::Error>> {
    let db = init_db(&config)?;
    let keystore = KeyStore::new();

    let state = AppState {
        config: config.clone(),
        db,
        keystore,
    };

    let cors = CorsLayer::new()
        .allow_origin(tower_http::cors::AllowOrigin::mirror_request())
        .allow_methods([
            axum::http::Method::GET,
            axum::http::Method::POST,
            axum::http::Method::PUT,
            axum::http::Method::DELETE,
            axum::http::Method::OPTIONS,
        ])
        .allow_headers([
            axum::http::header::AUTHORIZATION,
            axum::http::header::CONTENT_TYPE,
            axum::http::header::ACCEPT,
            axum::http::header::COOKIE,
        ])
        .allow_credentials(true);

    let public = Router::new()
        // Health
        .route("/health", get(|| async { Json(serde_json::json!({ "status": "healthy", "engine": "rust-axum" })) }))
        .route("/api/health", get(|| async { Json(serde_json::json!({ "status": "healthy", "engine": "rust-axum" })) }))
        
        // OAuth 2.0 / OpenID Connect Discovery & PKCE Endpoints
        .route("/.well-known/openid-configuration", get(routes::oauth::get_openid_configuration))
        .route("/.well-known/jwks.json", get(routes::oauth::get_jwks))
        .route("/oauth/authorize", get(routes::oauth::authorize))
        .route("/oauth/token", post(routes::oauth::token))
        .route("/oauth/userinfo", get(routes::oauth::userinfo))
        .route("/oauth/revoke", post(routes::oauth::revoke_token))

        // Authentication API
        .route("/api/v1/auth/login", post(routes::auth::login))
        .route("/api/v1/auth/register", post(routes::auth::register))
        .route("/api/v1/auth/invitation/accept", post(routes::auth::register))
        .route("/api/v1/auth/invitation/validate", get(routes::invitations::verify_invitation))
        .route("/api/v1/auth/me", get(routes::auth::me))
        .route("/api/v1/auth/profile", patch(routes::account::update_profile))
        .route("/api/v1/auth/sessions", get(routes::account::list_sessions))
        .route("/api/v1/auth/sessions/:id", delete(routes::account::revoke_session))
        .route("/api/v1/auth/logout", post(routes::auth::logout))
        .route("/api/v1/auth/providers", get(routes::auth::get_providers))
        .route("/api/v1/auth/forgot-password", post(routes::auth::forgot_password))
        .route("/api/v1/auth/reset-password", post(routes::auth::reset_password))
        .route("/api/v1/invitations/verify", get(routes::invitations::verify_invitation));

    let admin = Router::new()
        // Users Management
        .route("/api/v1/users", get(routes::users::list_users))
        .route("/api/v1/users/:id", put(routes::users::update_user).patch(routes::users::update_profile).delete(routes::users::delete_user))
        .route("/api/v1/users/:id/applications", get(routes::users::get_user_applications).post(routes::users::assign_user_application))
        .route("/api/v1/users/:id/applications/:app_id", delete(routes::users::remove_user_application))

        // Invitations Management
        .route("/api/v1/invitations", get(routes::invitations::list_invitations).post(routes::invitations::create_invitation))
        .route("/api/v1/invitations/bulk", post(routes::invitations::bulk_invitations))
        .route("/api/v1/invitations/:id", delete(routes::invitations::revoke_invitation))
        .route("/api/v1/invitations/:id/resend", post(routes::invitations::resend_invitation))

        // Applications Management
        .route("/api/v1/applications", get(routes::applications::list_applications).post(routes::applications::create_application))
        .route("/api/v1/applications/:id", put(routes::applications::update_application).delete(routes::applications::delete_application))

        // Roles & Permissions Management
        .route("/api/v1/roles", get(routes::roles::list_roles).post(routes::roles::create_role))
        .route("/api/v1/roles/permissions", get(routes::roles::list_permissions))
        .route("/api/v1/roles/:id", put(routes::roles::update_role).delete(routes::roles::delete_role))

        // Dynamic OAuth Providers Config
        .route("/api/v1/providers/config", get(routes::providers::get_providers_config).post(routes::providers::save_provider_config))

        // Rate Limit & Platform Settings
        .route("/api/v1/settings/rate-limit", get(routes::settings::get_rate_limit_settings).post(routes::settings::save_rate_limit_settings))

        // Email Settings & Logs
        .route("/api/v1/email/settings", get(routes::email_mgmt::get_email_settings).post(routes::email_mgmt::save_email_settings))
        .route("/api/v1/email/config", get(routes::email_mgmt::get_email_settings).post(routes::email_mgmt::save_email_settings))
        .route("/api/v1/email/test", post(routes::email_mgmt::send_test_email))
        .route("/api/v1/email/logs", get(routes::email_mgmt::list_email_logs))
        .route("/api/v1/email/deliveries", get(routes::email_mgmt::list_email_logs))
        .route("/api/v1/email/templates", get(routes::email_mgmt::list_email_templates))
        .route("/api/v1/email/templates/:type", patch(routes::email_mgmt::update_email_template).put(routes::email_mgmt::update_email_template))

        // Audit Logs, Sessions & System Stats
        .route("/api/v1/audit/logs", get(routes::audit_stats::list_audit_logs))
        .route("/api/v1/stats/overview", get(routes::audit_stats::get_stats_overview))
        .route("/api/v1/sessions", get(routes::audit_stats::list_sessions))
        .route("/api/v1/sessions/:id", delete(routes::audit_stats::revoke_session))
        .route_layer(axum::middleware::from_fn_with_state(state.clone(), routes::admin_access::authorize));

    let app = public.merge(admin)
        .layer(cors)
        .with_state(state);

    Ok(app)
}
