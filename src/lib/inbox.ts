// Support conversations: customer ↔ Armored Vault Support.
// Inbound: support@armoredvault.app (Cloudflare Email Routing → the Worker's email() handler) and the
// form on support.html (POST /api/support). Outbound: replies from /admin, sent from support@.
import PostalMime from 'postal-mime';
import type { Env } from '../env';
import { decryptField, encryptField, lookupHash, randomToken } from './crypto';
import { customerMail, sendMail } from './mail';
import { spamCheck } from './spam';
import { hit, now } from './util';

export const MAX_INBOUND_BYTES = 15 * 1024 * 1024;
const MAX_ATTACHMENTS = 6;
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const REF = /\[AV-(\d+)\]/;

// "Needs a reply": open, not spam, and the newest message came from the customer. Threads aliased as `t`.
export const NEEDS_REPLY_SQL = "(t.status = 'open' AND t.spam = 0 AND (SELECT direction FROM messages WHERE thread_id = t.id AND source != 'auto' ORDER BY id DESC LIMIT 1) = 'in')";

export type ThreadRow = {
  id: number; name: string | null; email_enc: string; email_lookup: string; subject: string; topic: string | null;
  device: string | null; status: string; unread: number; spam: number; spam_reason: string | null; spam_at: string | null;
  created_at: string; last_message_at: string;
};

/** Every outbound subject carries [AV-n] so replies find their way back to the right conversation. */
export const threadSubject = (t: Pick<ThreadRow, 'id' | 'subject'>) => `${t.subject.replace(REF, '').trim()} [AV-${t.id}]`;

export const emailLookup = (env: Env, email: string) => lookupHash(env.LOOKUP_KEY, email.trim().toLowerCase());

export async function createThread(env: Env, v: { name: string | null; email: string; subject: string; topic?: string | null; device?: string | null }): Promise<number> {
  const t = now();
  const row = await env.DB.prepare(
    `INSERT INTO threads (name, email_enc, email_lookup, subject, topic, device, created_at, last_message_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
  ).bind(v.name?.slice(0, 100) || null, await encryptField(env.FIELD_KEY, v.email.trim().toLowerCase()), await emailLookup(env, v.email),
    v.subject.slice(0, 200) || '(no subject)', v.topic ?? null, v.device?.slice(0, 200) || null, t, t).first<{ id: number }>();
  return row!.id;
}

export async function addMessage(env: Env, v: {
  threadId: number; direction: 'in' | 'out'; source: 'email' | 'form' | 'staff' | 'auto'; body: string;
  messageId?: string | null; attachments?: unknown[];
}): Promise<void> {
  const t = now();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO messages (thread_id, direction, source, body_enc, message_id, attachments, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).bind(v.threadId, v.direction, v.source, await encryptField(env.FIELD_KEY, v.body.slice(0, 50_000)), v.messageId ?? null,
      v.attachments?.length ? JSON.stringify(v.attachments) : null, t),
    v.direction === 'in'
      ? env.DB.prepare("UPDATE threads SET last_message_at = ?, unread = unread + 1, status = 'open' WHERE id = ?").bind(t, v.threadId)
      : env.DB.prepare('UPDATE threads SET last_message_at = ? WHERE id = ?').bind(t, v.threadId),
  ]);
}

// ─── Notifications to Robert ─────────────────────────────────────────

export const parseNotifyList = (v: string | null | undefined) =>
  [...new Set((v ?? '').split(/[;,\s]+/).map((e) => e.trim().toLowerCase()).filter((e) => e.includes('@')))];

export async function notifyList(env: Env): Promise<string[]> {
  return parseNotifyList((await env.DB.prepare("SELECT value FROM settings WHERE key = 'notify_emails'").first<{ value: string }>())?.value);
}

/** Links in a quoted message, made unclickable (support@ is open to anyone, phishing included). */
const defang = (t: string) => t.replace(/\b(https?):\/\//gi, '$1[:]//').replace(/\bwww\./gi, 'www[.]');

/** "New support message" email to the notify list. Never the customer's address — reply from the admin. */
export async function notifyNewMessage(env: Env, threadId: number, name: string | null, isReply: boolean, body: string, files = 0): Promise<void> {
  // One notice per conversation per 30 minutes, 40 a day in total. Messages are always saved regardless.
  if (await hit(env, `notify-thread:${threadId}`, 1, 30) || await hit(env, 'notify-day', 40, 24 * 60)) return;
  const who = (name?.split(/\s+/)[0] ?? '').slice(0, 40) || 'A customer';
  const t = body.trim();
  const clipped = t.length > 1500 ? `${t.slice(0, 1500).trimEnd()}…\n(shortened — the full text is in the inbox)` : t;
  const text = `${isReply ? `${who} replied in conversation #${threadId}` : `${who} sent a new support message (#${threadId})`}.\n\n───── Message ─────\n${defang(clipped)}\n───────────────────${files ? `\n${files} attachment${files === 1 ? '' : 's'} — view in the inbox.` : ''}\n\nRead and reply in the inbox (don't reply to this email):\n${env.SITE_ORIGIN}/admin#/t/${threadId}`;
  const subject = `${isReply ? 'New reply' : 'New support message'} (#${threadId}) — Armored Vault`;
  await Promise.all((await notifyList(env)).map((to) => sendMail(env, { to, subject, text }).catch((e) => console.error('notify', e))));
}

// ─── Outbound ────────────────────────────────────────────────────────

export class MessageError extends Error {}

/** A reply from the inbox: sent from support@, threaded under the customer's last email, filed in the conversation. */
export async function sendReply(env: Env, threadId: number, body: string): Promise<void> {
  const text = body.replace(/\u0000/g, '').trim();
  if (text.length < 2) throw new MessageError('Write a message first.');
  if (text.length > 10_000) throw new MessageError('That message is too long.');
  const thread = await env.DB.prepare('SELECT * FROM threads WHERE id = ?').bind(threadId).first<ThreadRow>();
  if (!thread) throw new MessageError('Conversation not found.');
  const to = await decryptField(env.FIELD_KEY, thread.email_enc);
  const lastIn = await env.DB.prepare("SELECT message_id FROM messages WHERE thread_id = ? AND direction = 'in' AND message_id IS NOT NULL ORDER BY id DESC LIMIT 1")
    .bind(threadId).first<{ message_id: string }>();
  const headers = lastIn?.message_id ? { 'In-Reply-To': lastIn.message_id, References: lastIn.message_id } : undefined;
  const messageId = await sendMail(env, { to, headers, ...customerMail(env, text, (lastIn ? 'Re: ' : '') + threadSubject(thread)) });
  await addMessage(env, { threadId, direction: 'out', source: 'staff', body: text, messageId });
  await env.DB.prepare('UPDATE threads SET unread = 0 WHERE id = ?').bind(threadId).run();
}

/** "Got your message" for a form submission: confirms the address works and gives the customer a thread to reply into. */
export async function sendAcknowledgement(env: Env, threadId: number, to: string, name: string): Promise<void> {
  const thread = await env.DB.prepare('SELECT id, subject FROM threads WHERE id = ?').bind(threadId).first<Pick<ThreadRow, 'id' | 'subject'>>();
  if (!thread) return;
  const first = (name.split(/\s+/)[0] ?? '').slice(0, 40);
  const body = `Hi${first ? ` ${first}` : ''},\n\nThanks for writing in — your message reached Armored Vault Support (conversation #${threadId}). I read every message myself and usually answer within 48 hours.\n\nIf you think of anything else, just reply to this email and it'll be added to the same conversation.\n\nRobert\nArmored Vault`;
  const messageId = await sendMail(env, { to, ...customerMail(env, body, `We got your message [AV-${thread.id}]`) });
  await addMessage(env, { threadId, direction: 'out', source: 'auto', body, messageId });
}

// ─── Inbound email ───────────────────────────────────────────────────

type Inbound = { from: string; to: string; raw: ReadableStream; rawSize: number; setReject(reason: string): void };

function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|tr|li|h\d)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, '\n\n').trim();
}

/** Drops the quoted earlier conversation most mail apps append ("On … wrote:"). */
export function stripQuoted(text: string): string {
  const lines = text.replace(/\r/g, '').split('\n');
  const cut = lines.findIndex((l, i) =>
    /^On .{4,200}wrote:\s*$/.test(l.trim()) ||
    (/^On .{4,200}$/.test(l.trim()) && /wrote:\s*$/.test((lines[i + 1] ?? '').trim())) ||
    /^-{2,}\s*Original Message\s*-{2,}/i.test(l.trim()) ||
    (/^From: .+/.test(l.trim()) && /^(Sent|Date): /.test((lines[i + 1] ?? '').trim())));
  const kept = (cut > 0 ? lines.slice(0, cut) : lines).filter((l) => !/^>/.test(l));
  return kept.join('\n').trim() || text.trim();
}

export async function handleInbound(env: Env, message: Inbound): Promise<void> {
  if (message.rawSize > MAX_INBOUND_BYTES) {
    message.setReject('Message too large. Please keep attachments under 10 MB.');
    return;
  }
  const email = await PostalMime.parse(message.raw);
  const fromAddr = (email.from?.address || message.from || '').trim().toLowerCase();
  if (!fromAddr.includes('@')) return;
  // Never answer our own mail or bounces (loops).
  if (/@armoredvault\.app$/.test(fromAddr) || /^(mailer-daemon|postmaster)@/i.test(fromAddr)) return;
  const subject = (email.subject || '(no subject)').slice(0, 200);
  const bodyRaw = email.text?.trim() || (email.html ? htmlToText(email.html) : '');
  const body = stripQuoted(bodyRaw) || '(empty message)';
  const lookup = await emailLookup(env, fromAddr);

  // 1) reply headers, 2) [AV-n] in the subject (same sender only), 3) their latest open conversation, 4) new.
  let threadId: number | null = null;
  let isReply = true;
  const refs = [email.inReplyTo, ...(email.references?.split(/\s+/) ?? [])].filter(Boolean) as string[];
  for (const r of refs) {
    const m = await env.DB.prepare('SELECT m.thread_id FROM messages m JOIN threads t ON t.id = m.thread_id WHERE m.message_id = ? AND t.email_lookup = ? LIMIT 1')
      .bind(r, lookup).first<{ thread_id: number }>();
    if (m) { threadId = m.thread_id; break; }
  }
  const ref = REF.exec(subject);
  if (!threadId && ref) {
    const t = await env.DB.prepare('SELECT id FROM threads WHERE id = ? AND email_lookup = ?').bind(Number(ref[1]), lookup).first<{ id: number }>();
    threadId = t?.id ?? null;
  }
  if (!threadId) {
    const recent = new Date(Date.now() - 60 * 86400_000).toISOString();
    const t = await env.DB.prepare("SELECT id FROM threads WHERE email_lookup = ? AND status = 'open' AND last_message_at > ? ORDER BY last_message_at DESC LIMIT 1")
      .bind(lookup, recent).first<{ id: number }>();
    threadId = t?.id ?? null;
  }

  // Junk check. Anyone already in a (non-spam) conversation with us always gets through.
  const blocked = await env.DB.prepare('SELECT 1 FROM blocked_senders WHERE email_lookup = ?').bind(lookup).first();
  const existing = threadId ? await env.DB.prepare('SELECT spam FROM threads WHERE id = ?').bind(threadId).first<{ spam: number }>() : null;
  const known = !!(existing && !existing.spam) || !!(await env.DB.prepare('SELECT 1 FROM threads WHERE email_lookup = ? AND spam = 0 LIMIT 1').bind(lookup).first());
  const spamReason = blocked ? 'blocked sender'
    : existing?.spam ? 'reply in a conversation that’s in Spam'
    : known ? null
    : spamCheck({ fromAddr, fromName: email.from?.name ?? '', subject, body: bodyRaw, html: email.html ?? undefined, headers: email.headers ?? [] });
  const displayName = (email.from?.name || '').replace(/[<>"]/g, '').trim().slice(0, 100) || fromAddr.split('@')[0]!.slice(0, 64) || null;
  if (!threadId) {
    isReply = false;
    threadId = await createThread(env, { name: displayName, email: fromAddr, subject: subject.replace(/^(re|fw|fwd):\s*/i, '') });
  }

  // Attachments (usually screenshots) → private R2, only viewable through the admin.
  const saved: { key: string; name: string; type: string; size: number }[] = [];
  for (const a of (email.attachments ?? []).slice(0, MAX_ATTACHMENTS)) {
    const data = typeof a.content === 'string' ? new TextEncoder().encode(a.content) : new Uint8Array(a.content as ArrayBuffer);
    if (data.byteLength === 0 || data.byteLength > MAX_ATTACHMENT_BYTES) continue;
    const name = (a.filename || 'attachment').replace(/[^\w.\- ]+/g, '_').slice(0, 100);
    const key = `messages/${threadId}/${randomToken(9)}-${name}`;
    await env.FILES.put(key, data, { httpMetadata: { contentType: a.mimeType || 'application/octet-stream' } });
    saved.push({ key, name, type: a.mimeType || 'application/octet-stream', size: data.byteLength });
  }

  await addMessage(env, { threadId, direction: 'in', source: 'email', body, messageId: email.messageId ?? null, attachments: saved });
  if (spamReason) {
    await env.DB.prepare('UPDATE threads SET spam_reason = CASE WHEN spam = 1 AND spam_reason IS NOT NULL THEN spam_reason ELSE ? END, spam = 1, spam_at = COALESCE(spam_at, ?), unread = 0 WHERE id = ?')
      .bind(spamReason.slice(0, 200), now(), threadId).run();
    return; // no notification for spam
  }
  await notifyNewMessage(env, threadId, displayName, isReply, body, saved.length);
}

/** Deletes R2 attachments and rows for one conversation. */
export async function eraseThread(env: Env, id: number): Promise<void> {
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const list = await env.FILES.list({ prefix: `messages/${id}/`, cursor });
    keys.push(...list.objects.map((o) => o.key));
    cursor = list.truncated ? list.cursor : undefined;
  } while (cursor);
  if (keys.length) await env.FILES.delete(keys);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM messages WHERE thread_id = ?').bind(id),
    env.DB.prepare('DELETE FROM threads WHERE id = ?').bind(id),
  ]);
}

/** Nightly: Spam erased 30 days after it was marked; rate-limit records older than 2 days pruned. */
export async function nightly(env: Env): Promise<void> {
  const cutoff = new Date(Date.now() - 30 * 86400_000).toISOString();
  const due = (await env.DB.prepare('SELECT id FROM threads WHERE spam = 1 AND spam_at < ? LIMIT 100').bind(cutoff).all<{ id: number }>()).results;
  for (const { id } of due) await eraseThread(env, id);
  await env.DB.prepare('DELETE FROM rate_events WHERE created_at < ?').bind(new Date(Date.now() - 2 * 86400_000).toISOString()).run();
}
