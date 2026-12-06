use auth_server::{
    config::Config,
    crypto::{
        decrypt_aes_gcm, encrypt_aes_gcm, generate_client_id, generate_random_token,
        generate_secret_key, hash_password, verify_password, verify_pkce_s256,
    },
    db::init_db,
    keystore::{IdTokenClaims, KeyStore},
};
use chrono::Utc;

#[test]
fn test_argon2id_password_hashing() {
    let password = "SuperSecretSecurePassword!123";
    let hash = hash_password(password).expect("hashing should succeed");

    assert!(hash.starts_with("$argon2id$"), "must use argon2id algorithm");
    assert!(verify_password(password, &hash), "correct password should verify");
    assert!(!verify_password("wrong_password", &hash), "incorrect password must fail");
}

#[test]
fn test_aes_256_gcm_encryption_at_rest() {
    let key = [42u8; 32];
    let secret = "ghp_9876543210verySecretGitHubApiKey";

    let encrypted = encrypt_aes_gcm(secret, &key).expect("encryption should succeed");
    assert_ne!(encrypted, secret, "ciphertext must not be plaintext");

    let decrypted = decrypt_aes_gcm(&encrypted, &key).expect("decryption should succeed");
    assert_eq!(decrypted, secret, "decrypted text must match original secret");

    let wrong_key = [99u8; 32];
    assert!(
        decrypt_aes_gcm(&encrypted, &wrong_key).is_err(),
        "decryption with incorrect key must fail authentication"
    );
}

#[test]
fn test_pkce_s256_verification_rfc_7636() {
    // RFC 7636 Appendix B test vector:
    // code_verifier: dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk
    // code_challenge: E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM
    let verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
    let expected_challenge = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";

    assert!(
        verify_pkce_s256(verifier, expected_challenge),
        "PKCE S256 verification must match RFC 7636 test vector"
    );

    assert!(
        !verify_pkce_s256("tampered_verifier", expected_challenge),
        "Tampered PKCE verifier must fail"
    );
}

#[test]
fn test_keystore_and_id_token_signing() {
    let keystore = KeyStore::new();
    let jwks = keystore.jwks();

    assert_eq!(jwks.keys.len(), 1);
    let key = &jwks.keys[0];
    assert_eq!(key.kty, "RSA");
    assert_eq!(key.alg, "RS256");
    assert_eq!(key.public_use, "sig");
    assert!(!key.n.is_empty());
    assert!(!key.e.is_empty());

    let now = Utc::now().timestamp();
    let claims = IdTokenClaims {
        iss: "https://auth.example.com".to_string(),
        sub: "user_123".to_string(),
        aud: "my-app".to_string(),
        exp: now + 3600,
        iat: now,
        auth_time: now,
        nonce: Some("nonce_xyz".to_string()),
        email: "alice@example.com".to_string(),
        email_verified: true,
        roles: vec!["Member".to_string()],
        permissions: vec!["users:read".to_string()],
    };

    let token = keystore.sign_id_token(&claims).expect("signing must succeed");
    assert_eq!(token.split('.').count(), 3, "JWT must consist of three parts");
}

#[test]
fn test_database_initialization_and_seeding() {
    let mut config = Config::from_env();
    let unique_db = format!("file:memdb_{}?mode=memory&cache=shared", generate_random_token(8));
    config.database_path = unique_db;

    let db = init_db(&config).expect("database initialization must succeed");
    let conn = db.lock();

    // Verify permissions seeded
    let perm_count: i64 = conn
        .query_row("SELECT COUNT(*) FROM permissions", [], |r| r.get(0))
        .unwrap();
    assert!(perm_count >= 18, "All 18 core permissions must be seeded");

    // Verify roles seeded
    let role_count: i64 = conn
        .query_row("SELECT COUNT(*) FROM roles", [], |r| r.get(0))
        .unwrap();
    assert!(role_count >= 8, "All 8 platform roles must be seeded");

    // Verify Super Admin account seeded
    let admin_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM users WHERE email = ?",
            [&config.super_admin_email],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(admin_count, 1, "Super Admin user must be seeded");

    // Verify Default First-Party Application seeded
    let app_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM applications WHERE client_id = 'platform-admin'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(app_count, 1, "Default application must be seeded");
}

#[test]
fn test_client_and_secret_generators() {
    let client_id = generate_client_id();
    assert!(client_id.starts_with("client_"));

    let secret = generate_secret_key();
    assert!(secret.starts_with("sec_"));
}
