use super::auth::require_session_permission;
use crate::{
    email::{email_designs, EmailService},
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
use serde::Deserialize;

#[derive(Debug, Deserialize)]
pub struct SendTestEmailPayload {
    pub to: Option<String>,
    #[serde(alias = "targetEmail")]
    pub target_email: Option<String>,
    pub email: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct UpdateTemplatePayload {
    pub subject: Option<String>,
    #[serde(alias = "htmlBody", alias = "html_body")]
    pub html_body: Option<String>,
    #[serde(alias = "textBody", alias = "text_body")]
    pub text_body: Option<String>,
}

pub async fn get_email_settings(State(state): State<AppState>) -> Json<serde_json::Value> {
    let has_api_key = state.config.email_api_key.is_some();

    let obj = serde_json::json!({
        "emailApiUrl": state.config.email_api_url,
        "hasPassword": has_api_key,
        "hasApiKey": has_api_key,
        "provider": "http_api",
        "isEnvManaged": true,
        "source": "environment"
    });

    Json(serde_json::json!({
        "settings": obj,
        "config": obj
    }))
}

pub async fn save_email_settings(
    State(_state): State<AppState>,
    Json(_payload): Json<serde_json::Value>,
) -> Response {
    (
        StatusCode::BAD_REQUEST,
        Json(serde_json::json!({
            "error": "Email settings are strictly managed via environment variables (.env). Please edit EMAIL_API_URL and EMAIL_API_KEY in your root .env file."
        })),
    ).into_response()
}

pub async fn send_test_email(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<SendTestEmailPayload>,
) -> Response {
    if let Err(status) = require_session_permission(&state.db.lock(), &headers, "settings:update") {
        return status.into_response();
    }
    let target = payload.to
        .or(payload.target_email)
        .or(payload.email)
        .unwrap_or_default();

    let target = target.trim();
    if target.is_empty() {
        return (StatusCode::BAD_REQUEST, Json(serde_json::json!({ "error": "Recipient email address is required" }))).into_response();
    }

    let email_service = EmailService::new(state.config.clone(), state.db.clone());
    let test = &email_designs().smtp_test;

    match email_service.send_email(target, &test.subject, "test", &test.html_body, &test.text_body).await {
        Ok(_) => Json(serde_json::json!({ "success": true, "message": format!("Test email successfully sent to {}", target) })).into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(serde_json::json!({ "error": e }))).into_response(),
    }
}

pub async fn list_email_logs(State(state): State<AppState>) -> Json<serde_json::Value> {
    let conn = state.db.lock();
    let mut stmt = match conn.prepare("SELECT id, recipient, subject, template, status, error, created_at FROM email_logs ORDER BY created_at DESC LIMIT 50") {
        Ok(s) => s,
        Err(_) => return Json(serde_json::json!({ "logs": [], "deliveries": [] })),
    };

    let logs: Vec<serde_json::Value> = stmt
        .query_map([], |row| {
            let id: String = row.get(0)?;
            let recipient: String = row.get(1)?;
            let subject: String = row.get(2)?;
            let template: String = row.get(3)?;
            let status: String = row.get(4)?;
            let error: Option<String> = row.get(5)?;
            let created_at: String = row.get(6)?;
            Ok(serde_json::json!({
                "id": id,
                "recipient": recipient,
                "subject": subject,
                "template": template.clone(),
                "templateType": template,
                "status": status,
                "error": error,
                "created_at": created_at.clone(),
                "createdAt": created_at,
            }))
        })
        .unwrap()
        .flatten()
        .collect();

    Json(serde_json::json!({ "logs": logs, "deliveries": logs }))
}

pub async fn list_email_templates(State(state): State<AppState>) -> Json<serde_json::Value> {
    let conn = state.db.lock();
    let mut stmt = match conn.prepare(
        "SELECT type, name, subject, html_body, text_body, updated_at 
         FROM email_templates 
         ORDER BY CASE type 
            WHEN 'INVITATION' THEN 1 
            WHEN 'PASSWORD_RESET' THEN 2 
            WHEN 'EMAIL_VERIFICATION' THEN 3 
            WHEN 'PASSWORD_CHANGED' THEN 4 
            WHEN 'NEW_LOGIN' THEN 5 
            WHEN 'ACCOUNT_SUSPENDED' THEN 6 
            ELSE 7 END"
    ) {
        Ok(s) => s,
        Err(_) => return Json(serde_json::json!({ "templates": [] })),
    };

    let templates: Vec<serde_json::Value> = stmt
        .query_map([], |row| {
            let t_type: String = row.get(0)?;
            let name: String = row.get(1)?;
            let subject: String = row.get(2)?;
            let html_body: String = row.get(3)?;
            let text_body: String = row.get(4)?;
            let updated_at: String = row.get(5)?;

            let key = t_type.to_lowercase();
            let variables = email_designs().templates.get(&t_type).map(|template| &template.variables);

            Ok(serde_json::json!({
                "type": t_type,
                "key": key,
                "name": name,
                "subject": subject,
                "htmlBody": html_body.clone(),
                "html_body": html_body,
                "textBody": text_body.clone(),
                "text_body": text_body,
                "variables": variables,
                "updatedAt": updated_at.clone(),
                "updated_at": updated_at
            }))
        })
        .unwrap()
        .flatten()
        .collect();

    Json(serde_json::json!({ "templates": templates }))
}

pub async fn update_email_template(
    State(state): State<AppState>,
    Path(template_type): Path<String>,
    headers: HeaderMap,
    Json(payload): Json<UpdateTemplatePayload>,
) -> Response {
    let conn = state.db.lock();
    if let Err(status) = require_session_permission(&conn, &headers, "settings:update") {
        return status.into_response();
    }
    let now = Utc::now().to_rfc3339();
    let upper_type = template_type.to_uppercase();

    if payload.subject.is_none() && payload.html_body.is_none() && payload.text_body.is_none() {
        return (StatusCode::BAD_REQUEST, Json(serde_json::json!({ "error": "No fields provided to update" }))).into_response();
    }
    match conn.execute(
        "UPDATE email_templates SET subject = COALESCE(?, subject), html_body = COALESCE(?, html_body),
         text_body = COALESCE(?, text_body), updated_at = ? WHERE type = ?",
        params![payload.subject, payload.html_body, payload.text_body, now, upper_type],
    ) {
        Ok(0) => StatusCode::NOT_FOUND.into_response(),
        Ok(_) => Json(serde_json::json!({ "success": true, "message": "Email template updated successfully" })).into_response(),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}
