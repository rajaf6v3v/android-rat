import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DEFAULT_SETTINGS } from './reach.js';

const now = () => new Date().toISOString();

export const SEED = () => {
  const t = (daysAgo) =>
    new Date(Date.now() - daysAgo * 86_400_000).toISOString();

  return {
    version: 1,
    // Quiet hours are evaluated in this zone. Override with REACH_TZ.
    settings: { ...DEFAULT_SETTINGS, timezone: process.env.REACH_TZ ?? 'Asia/Kolkata' },
    leads: [
      {
        id: randomUUID(),
        name: 'Aarav Mehta',
        email: 'aarav@northloop.in',
        phone: '+919800000001',
        company: 'Northloop',
        role: 'Head of Growth',
        tags: ['warm', 'saas'],
        consent: { granted: true, source: 'website form', at: t(21) },
        status: 'new',
        lastTouchAt: null,
        touches: 0,
        createdAt: t(21),
      },
      {
        id: randomUUID(),
        name: 'Priya Nair',
        email: 'priya@stonefield.co',
        phone: '+919800000002',
        company: 'Stonefield',
        role: 'Founder',
        tags: ['warm'],
        consent: { granted: true, source: 'webinar', at: t(14) },
        status: 'new',
        lastTouchAt: null,
        touches: 0,
        createdAt: t(14),
      },
      {
        id: randomUUID(),
        name: 'Rahul Verma',
        email: 'rahul@bricklane.io',
        phone: '+919800000003',
        company: 'Bricklane',
        role: 'Ops Lead',
        tags: ['cold'],
        consent: { granted: false, source: 'scraped list', at: null },
        status: 'new',
        lastTouchAt: null,
        touches: 0,
        createdAt: t(9),
      },
      {
        id: randomUUID(),
        name: 'Sana Khan',
        email: 'sana@fernway.app',
        phone: '+919800000004',
        company: 'Fernway',
        role: 'Product',
        tags: ['warm', 'product'],
        consent: { granted: true, source: 'webinar', at: t(6) },
        status: 'replied',
        lastTouchAt: t(3),
        touches: 1,
        createdAt: t(6),
      },
      {
        id: randomUUID(),
        name: 'Dev Sharma',
        email: 'dev@quarrylabs.dev',
        phone: '+919800000005',
        company: 'Quarry Labs',
        role: 'CTO',
        tags: ['cold'],
        consent: { granted: false, source: 'conference badge', at: null },
        status: 'new',
        lastTouchAt: null,
        touches: 0,
        createdAt: t(4),
      },
    ],
    campaigns: [
      {
        id: randomUUID(),
        name: 'Q1 product intro',
        channel: 'email',
        status: 'draft',
        steps: [
          {
            delayHours: 0,
            subject: 'Quick intro, {{first_name}}',
            template:
              'Hi {{first_name}},\n\nI work on workflow tooling at Northwind. {{company}} teams of your size usually lose a day a week to manual handoffs.\n\nWorth a 15 minute look?\n\n— Team Northwind\n\nReply STOP to opt out.',
          },
          {
            delayHours: 72,
            subject: 'One follow-up for {{company}}',
            template:
              'Hi {{first_name}},\n\nCircling back with a 2-minute demo link. No call needed unless it looks useful.\n\n— Team Northwind\n\nReply STOP to opt out.',
          },
        ],
        createdAt: t(5),
      },
    ],
    enrollments: [],
    outbox: [],
    suppression: [
      {
        id: randomUUID(),
        value: 'legal@northloop.in',
        reason: 'do-not-contact list',
        active: true,
        createdAt: t(30),
      },
    ],
    events: [
      {
        id: randomUUID(),
        at: t(5),
        type: 'system',
        detail: 'Agent Reach initialised with sample data.',
      },
    ],
    counters: {},
  };
};

function mergeDefaults(state) {
  const base = SEED();
  return {
    ...base,
    ...state,
    settings: { ...base.settings, ...(state.settings ?? {}) },
    leads: state.leads ?? base.leads,
    campaigns: state.campaigns ?? base.campaigns,
    enrollments: state.enrollments ?? base.enrollments,
    outbox: state.outbox ?? base.outbox,
    suppression: state.suppression ?? base.suppression,
    events: state.events ?? base.events,
    counters: state.counters ?? base.counters,
  };
}

export class Store {
  constructor(file = process.env.REACH_DATA ?? resolve('data/store.json')) {
    this.file = file;
    this.data = this.#load();
  }

  #load() {
    try {
      const raw = readFileSync(this.file, 'utf8');
      return mergeDefaults(JSON.parse(raw));
    } catch (error) {
      if (error.code !== 'ENOENT') {
        throw new Error(`cannot read ${this.file}: ${error.message}`);
      }
      const seeded = mergeDefaults({});
      this.#write(seeded);
      return seeded;
    }
  }

  #write(data) {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
    renameSync(tmp, this.file);
  }

  save() {
    this.#write(this.data);
  }

  get(key) {
    return this.data[key];
  }

  set(key, value) {
    this.data[key] = value;
    this.save();
    return value;
  }

  event(type, detail) {
    this.data.events.unshift({ id: randomUUID(), at: now(), type, detail });
    if (this.data.events.length > 500) this.data.events.length = 500;
    this.save();
  }

  reset() {
    this.data = mergeDefaults({});
    this.save();
    return this.data;
  }
}
