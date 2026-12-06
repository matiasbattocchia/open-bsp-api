declare module 'oidc-provider' {
  import type { Request, Response } from 'express';

  export interface AdapterPayload {
    [key: string]: any;
  }

  export interface Adapter {
    name: string;
    upsert(id: string, payload: AdapterPayload, expiresIn: number): Promise<void>;
    find(id: string): Promise<AdapterPayload | undefined>;
    findByUserCode?(userCode: string): Promise<AdapterPayload | undefined>;
    findByUid?(uid: string): Promise<AdapterPayload | undefined>;
    consume?(id: string): Promise<void>;
    destroy?(id: string): Promise<void>;
    revokeByGrantId?(grantId: string): Promise<void>;
  }

  export interface AccountClaims {
    sub: string;
    [key: string]: any;
  }

  export interface Account {
    accountId: string;
    claims(use: string, scope: string): Promise<AccountClaims>;
  }

  export type KoaContextWithOIDC = any;

  export interface Configuration {
    adapter?: any;
    jwks?: any;
    findAccount?: (ctx: any, id: string) => Promise<Account | undefined>;
    clients?: any[];
    extraClientMetadata?: any;
    scopes?: string[];
    claims?: Record<string, string[]>;
    pkce?: {
      methods?: string[];
      required?: (ctx: any, client: any) => boolean;
    };
    features?: Record<string, any>;
    issueRefreshToken?: (ctx: any, client: any, code: any) => boolean;
    ttl?: Record<string, any>;
    interactions?: {
      url: (ctx: any, interaction: any) => string;
    };
    cookies?: any;
    [key: string]: any;
  }

  export default class Provider {
    constructor(issuer: string, setup?: Configuration);
    proxy: boolean;
    callback(): (req: Request, res: Response, next?: any) => void;
    interactionDetails(req: Request, res: Response): Promise<any>;
    interactionFinished(req: Request, res: Response, result: any, options?: any): Promise<void>;
    interactionResult(req: Request, res: Response, result: any): Promise<string>;
    Grant: any;
  }
}
