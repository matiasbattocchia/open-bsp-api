use crate::{
    config::Config,
    crypto::hash_password,
};
use chrono::Utc;
use parking_lot::Mutex;
use rusqlite::{params, Connection, OptionalExtension};
use std::sync::Arc;

pub type DbPool = Arc<Mutex<Connection>>;

pub const ALL_PERMISSIONS: &[(&str, &str, &str)] = &[
    ("users:read", "View users and their profiles", "users"),
    ("users:create", "Create new user accounts", "users"),
    ("users:update", "Update user information and status", "users"),
    ("users:delete", "Permanently delete user accounts", "users"),
    ("invitations:create", "Send invitations to new users", "invitations"),
    ("invitations:read", "View pending and past invitations", "invitations"),
    ("invitations:revoke", "Revoke pending invitations", "invitations"),
    ("roles:read", "View roles and their assigned permissions", "roles"),
    ("roles:manage", "Create, edit, and assign roles", "roles"),
    ("applications:read", "View registered client applications", "applications"),
    ("applications:create", "Register new client applications", "applications"),
    ("applications:update", "Update client application settings", "applications"),
    ("applications:delete", "Delete client applications", "applications"),
    ("sessions:read", "View active user sessions", "sessions"),
    ("sessions:revoke", "Revoke active user sessions", "sessions"),
    ("audit:read", "View security and compliance audit logs", "audit"),
    ("settings:read", "View platform and email settings", "settings"),
    ("settings:update", "Modify platform, email, and security settings", "settings"),
];

pub fn init_db(config: &Config) -> Result<DbPool, Box<dyn std::error::Error>> {
    let conn = Connection::open(&config.database_path)?;

    // Enable WAL mode and foreign keys for high concurrent performance
    conn.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA synchronous = NORMAL;
         PRAGMA foreign_keys = ON;",
    )?;

    // Create database schema
    conn.execute_batch(
        "
        CREATE TABLE IF NOT EXISTS users (
            id TEXT PRIMARY KEY,
            email TEXT UNIQUE NOT NULL,
            password_hash TEXT,
            first_name TEXT,
            last_name TEXT,
            avatar_url TEXT,
            email_verified INTEGER NOT NULL DEFAULT 0,
            is_active INTEGER NOT NULL DEFAULT 1,
            is_suspended INTEGER NOT NULL DEFAULT 0,
            suspended_reason TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS password_reset_tokens (
            token_hash TEXT PRIMARY KEY,
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            expires_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS password_reset_tokens_user_id ON password_reset_tokens(user_id);

        CREATE TABLE IF NOT EXISTS roles (
            id TEXT PRIMARY KEY,
            name TEXT UNIQUE NOT NULL,
            description TEXT,
            is_system INTEGER NOT NULL DEFAULT 0,
            priority INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS permissions (
            id TEXT PRIMARY KEY,
            name TEXT UNIQUE NOT NULL,
            description TEXT,
            category TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS role_permissions (
            role_id TEXT NOT NULL,
            permission_id TEXT NOT NULL,
            PRIMARY KEY (role_id, permission_id),
            FOREIGN KEY (role_id) REFERENCES roles(id) ON DELETE CASCADE,
            FOREIGN KEY (permission_id) REFERENCES permissions(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS user_roles (
            user_id TEXT NOT NULL,
            role_id TEXT NOT NULL,
            PRIMARY KEY (user_id, role_id),
            FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
            FOREIGN KEY (role_id) REFERENCES roles(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS applications (
            id TEXT PRIMARY KEY,
            client_id TEXT UNIQUE NOT NULL,
            client_secret_hash TEXT,
            name TEXT NOT NULL,
            description TEXT,
            client_type TEXT NOT NULL DEFAULT 'public',
            is_first_party INTEGER NOT NULL DEFAULT 0,
            is_active INTEGER NOT NULL DEFAULT 1,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS application_redirect_uris (
            id TEXT PRIMARY KEY,
            application_id TEXT NOT NULL,
            uri TEXT NOT NULL,
            FOREIGN KEY (application_id) REFERENCES applications(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS invitations (
            id TEXT PRIMARY KEY,
            email TEXT NOT NULL,
            token_hash TEXT UNIQUE NOT NULL,
            role_id TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'pending',
            expires_at TEXT NOT NULL,
            accepted_at TEXT,
            created_at TEXT NOT NULL,
            FOREIGN KEY (role_id) REFERENCES roles(id)
        );

        CREATE TABLE IF NOT EXISTS invitation_applications (
            invitation_id TEXT NOT NULL,
            application_id TEXT NOT NULL,
            PRIMARY KEY (invitation_id, application_id),
            FOREIGN KEY (invitation_id) REFERENCES invitations(id) ON DELETE CASCADE,
            FOREIGN KEY (application_id) REFERENCES applications(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS user_applications (
            user_id TEXT NOT NULL,
            application_id TEXT NOT NULL,
            created_at TEXT NOT NULL,
            PRIMARY KEY (user_id, application_id),
            FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
            FOREIGN KEY (application_id) REFERENCES applications(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS application_scoped_users (
            user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS application_memberships (
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            application_id TEXT NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
            role_id TEXT NOT NULL REFERENCES roles(id),
            PRIMARY KEY (user_id, application_id)
        );

        CREATE TABLE IF NOT EXISTS sessions (
            id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL,
            token_hash TEXT UNIQUE NOT NULL,
            ip_address TEXT,
            user_agent TEXT,
            expires_at TEXT NOT NULL,
            created_at TEXT NOT NULL,
            FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS authorization_codes (
            code_hash TEXT PRIMARY KEY,
            client_id TEXT NOT NULL,
            user_id TEXT NOT NULL,
            redirect_uri TEXT NOT NULL,
            code_challenge TEXT NOT NULL,
            code_challenge_method TEXT NOT NULL,
            nonce TEXT,
            scope TEXT,
            expires_at TEXT NOT NULL,
            consumed INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS system_settings (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS email_logs (
            id TEXT PRIMARY KEY,
            recipient TEXT NOT NULL,
            subject TEXT NOT NULL,
            template TEXT NOT NULL,
            status TEXT NOT NULL,
            error TEXT,
            created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS email_templates (
            type TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            subject TEXT NOT NULL,
            html_body TEXT NOT NULL,
            text_body TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS audit_logs (
            id TEXT PRIMARY KEY,
            user_id TEXT,
            user_email TEXT,
            action TEXT NOT NULL,
            resource TEXT NOT NULL,
            details TEXT,
            ip_address TEXT,
            user_agent TEXT,
            status TEXT NOT NULL,
            created_at TEXT NOT NULL
        );
        ",
    )?;

    let has_avatar_url: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('users') WHERE name = 'avatar_url')",
        [],
        |row| row.get(0),
    )?;
    if !has_avatar_url {
        conn.execute("ALTER TABLE users ADD COLUMN avatar_url TEXT", [])?;
    }

    // Seed permissions
    for (name, desc, cat) in ALL_PERMISSIONS {
        conn.execute(
            "INSERT OR IGNORE INTO permissions (id, name, description, category) VALUES (?, ?, ?, ?)",
            params![format!("perm_{}", name), name, desc, cat],
        )?;
    }

    // Seed roles
    let now = Utc::now().to_rfc3339();
    let roles = [
        ("role_super_admin", "Super Admin", "Full, unrestricted access to the entire platform", 1, 100),
        ("role_admin", "Admin", "Administrative access without server-level settings override", 1, 80),
        ("role_manager", "Manager", "Team and application management, can invite users and configure apps", 1, 65),
        ("role_developer", "Developer", "Application integration and API management", 1, 50),
        ("role_moderator", "Moderator", "User and session moderation, can inspect audit logs and active logins", 1, 40),
        ("role_support", "Support Agent", "Customer support access, can inspect user profiles and verify status", 1, 30),
        ("role_auditor", "Auditor", "Read-only compliance access to users, roles, applications, and audit logs", 1, 20),
        ("role_member", "Member", "Standard user access to assigned applications", 1, 10),
    ];

    for (id, name, desc, is_sys, priority) in roles {
        conn.execute(
            "INSERT OR IGNORE INTO roles (id, name, description, is_system, priority, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)",
            params![id, name, desc, is_sys, priority, now, now],
        )?;
    }

    // Assign all permissions to Super Admin
    conn.execute(
        "INSERT OR IGNORE INTO role_permissions (role_id, permission_id)
         SELECT 'role_super_admin', id FROM permissions",
        [],
    )?;

    // Assign standard permissions to Admin
    conn.execute(
        "INSERT OR IGNORE INTO role_permissions (role_id, permission_id)
         SELECT 'role_admin', id FROM permissions 
         WHERE name NOT IN ('settings:update')",
        [],
    )?;

    // Assign manager permissions
    conn.execute(
        "INSERT OR IGNORE INTO role_permissions (role_id, permission_id)
         SELECT 'role_manager', id FROM permissions 
         WHERE name IN ('users:read', 'users:update', 'invitations:create', 'invitations:read', 'invitations:revoke', 'applications:read', 'applications:update', 'audit:read')",
        [],
    )?;

    // Assign developer permissions
    conn.execute(
        "INSERT OR IGNORE INTO role_permissions (role_id, permission_id)
         SELECT 'role_developer', id FROM permissions 
         WHERE name IN ('applications:read', 'applications:create', 'applications:update', 'audit:read')",
        [],
    )?;

    // Assign moderator permissions
    conn.execute(
        "INSERT OR IGNORE INTO role_permissions (role_id, permission_id)
         SELECT 'role_moderator', id FROM permissions 
         WHERE name IN ('users:read', 'users:update', 'sessions:read', 'sessions:revoke', 'audit:read')",
        [],
    )?;

    // Assign support agent permissions
    conn.execute(
        "INSERT OR IGNORE INTO role_permissions (role_id, permission_id)
         SELECT 'role_support', id FROM permissions 
         WHERE name IN ('users:read', 'invitations:read', 'sessions:read')",
        [],
    )?;

    // Assign auditor permissions
    conn.execute(
        "INSERT OR IGNORE INTO role_permissions (role_id, permission_id)
         SELECT 'role_auditor', id FROM permissions 
         WHERE name IN ('users:read', 'roles:read', 'applications:read', 'sessions:read', 'audit:read', 'settings:read')",
        [],
    )?;

    // Seed Super Admin User if none exists
    let admin_exists: bool = conn.query_row(
        "SELECT COUNT(*) FROM users WHERE id = 'user_superadmin' OR email = ?",
        params![&config.super_admin_email],
        |row| row.get::<_, i64>(0),
    ).map(|c| c > 0).unwrap_or(false);

    if !admin_exists {
        let admin_id = "user_superadmin";
        let hash: Option<String> = config.super_admin_password.as_deref().and_then(|p| {
            if p.trim().is_empty() {
                None
            } else {
                hash_password(p).ok()
            }
        });
        conn.execute(
            "INSERT INTO users (id, email, password_hash, first_name, last_name, email_verified, is_active, created_at, updated_at)
             VALUES (?, ?, ?, 'System', 'Administrator', 1, 1, ?, ?)",
            params![admin_id, &config.super_admin_email, hash, now, now],
        )?;

        conn.execute(
            "INSERT OR IGNORE INTO user_roles (user_id, role_id) VALUES (?, 'role_super_admin')",
            params![admin_id],
        )?;
    } else {
        // Ensure super admin email is up to date
        let _ = conn.execute(
            "UPDATE users SET email = ? WHERE id = 'user_superadmin'",
            params![&config.super_admin_email],
        );
    }

    // Seed Default Public Example Application
    let app_count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM applications WHERE client_id = 'platform-admin'",
        [],
        |row| row.get(0),
    ).unwrap_or(0);

    if app_count == 0 {
        let app_id = "app_default_platform";
        conn.execute(
            "INSERT INTO applications (id, client_id, name, description, client_type, is_first_party, is_active, created_at, updated_at)
             VALUES (?, 'platform-admin', 'LootOps Admin Dashboard', 'Default first-party administrative application', 'public', 1, 1, ?, ?)",
            params![app_id, now, now],
        )?;

        let redirect_uris = [
            "http://localhost:3000/auth/callback",
            "http://127.0.0.1:3000/auth/callback",
            "http://localhost:3005/auth/callback",
            "http://localhost:3001/auth/callback",
        ];

        for uri in redirect_uris {
            conn.execute(
                "INSERT INTO application_redirect_uris (id, application_id, uri) VALUES (?, ?, ?)",
                params![uuid::Uuid::new_v4().to_string(), app_id, uri],
            )?;
        }
    }

    for (kind, template) in &crate::email::email_designs().templates {
        let content = &template.content;
        let existing = conn.query_row(
            "SELECT subject, html_body, text_body FROM email_templates WHERE type = ?",
            [kind],
            crate::email::EmailContent::from_row,
        ).optional()?;
        if let Some(existing) = existing {
            if template.legacy_fingerprints.contains(&existing.fingerprint()) {
                conn.execute(
                    "UPDATE email_templates SET subject = ?1, html_body = ?2, text_body = ?3, updated_at = ?4
                     WHERE type = ?5 AND subject = ?6 AND html_body = ?7 AND text_body = ?8",
                    params![content.subject, content.html_body, content.text_body, now, kind,
                            existing.subject, existing.html_body, existing.text_body],
                )?;
            }
        } else {
            conn.execute(
                "INSERT OR IGNORE INTO email_templates (type, name, subject, html_body, text_body, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?)",
                params![kind, template.name, content.subject, content.html_body, content.text_body, now],
            )?;
        }
    }

    Ok(Arc::new(Mutex::new(conn)))
}
