-- Armored Vault support inbox. Customers reach support through support@armoredvault.app (Cloudflare Email
-- Routing → this Worker) or the form on armoredvault.app/support.html. Robert answers from /admin, and every
-- reply goes out as "Armored Vault Support <support@armoredvault.app>".
-- The sender's address and every message body are encrypted (AES-256-GCM, FIELD_KEY); addresses are matched
-- through a keyed hash (LOOKUP_KEY), never stored in plain text.

CREATE TABLE threads (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  name            TEXT,                               -- name the sender gave (form) or their mail display name
  email_enc       TEXT NOT NULL,
  email_lookup    TEXT NOT NULL,
  subject         TEXT NOT NULL,
  topic           TEXT,                               -- form topic (question, bug, purchase, feature, other)
  device          TEXT,                               -- "iPhone · AV 3.1 (12) · iOS 26.2", from the form / in-app link
  status          TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  unread          INTEGER NOT NULL DEFAULT 0,
  spam            INTEGER NOT NULL DEFAULT 0,
  spam_reason     TEXT,
  spam_at         TEXT,
  created_at      TEXT NOT NULL,
  last_message_at TEXT NOT NULL
);
CREATE INDEX threads_email ON threads(email_lookup);
CREATE INDEX threads_recent ON threads(status, last_message_at);
CREATE INDEX threads_spam ON threads(spam, spam_at);

CREATE TABLE messages (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_id       INTEGER NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  direction       TEXT NOT NULL CHECK (direction IN ('in', 'out')),
  source          TEXT NOT NULL CHECK (source IN ('email', 'form', 'staff', 'auto')),
  body_enc        TEXT NOT NULL,
  message_id      TEXT,                               -- email Message-ID, for threading replies
  attachments     TEXT,                               -- JSON [{key, name, type, size}] in R2 under messages/
  created_at      TEXT NOT NULL
);
CREATE INDEX messages_thread ON messages(thread_id, id);
CREATE INDEX messages_msgid ON messages(message_id);

CREATE TABLE blocked_senders (
  email_lookup    TEXT PRIMARY KEY,
  thread_id       INTEGER,
  created_at      TEXT NOT NULL
);

-- Saved replies ("canned answers") for the questions that come up again and again.
CREATE TABLE snippets (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  title           TEXT NOT NULL,
  body            TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);

CREATE TABLE settings (
  key             TEXT PRIMARY KEY,
  value           TEXT NOT NULL
);

CREATE TABLE rate_events (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  bucket          TEXT NOT NULL,
  created_at      TEXT NOT NULL
);
CREATE INDEX rate_events_bucket ON rate_events(bucket, created_at);

-- Development only: outgoing email lands here instead of being sent.
CREATE TABLE dev_outbox (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  to_addr         TEXT NOT NULL,
  subject         TEXT NOT NULL,
  body_text       TEXT NOT NULL,
  created_at      TEXT NOT NULL
);

INSERT INTO snippets (title, body, updated_at) VALUES
 ('Forgot passphrase', 'I''m sorry — I can''t recover a forgotten passphrase. Armored Vault is built so that nobody (not me, not Apple) can open your vault without it; there is no back door.

If you still have a Full Armored Vault Backup made with a passphrase you remember, you can restore it. Otherwise, "Forgot passphrase?" on the lock screen resets that vault so you can start fresh — the files in it are permanently erased.', datetime('now')),
 ('Restore purchases', 'To bring back Armored Vault Plus on a new or reset device: open Settings (gear icon) → Armored Vault Plus → Restore Purchases, signed in with the same Apple Account you bought it with. If you''re part of a Family Sharing group, Plus is shared automatically.', datetime('now')),
 ('Ask for device details (emails only)', 'Thanks for reaching out! So I can look into this, could you tell me:
• which device (Mac, iPad or iPhone) and its system version,
• the Armored Vault version (Settings → About),
• and what you expected to happen versus what happened?

Please don''t send your passphrase or anything from inside your vault — I''ll never need it.', datetime('now'));
