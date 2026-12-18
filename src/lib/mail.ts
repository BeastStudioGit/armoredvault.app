// Outgoing email. Everything is sent as "Armored Vault Support <support@armoredvault.app>", so a customer
// can simply reply and the answer lands back in the support inbox. Development: stored in dev_outbox.
import type { Env } from '../env';
import { isDev } from '../env';
import { esc, now } from './util';

export type Mail = { to: string; subject: string; text: string; html?: string; headers?: Record<string, string> };

export async function sendMail(env: Env, mail: Mail): Promise<string | null> {
  if (isDev(env)) {
    await env.DB.prepare('INSERT INTO dev_outbox (to_addr, subject, body_text, created_at) VALUES (?, ?, ?, ?)')
      .bind(mail.to, mail.subject, mail.text, now()).run();
    return `<dev-${Date.now()}-${Math.random().toString(36).slice(2)}@armoredvault.app>`;
  }
  if (!env.EMAIL) throw new Error('Email sending is not configured');
  const res = await env.EMAIL.send({
    from: { name: 'Armored Vault Support', email: env.SUPPORT_ADDRESS },
    to: mail.to,
    subject: mail.subject,
    text: mail.text,
    ...(mail.html ? { html: mail.html } : {}),
    ...(mail.headers ? { headers: mail.headers } : {}),
  });
  return res.messageId ?? null;
}

/** A message to a customer: plain text plus a simple dark-header HTML version. */
export function customerMail(env: Env, body: string, subject: string): Pick<Mail, 'subject' | 'text' | 'html'> {
  const host = env.SITE_ORIGIN.replace(/^https?:\/\//, '');
  const text = `${body}\n\n—\nArmored Vault Support\n${env.SITE_ORIGIN}\nJust reply to this email to answer. Please never send your passphrase — I'll never ask for it.`;
  const html = `<!doctype html><html><body style="margin:0;padding:0;background:#eef1f6">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#eef1f6;padding:28px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background:#ffffff;border-radius:12px;overflow:hidden;font-family:-apple-system,Helvetica,Arial,sans-serif">
<tr><td style="background:#0b1424;padding:18px 28px">
<img src="${env.SITE_ORIGIN}/assets/app-icon.png" width="36" height="36" alt="" style="display:inline-block;vertical-align:middle;border:0;border-radius:8px">
<span style="display:inline-block;vertical-align:middle;margin-left:12px;color:#ffffff;font:600 17px -apple-system,Helvetica,Arial,sans-serif">Armored Vault Support</span></td></tr>
<tr><td style="padding:28px;font-size:16px;line-height:1.6;color:#1f2937">${esc(body).replace(/\n/g, '<br>')}</td></tr>
<tr><td style="padding:18px 28px;border-top:1px solid #e5e7eb;font-size:12px;line-height:1.6;color:#6b7280">
Armored Vault Support · <a href="${env.SITE_ORIGIN}" style="color:#6b7280">${host}</a><br>
Just reply to this email to answer. Please never send your passphrase — I'll never ask for it.</td></tr>
</table></td></tr></table></body></html>`;
  return { subject, text, html };
}
