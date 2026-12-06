use crate::{config::Config, crypto::sha256_hash, db::DbPool};
use chrono::Utc;
use rusqlite::{params, Row};
use serde::Deserialize;
use std::{collections::BTreeMap, sync::{Arc, OnceLock}};
use tracing::{error, info};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct EmailContent {
    pub subject: String,
    pub html_body: String,
    pub text_body: String,
}

impl EmailContent {
    pub fn from_row(row: &Row) -> rusqlite::Result<Self> {
        Ok(Self { subject: row.get(0)?, html_body: row.get(1)?, text_body: row.get(2)? })
    }

    pub fn fingerprint(&self) -> String {
        let fields = [&self.subject, &self.html_body, &self.text_body]
            .map(|field| field.trim().replace("\r\n", "\n"));
        sha256_hash(&fields.join("\0"))
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct EmailTemplate {
    pub name: String,
    pub variables: Vec<String>,
    pub legacy_fingerprints: Vec<String>,
    #[serde(flatten)]
    pub content: EmailContent,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct EmailDesigns {
    pub templates: BTreeMap<String, EmailTemplate>,
    pub smtp_test: EmailContent,
}

pub(crate) fn email_designs() -> &'static EmailDesigns {
    static DESIGNS: OnceLock<EmailDesigns> = OnceLock::new();
    DESIGNS.get_or_init(|| serde_json::from_str(include_str!(
        "../../../packages/backend/src/services/default-email-templates.json"
    )).expect("bundled email designs must be valid"))
}

fn render(template: &str, variables: &[(&str, &str)], html: bool) -> String {
    let mut output = String::with_capacity(template.len());
    let mut remaining = template;
    while let Some((prefix, token)) = remaining.split_once("{{") {
        let Some((key, suffix)) = token.split_once("}}") else { break };
        output.push_str(prefix);
        if let Some((_, value)) = variables.iter().find(|(name, _)| *name == key.trim()) {
            if html {
                output.push_str(&value.replace('&', "&amp;").replace('<', "&lt;")
                    .replace('>', "&gt;").replace('"', "&quot;").replace('\'', "&#39;"));
            } else {
                output.push_str(value);
            }
        } else {
            output.push_str("{{");
            output.push_str(key);
            output.push_str("}}");
        }
        remaining = suffix;
    }
    output.push_str(remaining);
    output
}

pub struct EmailService {
    config: Arc<Config>,
    db: DbPool,
}

impl EmailService {
    pub fn new(config: Arc<Config>, db: DbPool) -> Self {
        Self { config, db }
    }

    pub async fn send_email(
        &self,
        to: &str,
        subject: &str,
        template: &str,
        html_body: &str,
        _text_body: &str,
    ) -> Result<(), String> {
        let Some(api_key) = &self.config.email_api_key else {
            info!(to = to, subject = subject, "EMAIL_API_KEY not configured; logging email output locally");
            self.log_email(to, subject, template, "delivered", None);
            return Ok(());
        };

        let client = reqwest::Client::new();
        let payload = serde_json::json!({
            "to": to,
            "subject": subject,
            "html": html_body,
        });

        let response = client
            .post(&self.config.email_api_url)
            .bearer_auth(api_key)
            .json(&payload)
            .send()
            .await;

        match response {
            Ok(res) if res.status().is_success() => {
                info!(to = to, subject = subject, "Email successfully dispatched via HTTP API");
                self.log_email(to, subject, template, "delivered", None);
                Ok(())
            }
            Ok(res) => {
                let status = res.status();
                let body = res.text().await.unwrap_or_default();
                let msg = format!("Email API returned {}: {}", status, body);
                error!(to = to, status = %status, body = %body, "Failed to send email via HTTP API");
                self.log_email(to, subject, template, "failed", Some(&msg));
                Err(msg)
            }
            Err(err) => {
                let msg = format!("Email API request failed: {}", err);
                error!(to = to, error = %err, "Failed to send email via HTTP API");
                self.log_email(to, subject, template, "failed", Some(&msg));
                Err(msg)
            }
        }
    }

    fn log_email(&self, recipient: &str, subject: &str, template: &str, status: &str, error: Option<&str>) {
        let conn = self.db.lock();
        let id = format!("elog_{}", uuid::Uuid::new_v4());
        let now = Utc::now().to_rfc3339();
        let _ = conn.execute(
            "INSERT INTO email_logs (id, recipient, subject, template, status, error, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)",
            params![id, recipient, subject, template, status, error, now],
        );
    }

    async fn send_template(&self, to: &str, kind: &str, variables: &[(&str, &str)]) -> Result<(), String> {
        let default = email_designs().templates.get(kind).ok_or("Unknown email template")?;
        let saved = self.db.lock().query_row(
            "SELECT subject, html_body, text_body FROM email_templates WHERE type = ?",
            [kind],
            EmailContent::from_row,
        ).ok();
        let template = saved.as_ref().unwrap_or(&default.content);
        let subject = render(&template.subject, variables, false).replace(['\r', '\n'], " ");
        let html = render(&template.html_body, variables, true);
        let text = render(&template.text_body, variables, false);
        self.send_email(to, &subject, &kind.to_lowercase(), &html, &text).await
    }

    pub async fn send_invitation_email(
        &self,
        to: &str,
        invite_url: &str,
        role_name: &str,
        expires_at: &str,
    ) -> Result<(), String> {
        let expiry = chrono::DateTime::parse_from_rfc3339(expires_at)
            .map(|value| value.with_timezone(&Utc).format("%b %-d, %Y at %H:%M UTC").to_string())
            .unwrap_or_else(|_| expires_at.to_string());
        self.send_template(to, "INVITATION", &[
            ("appName", "LootOps Auth"), ("invitationUrl", invite_url),
            ("roleName", role_name), ("expiresAt", &expiry),
        ]).await
    }

    pub async fn send_password_reset_email(&self, to: &str, reset_url: &str) -> Result<(), String> {
        self.send_template(to, "PASSWORD_RESET", &[("appName", "LootOps Auth"), ("resetUrl", reset_url)]).await
    }
}
