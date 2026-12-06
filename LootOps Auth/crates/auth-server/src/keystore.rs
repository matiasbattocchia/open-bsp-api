use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use jsonwebtoken::{encode, Algorithm, EncodingKey, Header};
use rsa::{
    pkcs8::{EncodePrivateKey, EncodePublicKey},
    traits::PublicKeyParts,
    RsaPrivateKey, RsaPublicKey,
};
use serde::{Deserialize, Serialize};
use std::sync::Arc;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Jwk {
    pub kty: String,
    #[serde(rename = "use")]
    pub public_use: String,
    pub alg: String,
    pub kid: String,
    pub n: String,
    pub e: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JwksResponse {
    pub keys: Vec<Jwk>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IdTokenClaims {
    pub iss: String,
    pub sub: String,
    pub aud: String,
    pub exp: i64,
    pub iat: i64,
    pub auth_time: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub nonce: Option<String>,
    pub email: String,
    pub email_verified: bool,
    pub roles: Vec<String>,
    pub permissions: Vec<String>,
}

pub struct KeyStore {
    pub kid: String,
    #[allow(dead_code)]
    pub private_key_pem: String,
    #[allow(dead_code)]
    pub public_key_pem: String,
    pub jwk: Jwk,
    encoding_key: EncodingKey,
}

impl KeyStore {
    pub fn new() -> Arc<Self> {
        let mut rng = rand::thread_rng();
        let bits = 2048;
        let priv_key = RsaPrivateKey::new(&mut rng, bits).expect("failed to generate RSA key");
        let pub_key = RsaPublicKey::from(&priv_key);

        let private_key_pem = priv_key
            .to_pkcs8_pem(rsa::pkcs8::LineEnding::LF)
            .expect("failed to encode private key")
            .to_string();

        let public_key_pem = pub_key
            .to_public_key_pem(rsa::pkcs8::LineEnding::LF)
            .expect("failed to encode public key");

        let n = URL_SAFE_NO_PAD.encode(pub_key.n().to_bytes_be());
        let e = URL_SAFE_NO_PAD.encode(pub_key.e().to_bytes_be());

        let kid = format!("key_{}", &crate::crypto::generate_random_token(8));

        let jwk = Jwk {
            kty: "RSA".to_string(),
            public_use: "sig".to_string(),
            alg: "RS256".to_string(),
            kid: kid.clone(),
            n,
            e,
        };

        let encoding_key = EncodingKey::from_rsa_pem(private_key_pem.as_bytes())
            .expect("failed to create encoding key from PEM");

        Arc::new(Self {
            kid,
            private_key_pem,
            public_key_pem,
            jwk,
            encoding_key,
        })
    }

    pub fn sign_id_token(&self, claims: &IdTokenClaims) -> Result<String, String> {
        let mut header = Header::new(Algorithm::RS256);
        header.kid = Some(self.kid.clone());
        encode(&header, claims, &self.encoding_key).map_err(|e| e.to_string())
    }

    pub fn jwks(&self) -> JwksResponse {
        JwksResponse {
            keys: vec![self.jwk.clone()],
        }
    }
}
