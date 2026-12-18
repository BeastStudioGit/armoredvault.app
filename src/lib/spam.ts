// Junk check for email sent to support@ (the address is public, so phishing and spam arrive there).
// Scores a few independent signals; a total of 4+ is spam. Callers skip this for people we know
// (anyone already in a conversation with us) so a real customer is never hidden.

export type SpamInput = {
  fromAddr: string;
  fromName: string;
  subject: string;
  body: string;                 // plain text (already converted from HTML when needed)
  html?: string;                // raw HTML, for links hidden behind buttons
  headers: { key: string; value: string }[];
};

const THRESHOLD = 4;

// Companies phishers pretend to be.
const BRANDS = /\b(pay\s?pal|apple\s?id|icloud|itunes|microsoft|office\s?365|outlook|onedrive|sharepoint|netflix|amazon|wells\s?fargo|chase|bank of america|citi\s?bank|capital one|coinbase|binance|metamask|docusign|dropbox|geek\s?squad|norton|mcafee|usps|fed\s?ex|dhl|irs|venmo|zelle|cash\s?app|facebook|instagram|meta business|whats\s?app)\b/i;

// Wording that shows up in phishing and scams, almost never in a customer's question.
const PHISHY = [
  /\b(log|sign)\s?-?in to (your|view|read|access)\b/i,
  /\bverify your (account|identity|email|information|payment)/i,
  /\bconfirm your (account|identity|payment|billing|details)/i,
  /\b(update|validate) your (payment|billing|account|card)/i,
  /\baccount (has been |was |is |will be )?(suspended|limited|locked|restricted|disabled|on hold)/i,
  /\bunusual (sign[\s-]?in )?activity\b/i,
  /\bpassword (will )?(expire|expires|expired)\b/i,
  /\bmailbox (is )?(full|quota|storage)/i,
  /\byou have (a )?new (message|document|voicemail|fax) in your\b/i,
  /\b(message cent(re|er)|secure message)\b.*\b(log|sign)/i,
  /\b(bitcoin|crypto(currency)? wallet|seed phrase|gift card|wire transfer|western union)\b/i,
  /\bclaim your (prize|reward|refund|funds)\b/i,
  /\b(seo|backlinks|guest post|web design services|rank (your|on) google|lead generation)\b/i,
];

// Link wrappers and redirectors used to hide where a link really goes.
const SNEAKY_LINKS = /(doubleclick\.net|ampproject\.org\/c\/|[?&]adurl=|google\.[a-z.]+\/url\?|bit\.ly\/|tinyurl\.com|t\.co\/|rebrand\.ly|cutt\.ly|is\.gd\/|ow\.ly\/|lnkd\.in|firebasestorage\.googleapis|ipfs\.|\.web\.app\/|\.r2\.dev\/|\.pages\.dev\/|\.workers\.dev\/|herokuapp\.com|wixsite\.com|weebly\.com|blogspot\.)/i;

// Only addresses that can't receive mail — a real person writing to us never uses one.
const NOREPLY = /^(no[-_.]?reply|do[-_.]?not[-_.]?reply|donotreply|mailer|bounces?)([-_.+].*)?$/i;

/** Sender-forgery checks the receiving mail server recorded (SPF / DKIM / DMARC). */
function authFailures(headers: SpamInput['headers']): { dmarcFail: boolean; spfFail: boolean; dkimPass: boolean } {
  const text = headers
    .filter((h) => /^(arc-)?authentication-results$|^received-spf$/i.test(h.key))
    .map((h) => h.value.toLowerCase()).join(' ; ');
  return {
    dmarcFail: /\bdmarc=fail\b/.test(text),
    spfFail: /\bspf=(fail|softfail)\b/.test(text) || /^\s*(fail|softfail)\b/m.test(headers.filter((h) => /^received-spf$/i.test(h.key)).map((h) => h.value.toLowerCase()).join('\n')),
    dkimPass: /\bdkim=pass\b/.test(text),
  };
}

/** Returns a short human reason when the email looks like spam, or null when it looks fine. */
export function spamCheck(m: SpamInput): string | null {
  const reasons: string[] = [];
  let score = 0;
  const head = `${m.subject}\n${m.body.slice(0, 3000)}`;
  const local = m.fromAddr.split('@')[0] ?? '';
  const domain = (m.fromAddr.split('@')[1] ?? '').toLowerCase();

  const auth = authFailures(m.headers);
  if (auth.dmarcFail) { score += 3; reasons.push('failed sender check (DMARC)'); }
  else if (auth.spfFail && !auth.dkimPass) { score += 2; reasons.push('failed sender check (SPF)'); }

  if (NOREPLY.test(local) || /^(no[-\s]?reply|do not reply)$/i.test(m.fromName.trim())) { score += 2; reasons.push('sent from a “noreply” address'); }

  const brand = BRANDS.exec(head);
  if (brand) {
    const word = brand[0].toLowerCase().replace(/\s/g, '');
    if (!domain.replace(/[.-]/g, '').includes(word.slice(0, 6))) { score += 2; reasons.push(`claims to be ${brand[0]}`); }
  }

  const phishy = PHISHY.filter((r) => r.test(head)).length;
  if (phishy) { score += Math.min(3, phishy + 1); reasons.push('phishing / scam wording'); }

  if (SNEAKY_LINKS.test(`${m.body}\n${m.html ?? ''}`)) { score += 2; reasons.push('disguised links'); }

  return score >= THRESHOLD ? reasons.join('; ') : null;
}
