use super::{auth::require_session_permission, oauth::AppState};
use axum::{extract::{MatchedPath, Request, State}, http::{Method, StatusCode}, middleware::Next, response::{IntoResponse, Response}};

pub async fn authorize(State(state): State<AppState>, request: Request, next: Next) -> Response {
    let path = request.extensions().get::<MatchedPath>().map(MatchedPath::as_str).unwrap_or_default();
    let method = request.method();
    let read = matches!(*method, Method::GET | Method::HEAD);
    let permission = match (path, method) {
        ("/api/v1/users", _) => "users:read",
        ("/api/v1/users/:id/applications", _) if read => "users:read",
        ("/api/v1/users/:id/applications" | "/api/v1/users/:id/applications/:app_id", _) => "users:update",
        ("/api/v1/users/:id", &Method::DELETE) => "users:delete",
        ("/api/v1/users/:id", &Method::PUT) => "settings:update",
        ("/api/v1/users/:id", _) => "users:update",
        ("/api/v1/invitations", _) if read => "invitations:read",
        ("/api/v1/invitations/:id", &Method::DELETE) => "invitations:revoke",
        ("/api/v1/invitations" | "/api/v1/invitations/bulk" | "/api/v1/invitations/:id/resend", _) => "invitations:create",
        ("/api/v1/applications", _) if read => "applications:read",
        ("/api/v1/applications", &Method::POST) => "applications:create",
        ("/api/v1/applications/:id", &Method::DELETE) => "applications:delete",
        ("/api/v1/applications/:id", _) => "applications:update",
        ("/api/v1/roles" | "/api/v1/roles/permissions", _) if read => "roles:read",
        ("/api/v1/roles" | "/api/v1/roles/:id", _) => "settings:update",
        ("/api/v1/audit/logs" | "/api/v1/stats/overview", _) => "audit:read",
        ("/api/v1/sessions", _) => "sessions:read",
        ("/api/v1/sessions/:id", _) => "sessions:revoke",
        _ if path.starts_with("/api/v1/email/") || path.starts_with("/api/v1/settings/") || path == "/api/v1/providers/config" => {
            if read { "settings:read" } else { "settings:update" }
        }
        _ => return StatusCode::FORBIDDEN.into_response(),
    };
    let result = require_session_permission(&state.db.lock(), request.headers(), permission);
    match result {
        Ok(()) => next.run(request).await,
        Err(status) => status.into_response(),
    }
}
