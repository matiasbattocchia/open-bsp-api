use rand::RngCore;
use serde::{Deserialize, Serialize};
use std::{env, fs, path::Path};

#[derive(Debug, Clone)]
pub struct Config {
    pub port: u16,
    pub app_url: String,
    pub auth_server_url: String,
    pub database_path: String,
    pub cookie_secret: String,
    pub encryption_key: [u8; 32],
    pub super_admin_email: String,
    pub super_admin_password: Option<String>,
    pub email_api_url: String,
    pub email_api_key: Option<String>,
    pub google_client_id: String,
    pub google_client_secret: String,
    pub github_client_id: String,
    pub github_client_secret: String,
}

impl Config {
    pub fn from_env() -> Self {
        dotenvy::dotenv().ok();
        dotenvy::from_filename_override(".env.local").ok();

        let port = env::var("PORT")
            .ok()
            .and_then(|p| p.parse().ok())
            .unwrap_or(4000);

        let app_url = env::var("APP_URL").or_else(|_| env::var("FRONTEND_URL"))
            .unwrap_or_else(|_| "http://localhost:3000".to_string());
        let auth_server_url = env::var("AUTH_SERVER_URL")
            .unwrap_or_else(|_| app_url.clone());
        let database_path = env::var("DATABASE_PATH").unwrap_or_else(|_| "./auth.db".to_string());
        let secrets_path = Path::new(&database_path)
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."))
            .join(".auth-secrets.json");
        let (auto_cookie_secret, auto_encryption_key) = load_or_generate_secrets(&secrets_path);

        let cookie_secret = env::var("COOKIE_SECRET")
            .or_else(|_| env::var("SESSION_SECRET"))
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(auto_cookie_secret);

        let raw_key = env::var("ENCRYPTION_KEY")
            .or_else(|_| env::var("APP_ENCRYPTION_KEY"))
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(auto_encryption_key);
        
        let mut encryption_key = [0u8; 32];
        if let Ok(bytes) = hex::decode(&raw_key) {
            if bytes.len() == 32 {
                encryption_key.copy_from_slice(&bytes);
            }
        }

        let super_admin_email = env::var("SUPER_ADMIN_EMAIL")
            .unwrap_or_else(|_| "setupg98@gmail.com".to_string());
        let super_admin_password = env::var("SUPER_ADMIN_PASSWORD")
            .ok()
            .filter(|p| !p.trim().is_empty());

        let email_api_url = env::var("EMAIL_API_URL")
            .ok()
            .map(|u| u.trim().to_string())
            .filter(|u| !u.is_empty())
            .unwrap_or_else(|| "https://mail.subhanh.com/api/v1/emails/send".to_string());
        let email_api_key = env::var("EMAIL_API_KEY")
            .ok()
            .map(|k| k.trim().to_string())
            .filter(|k| !k.is_empty() && k != "YOUR_API_KEY");

        let google_client_id = env::var("GOOGLE_CLIENT_ID").unwrap_or_default();
        let google_client_secret = env::var("GOOGLE_CLIENT_SECRET").unwrap_or_default();
        let github_client_id = env::var("GITHUB_CLIENT_ID").unwrap_or_default();
        let github_client_secret = env::var("GITHUB_CLIENT_SECRET").unwrap_or_default();

        Self {
            port,
            app_url,
            auth_server_url,
            database_path,
            cookie_secret,
            encryption_key,
            super_admin_email,
            super_admin_password,
            email_api_url,
            email_api_key,
            google_client_id,
            google_client_secret,
            github_client_id,
            github_client_secret,
        }
    }
}

#[derive(Serialize, Deserialize)]
struct PersistedSecrets {
    cookie_secret: String,
    encryption_key: String,
}

fn random_hex_32() -> String {
    let mut bytes = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut bytes);
    hex::encode(bytes)
}

fn load_or_generate_secrets(path: &Path) -> (String, String) {
    if let Ok(raw) = fs::read_to_string(path) {
        if let Ok(parsed) = serde_json::from_str::<PersistedSecrets>(&raw) {
            if !parsed.cookie_secret.is_empty() && parsed.encryption_key.len() == 64 {
                return (parsed.cookie_secret, parsed.encryption_key);
            }
        }
    }

    let secrets = PersistedSecrets {
        cookie_secret: random_hex_32(),
        encryption_key: random_hex_32(),
    };

    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(json) = serde_json::to_string_pretty(&secrets) {
        let _ = fs::write(path, json);
    }

    (secrets.cookie_secret, secrets.encryption_key)
}
