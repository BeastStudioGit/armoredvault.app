// Encryption, hashing and token helpers. Web Crypto only.

const enc = new TextEncoder();
const dec = new TextDecoder();

export function b64(bytes: ArrayBuffer | Uint8Array): string {
  const u = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (let i = 0; i < u.length; i++) s += String.fromCharCode(u[i]!);
  return btoa(s);
}

export function unb64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function b64url(bytes: Uint8Array): string {
  return b64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function hex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** URL-safe random token (default 32 bytes = 256 bits). */
export function randomToken(bytes = 32): string {
  return b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

export async function sha256Hex(s: string): Promise<string> {
  return hex(await crypto.subtle.digest('SHA-256', enc.encode(s)));
}

/** Constant-time comparison of two equal-purpose strings. */
export function safeEqual(a: string, b: string): boolean {
  const x = enc.encode(a);
  const y = enc.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

// ─── Keyed lookups (HMAC) ────────────────────────────────────────────

const hmacKeys = new Map<string, Promise<CryptoKey>>();

function hmacKey(secretB64: string): Promise<CryptoKey> {
  let k = hmacKeys.get(secretB64);
  if (!k) {
    k = crypto.subtle.importKey('raw', unb64(secretB64), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    hmacKeys.set(secretB64, k);
  }
  return k;
}

/** Deterministic keyed hash for exact-match lookups (emails, codes, addresses). */
export async function lookupHash(secretB64: string, value: string): Promise<string> {
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(secretB64), enc.encode(value));
  return hex(sig);
}

// ─── Field encryption (AES-256-GCM) ──────────────────────────────────

const aesKeys = new Map<string, Promise<CryptoKey>>();

function aesKey(secretB64: string): Promise<CryptoKey> {
  let k = aesKeys.get(secretB64);
  if (!k) {
    k = crypto.subtle.importKey('raw', unb64(secretB64), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
    aesKeys.set(secretB64, k);
  }
  return k;
}

export async function encryptField(secretB64: string, plain: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aesKey(secretB64), enc.encode(plain));
  const out = new Uint8Array(12 + ct.byteLength);
  out.set(iv, 0);
  out.set(new Uint8Array(ct), 12);
  return 'v1:' + b64(out);
}

export async function decryptField(secretB64: string, stored: string | null | undefined): Promise<string> {
  if (!stored) return '';
  if (!stored.startsWith('v1:')) throw new Error('Unknown field encoding');
  const raw = unb64(stored.slice(3));
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: raw.slice(0, 12) }, await aesKey(secretB64), raw.slice(12));
  return dec.decode(pt);
}

