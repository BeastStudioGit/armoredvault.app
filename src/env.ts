export interface Env {
  DB: D1Database;
  FILES: R2Bucket;
  ASSETS: Fetcher;

  ENVIRONMENT: 'production' | 'development';
  SITE_ORIGIN: string;
  SUPPORT_ADDRESS: string;

  TURNSTILE_SITE_KEY: string;
  TURNSTILE_SECRET: string;

  /** Cloudflare Access (admin gate). Both required in production. */
  ACCESS_TEAM_DOMAIN: string;
  ACCESS_AUD: string;

  /** base64, 32 bytes — AES-256-GCM key for *_enc columns. */
  FIELD_KEY: string;
  /** base64, 32 bytes — HMAC key for *_lookup columns. */
  LOOKUP_KEY: string;

  EMAIL?: SendEmail;
}

export type AppBindings = { Bindings: Env; Variables: { adminEmail?: string } };

export const isDev = (env: Env) => env.ENVIRONMENT === 'development';
