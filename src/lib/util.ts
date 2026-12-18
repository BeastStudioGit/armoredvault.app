import type { Context } from 'hono';
import type { AppBindings, Env } from '../env';

export const now = () => new Date().toISOString();

export const clientIp = (c: Context<AppBindings>) => c.req.header('CF-Connecting-IP') ?? '127.0.0.1';

export function fail(c: Context<AppBindings>, status: 400 | 403 | 404 | 429, message: string) {
  return c.json({ ok: false, error: message }, status);
}

export async function readJson(c: Context<AppBindings>): Promise<Record<string, unknown>> {
  try {
    const b = await c.req.json();
    return b && typeof b === 'object' && !Array.isArray(b) ? (b as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export const clean = (v: unknown, max: number) =>
  typeof v === 'string' ? v.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').replace(/\s+/g, ' ').trim().slice(0, max) : '';

export const isEmail = (v: string) => v.length <= 254 && /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[a-z]{2,}$/i.test(v);

/** Records one event in a named bucket and reports whether the bucket is already over its limit. */
export async function hit(env: Env, bucket: string, limit: number, windowMinutes: number): Promise<boolean> {
  const since = new Date(Date.now() - windowMinutes * 60_000).toISOString();
  const row = await env.DB.prepare('SELECT COUNT(*) AS n FROM rate_events WHERE bucket = ? AND created_at > ?').bind(bucket, since).first<{ n: number }>();
  if ((row?.n ?? 0) >= limit) return true;
  await env.DB.prepare('INSERT INTO rate_events (bucket, created_at) VALUES (?, ?)').bind(bucket, now()).run();
  return false;
}

export const esc = (v: string) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
