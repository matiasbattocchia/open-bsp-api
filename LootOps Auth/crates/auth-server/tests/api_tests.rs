use auth_server::{build_app, config::Config, crypto::generate_random_token};
use axum::{
    body::Body,
    http::{Request, StatusCode},
};
use http_body_util::BodyExt;
use std::sync::Arc;
use tower::ServiceExt;

fn test_config() -> Arc<Config> {
    let mut config = Config::from_env();
    config.database_path = format!("file:memdb_{}?mode=memory&cache=shared", generate_random_token(8));
    config.super_admin_password = Some("TestAdminPass123!".to_string());
    Arc::new(config)
}

#[tokio::test]
async fn dashboard_permissions_and_personal_sessions_are_enforced() {
    let config = test_config();
    let app = build_app(config.clone()).unwrap();
    let conn = rusqlite::Connection::open(&config.database_path).unwrap();
    conn.execute("INSERT INTO users (id, email, created_at, updated_at) VALUES ('member', 'member@example.test', datetime('now'), datetime('now'))", []).unwrap();
    let admin: String = conn.query_row("SELECT user_id FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE r.name = 'Super Admin'", [], |row| row.get(0)).unwrap();
    for (id, user, token) in [("current", "member", "member-token"), ("other", "member", "other-token"), ("admin", admin.as_str(), "admin-token")] {
        conn.execute("INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, datetime('now', '+1 hour'), datetime('now'))",
            rusqlite::params![id, user, auth_server::crypto::sha256_hash(token)]).unwrap();
    }
    let send = |method: &str, path: &str, token: Option<&str>, body: &'static str| {
        let mut request = Request::builder().method(method).uri(path).header("content-type", "application/json");
        if let Some(token) = token { request = request.header("authorization", format!("Bearer {token}")); }
        app.clone().oneshot(request.body(Body::from(body)).unwrap())
    };
    for (method, path, body) in [
        ("GET", "/api/v1/users", ""),
        ("PUT", "/api/v1/users/member", "{}"),
        ("PATCH", "/api/v1/users/member", r#"{"firstName":"Test","lastName":"Member"}"#),
        ("DELETE", "/api/v1/sessions/other", ""),
        ("PATCH", "/api/v1/email/templates/INVITATION", r#"{"subject":"Test"}"#),
    ] {
        assert_eq!(send(method, path, None, body).await.unwrap().status(), StatusCode::UNAUTHORIZED);
        assert_eq!(send(method, path, Some("member-token"), body).await.unwrap().status(), StatusCode::FORBIDDEN);
        assert_eq!(send(method, path, Some("admin-token"), body).await.unwrap().status(), StatusCode::OK);
    }
    assert_eq!(send("PATCH", "/api/v1/auth/profile", Some("member-token"), r#"{"firstName":"Sam","lastName":"Member"}"#).await.unwrap().status(), StatusCode::OK);
    let response = send("GET", "/api/v1/auth/sessions", Some("member-token"), "").await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let body = response.into_body().collect().await.unwrap().to_bytes();
    let data: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(data["sessions"].as_array().unwrap().len(), 1);
    assert_eq!(data["sessions"][0]["current"], true);
    assert_eq!(send("DELETE", "/api/v1/auth/sessions/admin", Some("member-token"), "").await.unwrap().status(), StatusCode::NOT_FOUND);
    assert_eq!(send("DELETE", "/api/v1/auth/sessions/current", Some("member-token"), "").await.unwrap().status(), StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn invitation_grants_only_the_selected_website() {
    let mut config = Arc::unwrap_or_clone(test_config());
    config.email_api_key = None;
    let app = build_app(Arc::new(config.clone())).unwrap();
    let conn = rusqlite::Connection::open(&config.database_path).unwrap();
    for id in ["site-one", "site-two"] {
        conn.execute("INSERT INTO applications (id, client_id, name, created_at, updated_at) VALUES (?1, ?1, ?1, datetime('now'), datetime('now'))", [id]).unwrap();
        conn.execute("INSERT INTO application_redirect_uris (id, application_id, uri) VALUES (?1, ?1, 'https://example.test/callback')", [id]).unwrap();
    }
    conn.execute("INSERT INTO sessions (id, user_id, token_hash, created_at, expires_at) VALUES ('invite-admin', 'user_superadmin', ?, datetime('now'), datetime('now', '+1 hour'))",
        [auth_server::crypto::sha256_hash("invite-admin-session")]).unwrap();
    let response = app.clone().oneshot(Request::post("/api/v1/invitations")
        .header("authorization", "Bearer invite-admin-session").header("content-type", "application/json")
        .body(Body::from(r#"{"email":"invitee@example.test","applicationId":"site-one","roleId":"role_member"}"#)).unwrap()).await.unwrap();
    assert_eq!(response.status(), StatusCode::CREATED);
    let body = response.into_body().collect().await.unwrap().to_bytes();
    let data: serde_json::Value = serde_json::from_slice(&body).unwrap();
    let url = reqwest::Url::parse(data["invitation"]["invite_url"].as_str().unwrap()).unwrap();
    let token = url.query_pairs().find(|(key, _)| key == "token").unwrap().1;
    for expected in [StatusCode::CREATED, StatusCode::BAD_REQUEST] {
        let response = app.clone().oneshot(Request::post("/api/v1/auth/invitation/accept").header("content-type", "application/json")
            .body(Body::from(serde_json::json!({ "token": token.as_ref(), "password": "SyntheticPassword123!" }).to_string())).unwrap()).await.unwrap();
        assert_eq!(response.status(), expected);
    }
    let user: String = conn.query_row("SELECT id FROM users WHERE email = 'invitee@example.test'", [], |row| row.get(0)).unwrap();
    let role: String = conn.query_row("SELECT role_id FROM application_memberships WHERE user_id = ? AND application_id = 'site-one'", [&user], |row| row.get(0)).unwrap();
    assert_eq!(role, "role_member");
    let global_roles: i64 = conn.query_row("SELECT COUNT(*) FROM user_roles WHERE user_id = ?", [&user], |row| row.get(0)).unwrap();
    assert_eq!(global_roles, 0);
    conn.execute("INSERT INTO sessions (id, user_id, token_hash, created_at, expires_at) VALUES ('invite-user', ?, ?, datetime('now'), datetime('now', '+1 hour'))",
        rusqlite::params![user, auth_server::crypto::sha256_hash("invite-user-session")]).unwrap();
    for (client, expected) in [("site-one", StatusCode::TEMPORARY_REDIRECT), ("site-two", StatusCode::FORBIDDEN)] {
        let path = format!("/oauth/authorize?client_id={client}&redirect_uri=https%3A%2F%2Fexample.test%2Fcallback&response_type=code&code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM&code_challenge_method=S256");
        let response = app.clone().oneshot(Request::get(path).header("authorization", "Bearer invite-user-session").body(Body::empty()).unwrap()).await.unwrap();
        assert_eq!(response.status(), expected);
    }
}

#[tokio::test]
async fn test_openid_configuration_endpoint() {
    let mut config = Arc::unwrap_or_clone(test_config());
    config.auth_server_url = "http://localhost:3000".to_string();
    let app = build_app(Arc::new(config)).unwrap();

    let response = app
        .oneshot(
            Request::builder()
                .uri("/.well-known/openid-configuration")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();

    assert_eq!(response.status(), StatusCode::OK);

    let body = response.into_body().collect().await.unwrap().to_bytes();
    let json: serde_json::Value = serde_json::from_slice(&body).unwrap();

    assert_eq!(json["issuer"], "http://localhost:3000");
    assert_eq!(json["authorization_endpoint"], "http://localhost:3000/oauth/authorize");
    assert_eq!(json["token_endpoint"], "http://localhost:3000/oauth/token");
    assert_eq!(json["jwks_uri"], "http://localhost:3000/.well-known/jwks.json");
    assert_eq!(json["code_challenge_methods_supported"][0], "S256");
}

#[tokio::test]
async fn test_jwks_endpoint() {
    let config = test_config();
    let app = build_app(config).unwrap();

    let response = app
        .oneshot(
            Request::builder()
                .uri("/.well-known/jwks.json")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();

    assert_eq!(response.status(), StatusCode::OK);

    let body = response.into_body().collect().await.unwrap().to_bytes();
    let json: serde_json::Value = serde_json::from_slice(&body).unwrap();

    assert_eq!(json["keys"][0]["kty"], "RSA");
    assert_eq!(json["keys"][0]["alg"], "RS256");
}

#[tokio::test]
async fn test_login_flow() {
    let config = test_config();
    let app = build_app(config.clone()).unwrap();

    // 1. Successful login
    let login_payload = serde_json::json!({
        "email": config.super_admin_email,
        "password": config.super_admin_password.as_deref().unwrap_or("TestAdminPass123!")
    });

    let response = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/v1/auth/login")
                .header("content-type", "application/json")
                .body(Body::from(login_payload.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();

    assert_eq!(response.status(), StatusCode::OK);
    let body = response.into_body().collect().await.unwrap().to_bytes();
    let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(json["success"], true);
    assert!(json["token"].is_string());

    // 2. Failed login with wrong password
    let bad_payload = serde_json::json!({
        "email": config.super_admin_email,
        "password": "WrongPassword999!"
    });

    let bad_response = app
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/v1/auth/login")
                .header("content-type", "application/json")
                .body(Body::from(bad_payload.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();

    assert_eq!(bad_response.status(), StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn test_edit_user_profile_requires_session_and_persists_changes() {
    let config = test_config();
    let app = build_app(config.clone()).unwrap();
    let login = Request::post("/api/v1/auth/login")
        .header("content-type", "application/json")
        .body(Body::from(serde_json::json!({
            "email": config.super_admin_email,
            "password": config.super_admin_password,
        }).to_string())).unwrap();
    let response = app.clone().oneshot(login).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let body = response.into_body().collect().await.unwrap().to_bytes();
    let login: serde_json::Value = serde_json::from_slice(&body).unwrap();
    let token = format!("Bearer {}", login["token"].as_str().unwrap());
    let path = format!("/api/v1/users/{}", login["user"]["id"].as_str().unwrap());
    let patch = |token: Option<&str>, avatar: Option<&str>| {
        let mut request = Request::builder().method("PATCH").uri(&path)
            .header("content-type", "application/json");
        if let Some(token) = token {
            request = request.header("authorization", token);
        }
        request.body(Body::from(serde_json::json!({
            "firstName": "Taylor", "lastName": "Ng", "avatarUrl": avatar,
        }).to_string())).unwrap()
    };
    let avatar = "https://example.com/avatar.png";
    assert_eq!(app.clone().oneshot(patch(None, Some(avatar))).await.unwrap().status(), StatusCode::UNAUTHORIZED);
    assert_eq!(app.clone().oneshot(patch(Some(&token), Some("http://example.com/avatar.png"))).await.unwrap().status(), StatusCode::BAD_REQUEST);
    for image in [Some(avatar), None] {
        assert_eq!(app.clone().oneshot(patch(Some(&token), image)).await.unwrap().status(), StatusCode::OK);
        let me = Request::get("/api/v1/auth/me").header("authorization", &token).body(Body::empty()).unwrap();
        let response = app.clone().oneshot(me).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let body = response.into_body().collect().await.unwrap().to_bytes();
        let profile: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(profile["user"]["name"], "Taylor Ng");
        assert_eq!(profile["user"]["avatarUrl"], serde_json::json!(image));
    }
}

#[tokio::test]
async fn test_password_reset_requires_an_unexpired_single_use_token() {
    let mut config = Arc::unwrap_or_clone(test_config());
    config.super_admin_email = "Admin@example.test".to_string();
    config.email_api_key = None;
    let config = Arc::new(config);
    let app = build_app(config.clone()).unwrap();
    let conn = rusqlite::Connection::open(&config.database_path).unwrap();
    let response = app.clone().oneshot(
        Request::post("/api/v1/auth/forgot-password")
            .header("content-type", "application/json")
            .body(Body::from(r#"{"email":"admin@example.test"}"#)).unwrap(),
    ).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let body = response.into_body().collect().await.unwrap().to_bytes();
    let response: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert!(response.get("token").is_none());
    let stored_token: String = conn.query_row(
        "SELECT token_hash FROM password_reset_tokens WHERE user_id = 'user_superadmin'
         AND datetime(expires_at) > datetime('now')", [], |row| row.get(0),
    ).unwrap();
    assert_eq!(stored_token.len(), 64);
    let seed_token = |token: &str, expiry: &str| {
        conn.execute(
            "INSERT INTO password_reset_tokens (token_hash, user_id, expires_at)
             SELECT ?, id, datetime('now', ?) FROM users WHERE email = ?",
            rusqlite::params![auth_server::crypto::sha256_hash(token), expiry, config.super_admin_email],
        ).unwrap();
    };
    seed_token("expired-token", "-1 hour");
    seed_token("active-token", "+1 hour");

    for (token, expected) in [
        ("unknown-token", StatusCode::BAD_REQUEST),
        ("expired-token", StatusCode::BAD_REQUEST),
        ("active-token", StatusCode::OK),
        ("active-token", StatusCode::BAD_REQUEST),
    ] {
        let response = app.clone().oneshot(
            Request::post("/api/v1/auth/reset-password")
                .header("content-type", "application/json")
                .body(Body::from(serde_json::json!({
                    "token": token,
                    "password": "Updated-test-password-32!",
                }).to_string())).unwrap(),
        ).await.unwrap();
        assert_eq!(response.status(), expected);
    }
    let password_hash: String = conn.query_row("SELECT password_hash FROM users WHERE id = 'user_superadmin'", [], |row| row.get(0)).unwrap();
    assert!(password_hash.starts_with("$argon2id$"));
    assert!(auth_server::crypto::verify_password("Updated-test-password-32!", &password_hash));
}

#[tokio::test]
async fn test_dynamic_oauth_providers() {
    let config = test_config();
    let mut config = Arc::unwrap_or_clone(config);
    config.google_client_id.clear();
    let app = build_app(Arc::new(config.clone())).unwrap();
    let conn = rusqlite::Connection::open(&config.database_path).unwrap();
    conn.execute(
        "INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at)
         VALUES ('provider-test', 'user_superadmin', ?, datetime('now', '+1 hour'), datetime('now'))",
        [auth_server::crypto::sha256_hash("provider-test-session")],
    ).unwrap();

    // 1. Query initial provider status
    let response = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/v1/auth/providers")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();

    assert_eq!(response.status(), StatusCode::OK);
    let body = response.into_body().collect().await.unwrap().to_bytes();
    let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(json["providers"]["google"], false);

    // 2. Enable Google provider
    let enable_payload = serde_json::json!({
        "provider": "google",
        "enabled": true,
        "client_id": "google-client-id-123.apps.googleusercontent.com",
        "client_secret": "GOCSPX-secretkey999"
    });

    let save_res = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/v1/providers/config")
                .header("authorization", "Bearer provider-test-session")
                .header("content-type", "application/json")
                .body(Body::from(enable_payload.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();

    assert_eq!(save_res.status(), StatusCode::OK);

    // 3. Query provider status again -> Google must now be true!
    let check_res = app
        .oneshot(
            Request::builder()
                .uri("/api/v1/auth/providers")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();

    let check_body = check_res.into_body().collect().await.unwrap().to_bytes();
    let check_json: serde_json::Value = serde_json::from_slice(&check_body).unwrap();
    assert_eq!(check_json["providers"]["google"], true);
}
