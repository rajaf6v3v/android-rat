import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  DEFAULT_SETTINGS,
  detectOptOut,
  eligibility,
  leadsFromCsv,
  normalizePhone,
  parseCsv,
  quietWindow,
  renderTemplate,
} from '../src/reach.js';
import { applyInbound, enroll, summary, tick } from '../src/engine.js';
import { Store } from '../src/store.js';

/* ------------------------------------------------------------------ setup */

function tempStore() {
  const dir = mkdtempSync(join(tmpdir(), 'agent-reach-'));
  const store = new Store(join(dir, 'store.json'));
  store.data.leads = [];
  store.data.campaigns = [];
  store.data.enrollments = [];
  store.data.outbox = [];
  store.data.suppression = [];
  store.data.events = [];
  store.data.counters = {};
  store.data.settings = {
    ...DEFAULT_SETTINGS,
    quietHours: { start: 0, end: 24 },
    minHoursBetweenTouches: 0,
    dailyCap: { email: 100, sms: 100 },
    transport: 'console',
  };
  store.save();
  return { store, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function makeLead(store, overrides = {}) {
  const lead = {
    id: `lead-${Math.random().toString(36).slice(2, 9)}`,
    name: 'Test Lead',
    email: 'test@example.com',
    phone: '+919800000000',
    company: 'Example Co',
    role: 'Founder',
    tags: [],
    consent: { granted: true, source: 'unit test', at: new Date().toISOString() },
    status: 'new',
    lastTouchAt: null,
    touches: 0,
    createdAt: new Date().toISOString(),
    ...overrides,
  };
  store.data.leads.push(lead);
  store.save();
  return lead;
}

function makeCampaign(store, overrides = {}) {
  const campaign = {
    id: `camp-${Math.random().toString(36).slice(2, 9)}`,
    name: 'Unit campaign',
    channel: 'email',
    status: 'running',
    steps: [{ delayHours: 0, subject: 'Hi {{first_name}}', template: 'Hello {{first_name}} from {{company}}.' }],
    createdAt: new Date().toISOString(),
    ...overrides,
  };
  store.data.campaigns.push(campaign);
  store.save();
  return campaign;
}

/* -------------------------------------------------------------- templates */

test('renderTemplate fills merge fields and reports missing ones', () => {
  const result = renderTemplate('Hi {{first_name}} at {{company}} — {{unknown}}', {
    name: 'Priya Nair',
    company: 'Stonefield',
  });
  assert.equal(result.text, 'Hi Priya at Stonefield — {{unknown}}');
  assert.deepEqual(result.missing, ['unknown']);
});

test('renderTemplate flags an empty lead field instead of leaving it silent', () => {
  const result = renderTemplate('Hello {{first_name}}!', { name: '' });
  assert.equal(result.text, 'Hello !');
  assert.deepEqual(result.missing, ['first_name']);
});

/* ------------------------------------------------------------------ input */

test('normalizePhone keeps a single leading plus', () => {
  assert.equal(normalizePhone('+91 98000 00001'), '+919800000001');
  assert.equal(normalizePhone('919800000001'), '+919800000001');
  assert.equal(normalizePhone(''), '');
});

test('parseCsv handles quotes, commas and CRLF', () => {
  const rows = parseCsv('name,email\r\n"Mehta, Aarav",aarav@x.in\r\n"Say ""hi""",s@x.in\r\n');
  assert.deepEqual(rows, [
    ['name', 'email'],
    ['Mehta, Aarav', 'aarav@x.in'],
    ['Say "hi"', 's@x.in'],
  ]);
});

test('leadsFromCsv maps headers and reads consent flags', () => {
  const { drafts, skipped } = leadsFromCsv(
    'name,email,phone,company,consent\nAarav,aarav@x.in,,Northloop,yes\nRahul,rahul@x.in,,Bricklane,no\nNobody,,,,\n',
  );
  assert.equal(drafts.length, 2);
  assert.equal(drafts[0].consent.granted, true);
  assert.equal(drafts[1].consent.granted, false);
  assert.equal(skipped.length, 1);
  assert.equal(skipped[0].reason, 'no_email_or_phone');
});

/* ------------------------------------------------------------- eligibility */

test('eligibility refuses a lead without consent, terminally', () => {
  const verdict = eligibility({
    lead: { consent: { granted: false }, status: 'new', email: 'a@b.co' },
    campaign: { status: 'running', channel: 'email' },
    settings: { ...DEFAULT_SETTINGS, quietHours: { start: 0, end: 24 } },
  });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.reason, 'no_consent');
  assert.equal(verdict.terminal, true);
});

test('eligibility defers inside quiet hours and proposes a retry time', () => {
  const now = new Date();
  now.setHours(3, 30, 0, 0);
  const verdict = eligibility({
    lead: { consent: { granted: true }, status: 'new', email: 'a@b.co' },
    campaign: { status: 'running', channel: 'email' },
    settings: { ...DEFAULT_SETTINGS, quietHours: { start: 9, end: 20 } },
    now,
  });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.reason, 'quiet_hours');
  assert.equal(verdict.terminal, false);
  assert.ok(verdict.retryAt instanceof Date);
  assert.ok(verdict.retryAt.getTime() > now.getTime());
});

test('eligibility enforces pacing between touches', () => {
  const now = new Date('2026-03-02T12:00:00Z');
  const verdict = eligibility({
    lead: { consent: { granted: true }, status: 'contacted', email: 'a@b.co' },
    campaign: { status: 'running', channel: 'email' },
    settings: { ...DEFAULT_SETTINGS, quietHours: { start: 0, end: 24 }, minHoursBetweenTouches: 20 },
    lastTouchAt: new Date(now.getTime() - 3600_000).toISOString(),
    now,
  });
  assert.equal(verdict.reason, 'pacing');
  assert.ok(verdict.retryAt.getTime() > now.getTime());
});

test('quiet hours are evaluated in the configured timezone', () => {
  const ist = 'Asia/Kolkata';
  // 05:30Z = 11:00 IST, inside a 09:00-20:00 window.
  assert.equal(quietWindow({ start: 9, end: 20 }, new Date('2026-03-02T05:30:00Z'), ist).outside, false);

  // 02:00Z = 07:30 IST, before the window opens; retry at 09:00 IST = 03:30Z.
  const early = quietWindow({ start: 9, end: 20 }, new Date('2026-03-02T02:00:00Z'), ist);
  assert.equal(early.outside, true);
  assert.equal(early.retryAt.toISOString(), '2026-03-02T03:30:00.000Z');

  // 15:00Z = 20:30 IST, just after closing; next opening is tomorrow 09:00 IST.
  const late = quietWindow({ start: 9, end: 20 }, new Date('2026-03-02T15:00:00Z'), ist);
  assert.equal(late.outside, true);
  assert.equal(late.retryAt.toISOString(), '2026-03-03T03:30:00.000Z');
});

test('a full 0-24 window never blocks a send', () => {
  assert.equal(quietWindow({ start: 0, end: 24 }, new Date('2026-03-02T02:00:00Z'), 'Asia/Kolkata').outside, false);
});

test('eligibility enforces the daily cap', () => {
  const verdict = eligibility({
    lead: { consent: { granted: true }, status: 'new', email: 'a@b.co' },
    campaign: { status: 'running', channel: 'email' },
    settings: { ...DEFAULT_SETTINGS, quietHours: { start: 0, end: 24 }, dailyCap: { email: 5, sms: 5 } },
    sentToday: 5,
  });
  assert.equal(verdict.reason, 'daily_cap');
});

test('opt-out keywords are detected in free text', () => {
  assert.equal(detectOptOut('STOP'), true);
  assert.equal(detectOptOut('please unsubscribe me'), true);
  assert.equal(detectOptOut('Sounds good, book me for Tuesday'), false);
});

/* ----------------------------------------------------------------- engine */

test('tick only messages consented leads and records the send', async () => {
  const { store, cleanup } = tempStore();
  try {
    const good = makeLead(store, { email: 'good@example.com', name: 'Good Lead' });
    makeLead(store, { email: 'noconsent@example.com', consent: { granted: false, source: 'scraped' } });
    const campaign = makeCampaign(store);

    const enrollment = enroll(store, campaign.id, { all: true });
    assert.equal(enrollment.enrolled.length, 1);
    assert.equal(enrollment.enrolled[0], good.id);
    assert.equal(enrollment.skipped[0].reason, 'no_consent');

    const result = await tick(store);
    assert.equal(result.sent.length, 1);
    assert.equal(store.data.outbox.length, 1);
    assert.equal(store.data.outbox[0].status, 'sent');
    assert.equal(store.data.outbox[0].body, 'Hello Good from Example Co.');
    assert.equal(store.data.leads[0].status, 'contacted');
    assert.equal(store.data.enrollments[0].status, 'done');
  } finally {
    cleanup();
  }
});

test('a paused campaign sends nothing and keeps enrollments active', async () => {
  const { store, cleanup } = tempStore();
  try {
    const campaign = makeCampaign(store, { status: 'draft' });
    makeLead(store);
    enroll(store, campaign.id, { all: true });

    const result = await tick(store);
    assert.equal(result.sent.length, 0);
    assert.equal(result.deferred.length, 1);
    assert.equal(store.data.outbox.length, 0);
    assert.equal(store.data.enrollments[0].status, 'active');
  } finally {
    cleanup();
  }
});

test('the daily cap stops the second send on the same day', async () => {
  const { store, cleanup } = tempStore();
  try {
    store.data.settings.dailyCap = { email: 1, sms: 1 };
    store.save();
    makeLead(store, { email: 'one@example.com' });
    makeLead(store, { email: 'two@example.com' });
    const campaign = makeCampaign(store);
    enroll(store, campaign.id, { all: true });

    const result = await tick(store);
    assert.equal(result.sent.length, 1);
    assert.equal(result.deferred.filter((item) => item.reason === 'daily_cap').length, 1);
  } finally {
    cleanup();
  }
});

test('a two step campaign schedules the follow-up and never double sends', async () => {
  const { store, cleanup } = tempStore();
  try {
    const campaign = makeCampaign(store, {
      steps: [
        { delayHours: 0, subject: 'One {{first_name}}', template: 'First {{first_name}}' },
        { delayHours: 72, subject: 'Two {{first_name}}', template: 'Second {{first_name}}' },
      ],
    });
    makeLead(store);
    enroll(store, campaign.id, { all: true });

    const first = await tick(store);
    assert.equal(first.sent.length, 1);
    const nextDue = new Date(store.data.enrollments[0].nextDueAt).getTime();
    assert.ok(nextDue > Date.now() + 71 * 3600_000);

    const second = await tick(store);
    assert.equal(second.sent.length, 0);
    assert.equal(store.data.outbox.length, 1);
  } finally {
    cleanup();
  }
});

test('a suppression entry blocks every campaign', async () => {
  const { store, cleanup } = tempStore();
  try {
    const lead = makeLead(store, { email: 'blocked@example.com' });
    store.data.suppression.push({
      id: 'sup-1',
      value: 'blocked@example.com',
      reason: 'do not contact',
      active: true,
      createdAt: new Date().toISOString(),
    });
    store.save();
    const campaign = makeCampaign(store);
    enroll(store, campaign.id, { all: true });

    const result = await tick(store);
    assert.equal(result.sent.length, 0);
    assert.equal(result.skipped[0].reason, 'suppressed');
    assert.equal(store.data.outbox.length, 0);
    assert.equal(store.data.enrollments[0].status, 'stopped');
    assert.equal(store.data.leads.find((item) => item.id === lead.id).touches, 0);
  } finally {
    cleanup();
  }
});

test('an opt-out reply stops sequences and suppresses the address', async () => {
  const { store, cleanup } = tempStore();
  try {
    const lead = makeLead(store, { email: 'stop@example.com' });
    const campaign = makeCampaign(store, {
      steps: [
        { delayHours: 0, subject: 'One', template: 'First' },
        { delayHours: 1, subject: 'Two', template: 'Second' },
      ],
    });
    enroll(store, campaign.id, { all: true });

    applyInbound(store, { leadId: lead.id, text: 'please STOP emailing me' });
    const updated = store.data.leads.find((item) => item.id === lead.id);
    assert.equal(updated.status, 'optedOut');
    assert.equal(updated.consent.granted, false);
    assert.equal(store.data.enrollments[0].status, 'stopped');
    assert.ok(store.data.suppression.some((entry) => entry.value === 'stop@example.com'));

    const result = await tick(store);
    assert.equal(result.sent.length, 0);
    assert.equal(store.data.outbox.length, 0);
  } finally {
    cleanup();
  }
});

test('a normal reply does not opt the lead out', async () => {
  const { store, cleanup } = tempStore();
  try {
    const lead = makeLead(store);
    applyInbound(store, { leadId: lead.id, text: 'Interested — can we talk Thursday?' });
    const updated = store.data.leads.find((item) => item.id === lead.id);
    assert.equal(updated.status, 'replied');
    assert.equal(updated.consent.granted, true);
    assert.equal(store.data.suppression.length, 0);
  } finally {
    cleanup();
  }
});

test('summary reports consent coverage and send counts', async () => {
  const { store, cleanup } = tempStore();
  try {
    makeLead(store, { email: 'a@example.com' });
    makeLead(store, { email: 'b@example.com', consent: { granted: false } });
    const campaign = makeCampaign(store);
    enroll(store, campaign.id, { all: true });
    await tick(store);

    const report = summary(store);
    assert.equal(report.leads.total, 2);
    assert.equal(report.leads.consented, 1);
    assert.equal(report.leads.withoutConsent, 1);
    assert.equal(report.outbox.sent, 1);
    assert.equal(report.outbox.emailToday, 1);
    assert.equal(report.coverage.length, 1);
  } finally {
    cleanup();
  }
});
