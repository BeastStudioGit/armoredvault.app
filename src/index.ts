// armoredvault.app Worker. Static pages come straight from assets; this only runs for /api/* and /admin.
//   POST /api/support        — the support form (Turnstile + honeypot + rate limits)
//   /admin, /api/admin/*     — Robert's support inbox, behind Cloudflare Access (re-verified here)
//   email()                  — mail to support@armoredvault.app via Cloudflare Email Routing
import { Hono, type Context } from 'hono';
import type { AppBindings, Env } from './env';
import { isDev } from './env';
import { verifyAccess } from './lib/access';
import { decryptField } from './lib/crypto';
import {
  MessageError, NEEDS_REPLY_SQL, addMessage, createThread, emailLookup, eraseThread, handleInbound, nightly,
  notifyList, notifyNewMessage, parseNotifyList, sendAcknowledgement, sendReply, type ThreadRow,
} from './lib/inbox';
import { sendMail } from './lib/mail';
import { verifyTurnstile } from './lib/turnstile';
import { clean, clientIp, esc, fail, hit, isEmail, now, readJson } from './lib/util';
import adminPage from './admin.html';

type C = Context<AppBindings>;
const app = new Hono<AppBindings>();

// Nothing the Worker returns is cacheable or frameable.
app.use('*', async (c, next) => {
  await next();
  c.header('Cache-Control', 'no-store');
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('X-Frame-Options', 'DENY');
  c.header('Referrer-Policy', 'no-referrer');
});

// ─── Public: the support form ────────────────────────────────────────

const TOPICS: Record<string, string> = {
  question: 'Question', bug: 'Something isn’t working', purchase: 'Purchase, subscription or restore',
  feature: 'Feature request', other: 'Something else',
};

app.get('/api/support/config', (c) => c.json({ ok: true, turnstileSiteKey: c.env.TURNSTILE_SITE_KEY, topics: TOPICS }));

app.post('/api/support', async (c) => {
  const b = await readJson(c);
  const ip = clientIp(c);
  if (typeof b.website === 'string' && b.website.trim()) return c.json({ ok: true }); // honeypot: pretend it worked
  if (!(await verifyTurnstile(c.env, b.token, ip))) return fail(c, 403, 'The “I’m human” check didn’t go through. Please reload the page and try again.');
  const name = clean(b.name, 100);
  const email = clean(b.email, 254).toLowerCase();
  const topic = typeof b.topic === 'string' && b.topic in TOPICS ? b.topic : 'other';
  const device = clean(b.device, 200);
  const message = typeof b.message === 'string' ? b.message.replace(/\u0000/g, '').trim().slice(0, 5000) : '';
  if (!name) return fail(c, 400, 'Please enter your name.');
  if (!isEmail(email)) return fail(c, 400, 'Please enter a valid email address so I can reply.');
  if (message.length < 10) return fail(c, 400, 'Please tell me a little more in your message.');
  if (await hit(c.env, `form-ip:${ip}`, 5, 60) || await hit(c.env, `form-email:${await emailLookup(c.env, email)}`, 4, 60)) {
    return fail(c, 429, 'You’ve sent several messages in the last hour. I’ll answer those first — please try again later.');
  }
  const blocked = await c.env.DB.prepare('SELECT 1 FROM blocked_senders WHERE email_lookup = ?').bind(await emailLookup(c.env, email)).first();
  const threadId = await createThread(c.env, { name, email, subject: TOPICS[topic]!, topic, device });
  await addMessage(c.env, { threadId, direction: 'in', source: 'form', body: message });
  if (blocked) {
    await c.env.DB.prepare('UPDATE threads SET spam = 1, spam_reason = ?, spam_at = ?, unread = 0 WHERE id = ?').bind('blocked sender', now(), threadId).run();
    return c.json({ ok: true });
  }
  c.executionCtx.waitUntil((async () => {
    await notifyNewMessage(c.env, threadId, name, false, message).catch((e) => console.error('notify', e));
    await sendAcknowledgement(c.env, threadId, email, name).catch((e) => console.error('ack', e));
  })());
  return c.json({ ok: true, ref: threadId });
});

// ─── Admin (Cloudflare Access) ───────────────────────────────────────

const gate = async (c: C, next: () => Promise<void>) => {
  const who = await verifyAccess(c.env, c.req.raw);
  if (!who) return c.text('Not authorized.', 403);
  c.set('adminEmail', who.email);
  // State-changing admin calls must be JSON from our own page (blocks cross-site form posts).
  if (c.req.method !== 'GET' && c.req.method !== 'DELETE' && !(c.req.header('Content-Type') ?? '').startsWith('application/json')) {
    return fail(c, 400, 'Unsupported request.');
  }
  await next();
};
app.use('/admin', gate);
app.use('/admin/*', gate);
app.use('/api/admin/*', gate);

app.get('/admin', (c) => {
  c.header('Content-Security-Policy', "default-src 'self'; img-src 'self' blob:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
  return c.html(adminPage);
});
app.get('/admin/*', (c) => c.redirect('/admin'));

type ListRow = ThreadRow & { last_body: string | null; needs_reply: number };

app.get('/api/admin/threads', async (c) => {
  const qs = c.req.query('status');
  const status = qs === 'closed' || qs === 'all' || qs === 'spam' ? qs : 'open';
  const q = clean(c.req.query('q'), 100);
  const where: string[] = [];
  const args: unknown[] = [];
  if (status === 'spam') where.push('t.spam = 1');
  else {
    where.push('t.spam = 0');
    if (status !== 'all') { where.push('t.status = ?'); args.push(status); }
  }
  if (q) {
    const num = /^#?(\d{1,9})$/.exec(q);
    if (num) { where.push('t.id = ?'); args.push(Number(num[1])); }
    else if (isEmail(q)) { where.push('t.email_lookup = ?'); args.push(await emailLookup(c.env, q)); }
    else for (const w of q.split(/\s+/).filter(Boolean).slice(0, 5)) {
      where.push('(t.subject LIKE ? OR t.name LIKE ? OR t.device LIKE ?)');
      args.push(`%${w}%`, `%${w}%`, `%${w}%`);
    }
  }
  const { results } = await c.env.DB.prepare(
    `SELECT t.*, (SELECT body_enc FROM messages WHERE thread_id = t.id AND source != 'auto' ORDER BY id DESC LIMIT 1) AS last_body, ${NEEDS_REPLY_SQL} AS needs_reply
     FROM threads t WHERE ${where.join(' AND ')} ORDER BY needs_reply DESC, t.unread > 0 DESC, t.last_message_at DESC LIMIT 300`,
  ).bind(...args).all<ListRow>();
  const counts = await c.env.DB.prepare(
    `SELECT SUM(t.spam = 0 AND t.status = 'open') AS open, SUM(t.spam = 0 AND t.status = 'closed') AS closed, SUM(t.spam = 1) AS spam,
       SUM(${NEEDS_REPLY_SQL}) AS needsReply FROM threads t`,
  ).first();
  const k = c.env.FIELD_KEY;
  const threads = await Promise.all(results.map(async (t) => ({
    id: t.id, subject: t.subject, topic: t.topic, device: t.device, status: t.status, unread: t.unread, name: t.name,
    email: await decryptField(k, t.email_enc), lastMessageAt: t.last_message_at, needsReply: !!t.needs_reply,
    spam: !!t.spam, spamReason: t.spam_reason, preview: t.last_body ? (await decryptField(k, t.last_body)).slice(0, 140) : '',
  })));
  return c.json({ ok: true, threads, counts });
});

async function threadDetail(c: C, id: number, markRead: boolean) {
  const t = await c.env.DB.prepare('SELECT * FROM threads WHERE id = ?').bind(id).first<ThreadRow>();
  if (!t) return null;
  const { results } = await c.env.DB.prepare('SELECT id, direction, source, body_enc, attachments, created_at FROM messages WHERE thread_id = ? ORDER BY id')
    .bind(id).all<{ id: number; direction: string; source: string; body_enc: string; attachments: string | null; created_at: string }>();
  if (markRead && t.unread) await c.env.DB.prepare('UPDATE threads SET unread = 0 WHERE id = ?').bind(id).run();
  const k = c.env.FIELD_KEY;
  const email = await decryptField(k, t.email_enc);
  const others = await c.env.DB.prepare('SELECT id, subject, status, last_message_at FROM threads WHERE email_lookup = ? AND id != ? ORDER BY id DESC LIMIT 20')
    .bind(t.email_lookup, id).all<{ id: number; subject: string; status: string; last_message_at: string }>();
  return {
    id: t.id, subject: t.subject, topic: t.topic, device: t.device, status: t.status, name: t.name, email, createdAt: t.created_at,
    spam: !!t.spam, spamReason: t.spam_reason,
    blocked: !!(await c.env.DB.prepare('SELECT 1 FROM blocked_senders WHERE email_lookup = ?').bind(t.email_lookup).first()),
    otherThreads: others.results,
    messages: await Promise.all(results.map(async (m) => ({
      id: m.id, direction: m.direction, source: m.source, at: m.created_at, body: await decryptField(k, m.body_enc),
      attachments: (m.attachments ? JSON.parse(m.attachments) : []).map((a: { key: string; name: string; type: string; size: number }) => ({
        name: a.name, type: a.type, size: a.size, url: `/api/admin/files/${encodeURIComponent(a.key)}`,
      })),
    }))),
  };
}

const idParam = (c: C) => Number(c.req.param('id'));

app.get('/api/admin/threads/:id{[0-9]+}', async (c) => {
  const d = await threadDetail(c, idParam(c), true);
  return d ? c.json({ ok: true, thread: d }) : fail(c, 404, 'Conversation not found.');
});

app.post('/api/admin/threads/:id{[0-9]+}/reply', async (c) => {
  const id = idParam(c);
  const b = await readJson(c);
  const sp = await c.env.DB.prepare('SELECT spam FROM threads WHERE id = ?').bind(id).first<{ spam: number }>();
  if (sp?.spam) return fail(c, 400, 'This conversation is in Spam. Choose “Not spam” first if you really want to answer it.');
  try {
    await sendReply(c.env, id, String(b.body ?? ''));
  } catch (e) {
    if (e instanceof MessageError) return fail(c, 400, e.message);
    throw e;
  }
  if (b.close) await c.env.DB.prepare("UPDATE threads SET status = 'closed' WHERE id = ?").bind(id).run();
  return c.json({ ok: true, thread: await threadDetail(c, id, true) });
});

app.post('/api/admin/threads/:id{[0-9]+}/status', async (c) => {
  const id = idParam(c);
  const status = (await readJson(c)).status === 'closed' ? 'closed' : 'open';
  const r = await c.env.DB.prepare("UPDATE threads SET status = ?, unread = CASE WHEN ? = 'closed' THEN 0 ELSE unread END WHERE id = ?").bind(status, status, id).run();
  return r.meta.changes ? c.json({ ok: true }) : fail(c, 404, 'Conversation not found.');
});

app.post('/api/admin/threads/:id{[0-9]+}/spam', async (c) => {
  const id = idParam(c);
  const b = await readJson(c);
  const t = await c.env.DB.prepare('SELECT email_lookup FROM threads WHERE id = ?').bind(id).first<{ email_lookup: string }>();
  if (!t) return fail(c, 404, 'Conversation not found.');
  if (b.spam) {
    await c.env.DB.batch([
      c.env.DB.prepare("UPDATE threads SET spam = 1, spam_reason = 'Marked as spam', spam_at = ?, unread = 0 WHERE id = ?").bind(now(), id),
      ...(b.block ? [c.env.DB.prepare('INSERT OR IGNORE INTO blocked_senders (email_lookup, thread_id, created_at) VALUES (?, ?, ?)').bind(t.email_lookup, id, now())] : []),
    ]);
  } else {
    await c.env.DB.batch([
      c.env.DB.prepare('UPDATE threads SET spam = 0, spam_reason = NULL, spam_at = NULL WHERE id = ?').bind(id),
      c.env.DB.prepare('DELETE FROM blocked_senders WHERE email_lookup = ?').bind(t.email_lookup),
    ]);
  }
  return c.json({ ok: true });
});

// Erase a conversation for good (a customer asking for their messages to be deleted).
app.delete('/api/admin/threads/:id{[0-9]+}', async (c) => {
  await eraseThread(c.env, idParam(c));
  return c.json({ ok: true });
});

app.get('/api/admin/files/:key{.+}', async (c) => {
  const key = decodeURIComponent(c.req.param('key'));
  if (!key.startsWith('messages/') || key.includes('..')) return fail(c, 404, 'Not found.');
  const obj = await c.env.FILES.get(key);
  if (!obj) return fail(c, 404, 'Not found.');
  const type = obj.httpMetadata?.contentType ?? 'application/octet-stream';
  const inline = /^image\/(png|jpeg|gif|webp|heic)$/.test(type);
  const name = key.split('/').pop()!.replace(/^[^-]+-/, '').replace(/"/g, '');
  return new Response(obj.body, {
    headers: {
      'Content-Type': inline ? type : 'application/octet-stream',
      'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${name}"`,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox",
      'Cache-Control': 'private, no-store',
    },
  });
});

app.get('/api/admin/badge', async (c) => {
  const r = await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM threads t WHERE ${NEEDS_REPLY_SQL}`).first<{ n: number }>();
  return c.json({ ok: true, needsReply: r?.n ?? 0 });
});

// Notification list: who gets a "new support message" email.
app.get('/api/admin/settings', async (c) => c.json({ ok: true, notify: await notifyList(c.env), me: c.get('adminEmail') }));

app.put('/api/admin/settings', async (c) => {
  const b = await readJson(c);
  const emails = parseNotifyList(Array.isArray(b.notify) ? b.notify.map(String).join(';') : '');
  const bad = emails.find((e) => !isEmail(e));
  if (bad) return fail(c, 400, `“${bad.slice(0, 80)}” isn’t a valid email address.`);
  if (emails.length > 5) return fail(c, 400, 'Keep the list to 5 addresses or fewer.');
  await c.env.DB.prepare("INSERT INTO settings (key, value) VALUES ('notify_emails', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(emails.join(';')).run();
  return c.json({ ok: true, notify: emails });
});

app.post('/api/admin/settings/test', async (c) => {
  const list = await notifyList(c.env);
  if (!list.length) return fail(c, 400, 'Add at least one address first.');
  await Promise.all(list.map((to) => sendMail(c.env, { to, subject: 'Test: Armored Vault support notifications',
    text: `This is a test from the Armored Vault support inbox. You'll get an email like this whenever a customer writes in.\n\n${c.env.SITE_ORIGIN}/admin` })));
  return c.json({ ok: true, sent: list.length });
});

// Saved replies.
app.get('/api/admin/snippets', async (c) => c.json({ ok: true, snippets: (await c.env.DB.prepare('SELECT id, title, body FROM snippets ORDER BY title').all()).results }));

app.post('/api/admin/snippets', async (c) => {
  const b = await readJson(c);
  const title = clean(b.title, 80);
  const body = typeof b.body === 'string' ? b.body.trim().slice(0, 5000) : '';
  if (!title || body.length < 2) return fail(c, 400, 'A saved reply needs a title and some text.');
  const id = Number(b.id) || 0;
  if (id) await c.env.DB.prepare('UPDATE snippets SET title = ?, body = ?, updated_at = ? WHERE id = ?').bind(title, body, now(), id).run();
  else await c.env.DB.prepare('INSERT INTO snippets (title, body, updated_at) VALUES (?, ?, ?)').bind(title, body, now()).run();
  return c.json({ ok: true });
});

app.delete('/api/admin/snippets/:id{[0-9]+}', async (c) => {
  await c.env.DB.prepare('DELETE FROM snippets WHERE id = ?').bind(idParam(c)).run();
  return c.json({ ok: true });
});

// ─── Development only ────────────────────────────────────────────────

app.post('/api/dev/inbound', async (c) => {
  if (!isDev(c.env)) return c.notFound();
  const bytes = new TextEncoder().encode(await c.req.text());
  let rejected: string | null = null;
  await handleInbound(c.env, { from: c.req.header('X-Envelope-From') ?? '', to: c.env.SUPPORT_ADDRESS, raw: new Response(bytes).body!, rawSize: bytes.byteLength, setReject: (r) => { rejected = r; } });
  return c.json({ ok: !rejected, rejected });
});

app.get('/api/dev/outbox', async (c) => {
  if (!isDev(c.env)) return c.notFound();
  const { results } = await c.env.DB.prepare('SELECT * FROM dev_outbox ORDER BY id DESC LIMIT 20').all();
  return c.html(`<pre style="white-space:pre-wrap;font:13px ui-monospace,monospace">${results.map((m) => esc(JSON.stringify(m, null, 2))).join('\n\n')}</pre>`);
});

app.notFound((c) => (c.req.path.startsWith('/api/') ? fail(c, 404, 'Not found.') : c.env.ASSETS.fetch(c.req.raw)));

app.onError((err, c) => {
  console.error('Unhandled error', err instanceof Error ? err.stack ?? err.message : String(err));
  return c.req.path.startsWith('/api/') ? c.json({ ok: false, error: 'Something went wrong on my end. Please try again.' }, 500) : c.text('Something went wrong.', 500);
});

export default {
  fetch: app.fetch,
  email: async (message: ForwardableEmailMessage, env: Env) => { await handleInbound(env, message); },
  scheduled: async (_e: ScheduledController, env: Env, ctx: ExecutionContext) => { ctx.waitUntil(nightly(env)); },
} satisfies ExportedHandler<Env>;

