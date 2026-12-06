import fs from 'node:fs';
import path from 'node:path';
import * as jose from 'jose';
import { config } from '../config/index.js';
import { logger } from '../utils/logger.js';

export interface Keystore {
  keys: Array<jose.JWK & { kid: string }>;
}

export async function getOrGenerateKeystore(): Promise<Keystore> {
  const keystorePath = path.resolve(config.OIDC_KEYSTORE_PATH);
  const keystoreDir = path.dirname(keystorePath);

  if (!fs.existsSync(keystoreDir)) {
    fs.mkdirSync(keystoreDir, { recursive: true });
  }

  if (fs.existsSync(keystorePath)) {
    try {
      const data = fs.readFileSync(keystorePath, 'utf8');
      const keystore: Keystore = JSON.parse(data);
      if (keystore.keys && keystore.keys.length > 0) {
        logger.info(`Loaded OIDC signing keys from ${keystorePath}`);
        return keystore;
      }
    } catch (err) {
      logger.warn({ err }, 'Failed reading existing keystore, generating fresh keypair');
    }
  }

  logger.info('Generating new RS256 asymmetric signing key for OpenID Connect...');
  const { privateKey } = await jose.generateKeyPair('RS256', {
    extractable: true,
    modulusLength: 2048,
  });

  const jwk = await jose.exportJWK(privateKey);
  const kid = `auth-key-${Date.now()}`;
  jwk.kid = kid;
  jwk.use = 'sig';
  jwk.alg = 'RS256';

  const keystore: Keystore = {
    keys: [jwk as jose.JWK & { kid: string }],
  };

  fs.writeFileSync(keystorePath, JSON.stringify(keystore, null, 2), {
    mode: 0o600, // Strict file permissions
  });

  logger.info(`Saved newly generated OIDC signing key (${kid}) to ${keystorePath}`);
  return keystore;
}
