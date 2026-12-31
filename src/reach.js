/**
 * Pure helpers for the reach engine.
 *
 * Everything in this module is side-effect free so it can be unit tested
 * without touching disk, network or the clock.
 */

export const CHANNELS = ['email', 'sms'];

export const DEFAULT_SETTINGS = {
  /** Hard ceiling of messages the agent may send per channel per UTC day. */
  dailyCap: { email: 200, sms: 100 },
  /** Minimum gap between two touches to the same lead, in hours. */
  minHoursBetweenTouches: 20,
  /**
   * Local send window. The agent never messages outside of it, so a lead is
   * not woken up at 3am by an automated sequence.
   */
  quietHours: { start: 9, end: 20 },
  /** IANA zone the send window is evaluated in (e.g. 'Asia/Kolkata'). Null = server local. */
  timezone: null,
  /** Transport used to hand a rendered message to the outside world. */
  transport: 'console',
  /** Used when transport === 'webhook'. */
  webhookUrl: null,
  /** Word list that ends a sequence immediately when it shows up in a reply. */
  optOutKeywords: [
    'stop',
    'unsubscribe',
    'opt out',
    'opt-out',
    'remove me',
    'do not contact',
    'dont contact',
    "don't contact",
  ],
};

/* -------------------------------------------------------------------------- */
/* templates                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Merge `{{field}}` placeholders with lead data.
 *
 * Unknown or empty fields are reported in `missing` instead of being silently
 * dropped, so the UI can warn about a half filled campaign before it goes out.
 */
export function renderTemplate(template, lead = {}) {
  const fields = {
    name: lead.name ?? '',
    first_name: String(lead.name ?? '').trim().split(/\s+/)[0] || '',
    company: lead.company ?? '',
    role: lead.role ?? '',
    email: lead.email ?? '',
    phone: lead.phone ?? '',
  };

  const missing = new Set();
  const text = String(template ?? '').replace(
    /{{\s*([a-zA-Z0-9_]+)\s*}}/g,
    (match, key) => {
      if (!(key in fields)) {
        missing.add(key);
        return match;
      }
      if (!fields[key]) {
        missing.add(key);
        return '';
      }
      return fields[key];
    },
  );

  return {
    text: text.replace(/[ \t]+\n/g, '\n').trim(),
    missing: [...missing],
  };
}

/** Placeholders a template uses, regardless of whether the lead fills them. */
export function templateFields(template) {
  return [...String(template ?? '').matchAll(/{{\s*([a-zA-Z0-9_]+)\s*}}/g)].map(
    (m) => m[1],
  );
}

/* -------------------------------------------------------------------------- */
/* consent + suppression                                                      */
/* -------------------------------------------------------------------------- */

export function normalizeEmail(value) {
  const email = String(value ?? '').trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : '';
}

export function normalizePhone(value) {
  const digits = String(value ?? '').replace(/[^\d+]/g, '');
  if (!digits) return '';
  return digits.startsWith('+') ? digits : `+${digits}`;
}

export function normalizeKey(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  return raw.includes('@') ? normalizeEmail(raw) : normalizePhone(raw);
}

/** Is the lead reachable on the given channel at all? */
export function hasAddress(lead, channel) {
  return channel === 'email' ? Boolean(normalizeEmail(lead.email)) : Boolean(normalizePhone(lead.phone));
}

export function isSuppressed(lead, suppression = []) {
  const keys = new Set(
    suppression
      .filter((entry) => entry && entry.active !== false)
      .map((entry) => normalizeKey(entry.value))
      .filter(Boolean),
  );
  return [lead.email, lead.phone].some((value) => {
    const key = normalizeKey(value);
    return Boolean(key) && keys.has(key);
  });
}

/**
 * Decide whether a single message may be sent right now.
 *
 * Returns either `{ ok: true }` or `{ ok: false, reason, terminal, retryAt }`.
 * `terminal` means the enrollment must stop (no_consent, suppressed, ...),
 * while a non-terminal result is a deferral the engine can retry later.
 */
export function eligibility({
  lead,
  campaign,
  settings = DEFAULT_SETTINGS,
  suppression = [],
  sentToday = 0,
  lastTouchAt = null,
  now = new Date(),
  stepIndex = 0,
}) {
  if (!lead) return { ok: false, reason: 'lead_missing', terminal: true };
  if (!campaign) return { ok: false, reason: 'campaign_missing', terminal: true };
  if (campaign.status !== 'running') {
    return { ok: false, reason: 'campaign_not_running', terminal: false };
  }

  const channel = campaign.channel ?? 'email';

  // 1. Consent is checked first and is never bypassed.
  if (lead.consent?.granted !== true) {
    return { ok: false, reason: 'no_consent', terminal: true };
  }
  if (lead.status === 'optedOut') {
    return { ok: false, reason: 'opted_out', terminal: true };
  }
  if (lead.status === 'bounced') {
    return { ok: false, reason: 'bounced', terminal: true };
  }
  if (isSuppressed(lead, suppression)) {
    return { ok: false, reason: 'suppressed', terminal: true };
  }
  if (!hasAddress(lead, channel)) {
    return { ok: false, reason: `missing_${channel}`, terminal: true };
  }

  // 2. Pacing: one touch per lead per `minHoursBetweenTouches`.
  const gapMs = Math.max(0, Number(settings.minHoursBetweenTouches ?? 0)) * 3600_000;
  if (lastTouchAt && gapMs > 0) {
    const last = new Date(lastTouchAt).getTime();
    if (Number.isFinite(last) && now.getTime() - last < gapMs) {
      return {
        ok: false,
        reason: 'pacing',
        terminal: false,
        retryAt: new Date(last + gapMs),
      };
    }
  }

  // 3. Quiet hours.
  const window = quietWindow(settings.quietHours, now, settings.timezone ?? null);
  if (window.outside) {
    return { ok: false, reason: 'quiet_hours', terminal: false, retryAt: window.retryAt };
  }

  // 4. Daily cap.
  const cap = Number(settings.dailyCap?.[channel] ?? 0);
  if (cap > 0 && sentToday >= cap) {
    return { ok: false, reason: 'daily_cap', terminal: false, retryAt: window.retryAt };
  }

  return { ok: true, reason: null, terminal: false, stepIndex };
}

/**
 * Clock reading inside a timezone, without pulling in a date library.
 * Returns the hour as a float (13.5 = 13:30) plus the zone offset in ms.
 */
export function clockIn(now = new Date(), timeZone = null) {
  const offset = zoneOffset(now, timeZone);
  const ms = now.getTime() + offset;
  const msOfDay = ((ms % 86_400_000) + 86_400_000) % 86_400_000;
  return { hour: msOfDay / 3_600_000, offset };
}

function zoneOffset(date, timeZone) {
  if (!timeZone) return -date.getTimezoneOffset() * 60_000;
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).formatToParts(date);
    const value = Object.fromEntries(
      parts.filter((part) => part.type !== 'literal').map((part) => [part.type, part.value]),
    );
    const asUtc = Date.UTC(
      Number(value.year),
      Number(value.month) - 1,
      Number(value.day),
      Number(value.hour) % 24,
      Number(value.minute),
      Number(value.second),
    );
    const truncated = Math.floor(date.getTime() / 1000) * 1000;
    return asUtc - truncated;
  } catch {
    return -date.getTimezoneOffset() * 60_000;
  }
}

/**
 * Is `now` outside the send window? If so, `retryAt` is the next opening time,
 * expressed as a real instant in the configured timezone.
 */
export function quietWindow(
  quietHours = DEFAULT_SETTINGS.quietHours,
  now = new Date(),
  timeZone = null,
) {
  const start = Number(quietHours?.start ?? 0);
  const end = Number(quietHours?.end ?? 24);

  if (start <= 0 && end >= 24) return { outside: false, retryAt: null };

  const { hour, offset } = clockIn(now, timeZone);
  const inside = start <= end ? hour >= start && hour < end : hour >= start || hour < end;
  if (inside) return { outside: false, retryAt: null };

  // Walk the wall clock to the next opening, then convert back to an instant.
  const wall = new Date(now.getTime() + offset);
  wall.setUTCMinutes(0, 0, 0);
  if (start <= end) {
    if (hour < start) wall.setUTCHours(start);
    else {
      wall.setUTCDate(wall.getUTCDate() + 1);
      wall.setUTCHours(start);
    }
  } else {
    wall.setUTCHours(start);
  }
  const retryAt = new Date(wall.getTime() - offset);
  return { outside: true, retryAt };
}

export function dayKey(now = new Date()) {
  return now.toISOString().slice(0, 10);
}

export function detectOptOut(text, keywords = DEFAULT_SETTINGS.optOutKeywords) {
  const body = String(text ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
  if (!body) return false;
  return keywords.some((keyword) => {
    const needle = String(keyword).toLowerCase();
    return body === needle || body.includes(needle);
  });
}

/* -------------------------------------------------------------------------- */
/* csv                                                                        */
/* -------------------------------------------------------------------------- */

/**
 * Small RFC4180-ish parser: quoted fields, escaped quotes, CRLF and blank lines.
 * Returns an array of string arrays.
 */
export function parseCsv(input) {
  const text = String(input ?? '').replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;

  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (char === '"') {
        quoted = false;
      } else {
        field += char;
      }
      continue;
    }
    if (char === '"') {
      quoted = true;
    } else if (char === ',') {
      row.push(field);
      field = '';
    } else if (char === '\n') {
      row.push(field);
      field = '';
      rows.push(row);
      row = [];
    } else if (char !== '\r') {
      field += char;
    }
  }
  if (field.length || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows
    .map((cells) => cells.map((cell) => cell.trim()))
    .filter((cells) => cells.some((cell) => cell !== ''));
}

const HEADER_ALIASES = {
  name: ['name', 'full_name', 'fullname', 'contact', 'lead'],
  email: ['email', 'e-mail', 'mail', 'email_address'],
  phone: ['phone', 'mobile', 'phone_number', 'whatsapp'],
  company: ['company', 'org', 'organization', 'business'],
  role: ['role', 'title', 'designation', 'job_title'],
  tags: ['tags', 'tag', 'segment'],
  consent: ['consent', 'opt_in', 'optin', 'subscribed', 'gdpr'],
  source: ['source', 'consent_source', 'where'],
};

const TRUE_VALUES = new Set(['true', '1', 'yes', 'y', 'granted', 'optin', 'opt-in', 'subscribed']);

/**
 * Map a CSV (header row optional) to lead drafts.
 * Header detection is keyword based; a file without a header is read as
 * name,email,phone,company,tags,consent.
 */
export function leadsFromCsv(input) {
  const rows = parseCsv(input);
  if (!rows.length) return { drafts: [], skipped: [] };

  const first = rows[0].map((cell) => cell.toLowerCase().replace(/\s+/g, '_'));
  const headerMap = {};
  let hasHeader = false;
  for (const [field, aliases] of Object.entries(HEADER_ALIASES)) {
    const index = first.findIndex((cell) => aliases.includes(cell));
    if (index !== -1) {
      headerMap[field] = index;
      hasHeader = true;
    }
  }

  const columns = hasHeader
    ? headerMap
    : { name: 0, email: 1, phone: 2, company: 3, tags: 4, consent: 5 };
  const dataRows = hasHeader ? rows.slice(1) : rows;

  const drafts = [];
  const skipped = [];
  for (const [index, cells] of dataRows.entries()) {
    const pick = (field) => {
      const column = columns[field];
      return column === undefined ? '' : String(cells[column] ?? '').trim();
    };
    const email = normalizeEmail(pick('email'));
    const phone = normalizePhone(pick('phone'));
    if (!email && !phone) {
      skipped.push({ row: index + 1, reason: 'no_email_or_phone' });
      continue;
    }
    const consentRaw = pick('consent').toLowerCase();
    drafts.push({
      name: pick('name') || email.split('@')[0] || phone,
      email,
      phone,
      company: pick('company'),
      role: pick('role'),
      tags: pick('tags')
        .split(/[;|]/)
        .map((tag) => tag.trim())
        .filter(Boolean),
      consent: {
        granted: TRUE_VALUES.has(consentRaw),
        source: pick('source') || 'csv import',
      },
    });
  }
  return { drafts, skipped };
}

/* -------------------------------------------------------------------------- */
/* misc                                                                       */
/* -------------------------------------------------------------------------- */

export function pct(part, total) {
  if (!total) return 0;
  return Math.round((part / total) * 1000) / 10;
}

export function clampText(value, max = 4000) {
  const text = String(value ?? '');
  return text.length > max ? `${text.slice(0, max)}…` : text;
}
