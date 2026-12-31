import { randomUUID } from 'node:crypto';
import {
  CHANNELS,
  hasAddress,
  leadsFromCsv,
  normalizeEmail,
  normalizeKey,
  normalizePhone,
  renderTemplate,
  templateFields,
} from './reach.js';
import {
  applyInbound,
  enroll,
  summary,
  tick,
} from './engine.js';
import { channelsSummary } from './transport.js';

const nowIso = () => new Date().toISOString();

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const bad = (message) => new HttpError(400, message);
const missing = (message) => new HttpError(404, message);

function requireString(value, field, { max = 5000, allowEmpty = false } = {}) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text && !allowEmpty) throw bad(`${field} is required`);
  if (text.length > max) throw bad(`${field} is too long (max ${max})`);
  return text;
}

function number(value, field, { min = 0, max = 100000 } = {}) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw bad(`${field} must be a number`);
  if (parsed < min || parsed > max) throw bad(`${field} must be between ${min} and ${max}`);
  return parsed;
}

function sanitiseLeadInput(body) {
  const name = requireString(body.name, 'name', { max: 160 });
  const email = body.email ? normalizeEmail(body.email) : '';
  const phone = body.phone ? normalizePhone(body.phone) : '';
  if (!email && !phone) throw bad('an email or a phone number is required');
  if (body.email && !email) throw bad('email is not valid');

  const consentGranted = body.consent?.granted === true || body.consent === true;
  return {
    name,
    email,
    phone,
    company: String(body.company ?? '').slice(0, 160).trim(),
    role: String(body.role ?? '').slice(0, 160).trim(),
    tags: Array.isArray(body.tags)
      ? body.tags.map((tag) => String(tag).trim()).filter(Boolean).slice(0, 20)
      : String(body.tags ?? '')
          .split(',')
          .map((tag) => tag.trim())
          .filter(Boolean)
          .slice(0, 20),
    consent: {
      granted: consentGranted,
      source: String(body.consent?.source ?? body.source ?? 'manual').slice(0, 200),
      at: consentGranted ? nowIso() : null,
    },
  };
}

function sanitiseCampaign(body) {
  const name = requireString(body.name, 'name', { max: 160 });
  const channel = CHANNELS.includes(body.channel) ? body.channel : 'email';
  if (body.channel && !CHANNELS.includes(body.channel)) {
    throw bad(`channel must be one of ${CHANNELS.join(', ')}`);
  }
  if (!Array.isArray(body.steps) || body.steps.length === 0) {
    throw bad('at least one step is required');
  }
  if (body.steps.length > 10) throw bad('a campaign can have at most 10 steps');

  const steps = body.steps.map((step, index) => {
    const template = requireString(step.template, `steps[${index}].template`, { max: 4000 });
    return {
      delayHours: number(step.delayHours ?? (index === 0 ? 0 : 48), `steps[${index}].delayHours`, {
        min: 0,
        max: 24 * 60,
      }),
      subject:
        channel === 'email'
          ? String(step.subject ?? `Message for {{first_name}}`).slice(0, 200).trim()
          : null,
      template,
    };
  });

  return { name, channel, steps };
}

export function createApi(store) {
  const routes = [];
  const on = (method, pattern, handler) => routes.push({ method, pattern, handler });

  /* ------------------------------ meta ------------------------------- */

  on('GET', /^\/api\/summary$/, () => summary(store));

  on('GET', /^\/api\/state$/, () => ({
    settings: store.get('settings'),
    channels: channelsSummary(store.get('settings')),
    counts: {
      leads: store.get('leads').length,
      campaigns: store.get('campaigns').length,
      outbox: store.get('outbox').length,
      enrollments: store.get('enrollments').length,
    },
  }));

  on('GET', /^\/api\/events$/, (_req, _res, _match, url) => {
    const limit = Math.min(Number(url.searchParams.get('limit') ?? 50), 200);
    return { events: store.get('events').slice(0, limit) };
  });

  /* ------------------------------ leads ------------------------------ */

  on('GET', /^\/api\/leads$/, (_req, _res, _match, url) => {
    const query = (url.searchParams.get('query') ?? '').toLowerCase().trim();
    const status = url.searchParams.get('status');
    let leads = [...store.get('leads')];
    if (status) leads = leads.filter((lead) => lead.status === status);
    if (query) {
      leads = leads.filter((lead) =>
        [lead.name, lead.email, lead.phone, lead.company, ...(lead.tags ?? [])]
          .join(' ')
          .toLowerCase()
          .includes(query),
      );
    }
    leads.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    return { leads, total: leads.length };
  });

  on('POST', /^\/api\/leads$/, (_req, _res, _match, _url, body) => {
    const draft = sanitiseLeadInput(body);
    const duplicate = store
      .get('leads')
      .find(
        (lead) =>
          (draft.email && lead.email === draft.email) ||
          (draft.phone && lead.phone === draft.phone),
      );
    if (duplicate) throw new HttpError(409, `lead already exists: ${duplicate.name}`);

    const lead = {
      id: randomUUID(),
      ...draft,
      status: 'new',
      lastTouchAt: null,
      touches: 0,
      createdAt: nowIso(),
    };
    store.get('leads').unshift(lead);
    store.event('lead_added', `${lead.name} added (consent: ${lead.consent.granted ? 'yes' : 'no'})`);
    store.save();
    return { lead };
  });

  on('PATCH', /^\/api\/leads\/([^/]+)$/, (_req, _res, match, _url, body) => {
    const lead = store.get('leads').find((item) => item.id === match[1]);
    if (!lead) throw missing('lead not found');

    if (body.name !== undefined) lead.name = requireString(body.name, 'name', { max: 160 });
    if (body.company !== undefined) lead.company = String(body.company).slice(0, 160);
    if (body.role !== undefined) lead.role = String(body.role).slice(0, 160);
    if (body.email !== undefined) {
      const email = normalizeEmail(body.email);
      if (body.email && !email) throw bad('email is not valid');
      lead.email = email;
    }
    if (body.phone !== undefined) lead.phone = normalizePhone(body.phone);
    if (body.tags !== undefined) {
      lead.tags = (Array.isArray(body.tags) ? body.tags : String(body.tags).split(','))
        .map((tag) => String(tag).trim())
        .filter(Boolean)
        .slice(0, 20);
    }
    if (body.consent !== undefined) {
      const granted = body.consent?.granted === true || body.consent === true;
      lead.consent = {
        granted,
        source: String(body.consent?.source ?? lead.consent?.source ?? 'manual').slice(0, 200),
        at: granted ? nowIso() : null,
      };
      if (!granted && lead.status === 'new') lead.status = 'optedOut';
      if (granted && lead.status === 'optedOut') lead.status = 'new';
    }
    store.event('lead_updated', `${lead.name} updated`);
    store.save();
    return { lead };
  });

  on('POST', /^\/api\/leads\/([^/]+)\/optout$/, (_req, _res, match, _url, body) => {
    const lead = store.get('leads').find((item) => item.id === match[1]);
    if (!lead) throw missing('lead not found');
    const result = applyInbound(store, {
      leadId: lead.id,
      text: body?.text ?? 'stop',
      channel: body?.channel ?? 'manual',
    });
    return result;
  });

  on('POST', /^\/api\/leads\/import$/, (_req, _res, _match, _url, body) => {
    const csv = requireString(body.csv, 'csv', { max: 2_000_000 });
    const { drafts, skipped } = leadsFromCsv(csv);
    const existing = store.get('leads');
    const created = [];
    const duplicates = [];

    for (const draft of drafts) {
      const match = existing.find(
        (lead) =>
          (draft.email && lead.email === draft.email) ||
          (draft.phone && lead.phone === draft.phone),
      );
      if (match) {
        duplicates.push({ value: draft.email || draft.phone, existing: match.name });
        continue;
      }
      const lead = {
        id: randomUUID(),
        ...draft,
        consent: { ...draft.consent, at: draft.consent.granted ? nowIso() : null },
        status: 'new',
        lastTouchAt: null,
        touches: 0,
        createdAt: nowIso(),
      };
      existing.unshift(lead);
      created.push(lead);
    }

    store.event('lead_import', `imported ${created.length} leads, ${duplicates.length} duplicates, ${skipped.length} unusable rows`);
    store.save();
    return { imported: created.length, leads: created, duplicates, skipped };
  });

  /* ---------------------------- campaigns ---------------------------- */

  on('GET', /^\/api\/campaigns$/, () => {
    const campaigns = store.get('campaigns').map((campaign) => {
      const enrollments = store.get('enrollments').filter((item) => item.campaignId === campaign.id);
      const sent = store.get('outbox').filter(
        (item) => item.campaignId === campaign.id && item.status === 'sent',
      );
      return {
        ...campaign,
        fields: [...new Set(campaign.steps.flatMap((step) => templateFields(step.template)))],
        stats: {
          enrolled: enrollments.length,
          active: enrollments.filter((item) => item.status === 'active').length,
          done: enrollments.filter((item) => item.status === 'done').length,
          stopped: enrollments.filter((item) => item.status === 'stopped').length,
          sent: sent.length,
        },
      };
    });
    return { campaigns };
  });

  on('POST', /^\/api\/campaigns$/, (_req, _res, _match, _url, body) => {
    const draft = sanitiseCampaign(body);
    const campaign = {
      id: randomUUID(),
      ...draft,
      status: 'draft',
      createdAt: nowIso(),
    };
    store.get('campaigns').unshift(campaign);
    store.event('campaign_created', `${campaign.name} created with ${campaign.steps.length} step(s)`);
    store.save();
    return { campaign };
  });

  on('PATCH', /^\/api\/campaigns\/([^/]+)$/, (_req, _res, match, _url, body) => {
    const campaign = store.get('campaigns').find((item) => item.id === match[1]);
    if (!campaign) throw missing('campaign not found');

    if (body.status !== undefined) {
      if (!['draft', 'running', 'paused', 'archived'].includes(body.status)) {
        throw bad('status must be draft, running, paused or archived');
      }
      campaign.status = body.status;
      store.event('campaign_status', `${campaign.name} → ${campaign.status}`);
    }
    if (body.name !== undefined) campaign.name = requireString(body.name, 'name', { max: 160 });
    if (body.steps !== undefined) {
      const draft = sanitiseCampaign({ name: campaign.name, channel: campaign.channel, steps: body.steps });
      campaign.steps = draft.steps;
      store.event('campaign_updated', `${campaign.name} steps replaced`);
    }
    store.save();
    return { campaign };
  });

  on('POST', /^\/api\/campaigns\/([^/]+)\/enroll$/, (_req, _res, match, _url, body) => {
    return enroll(store, match[1], {
      leadIds: Array.isArray(body?.leadIds) ? body.leadIds.map(String) : null,
      all: body?.all === true,
    });
  });

  on('POST', /^\/api\/campaigns\/([^/]+)\/preview$/, (_req, _res, match, _url, body) => {
    const campaign = store.get('campaigns').find((item) => item.id === match[1]);
    if (!campaign) throw missing('campaign not found');
    const lead =
      store.get('leads').find((item) => item.id === body?.leadId) ?? store.get('leads')[0];
    if (!lead) throw bad('no lead available to preview with');
    const steps = campaign.steps.map((step, index) => ({
      index,
      delayHours: step.delayHours,
      subject: step.subject ? renderTemplate(step.subject, lead).text : null,
      body: renderTemplate(step.template, lead).text,
      missing: [
        ...new Set([
          ...renderTemplate(step.template, lead).missing,
          ...(step.subject ? renderTemplate(step.subject, lead).missing : []),
        ]),
      ],
    }));
    return { lead: { id: lead.id, name: lead.name, email: lead.email }, steps };
  });

  /* ------------------------------ agent ------------------------------ */

  on('POST', /^\/api\/tick$/, async () => tick(store));

  on('POST', /^\/api\/inbound$/, (_req, _res, _match, _url, body) => {
    if (!body?.leadId) throw bad('leadId is required');
    const text = requireString(body.text, 'text', { max: 2000 });
    return applyInbound(store, { leadId: body.leadId, text, channel: body.channel ?? 'email' });
  });

  on('GET', /^\/api\/outbox$/, (_req, _res, _match, url) => {
    const limit = Math.min(Number(url.searchParams.get('limit') ?? 50), 500);
    const status = url.searchParams.get('status');
    let items = store.get('outbox');
    if (status) items = items.filter((item) => item.status === status);
    return { messages: items.slice(0, limit), total: store.get('outbox').length };
  });

  on('GET', /^\/api\/enrollments$/, () => {
    const leads = new Map(store.get('leads').map((lead) => [lead.id, lead]));
    const campaigns = new Map(store.get('campaigns').map((item) => [item.id, item]));
    const enrollments = store.get('enrollments').map((item) => ({
      ...item,
      leadName: leads.get(item.leadId)?.name ?? 'unknown',
      campaignName: campaigns.get(item.campaignId)?.name ?? 'unknown',
      stepCount: campaigns.get(item.campaignId)?.steps?.length ?? 0,
    }));
    return { enrollments };
  });

  /* --------------------------- suppression --------------------------- */

  on('GET', /^\/api\/suppression$/, () => ({ suppression: store.get('suppression') }));

  on('POST', /^\/api\/suppression$/, (_req, _res, _match, _url, body) => {
    const value = normalizeKey(body?.value);
    if (!value) throw bad('value must be an email or a phone number');
    const existing = store.get('suppression').find((entry) => entry.value === value);
    if (existing) {
      existing.active = true;
      store.save();
      return { entry: existing, existed: true };
    }
    const entry = {
      id: randomUUID(),
      value,
      reason: String(body?.reason ?? 'manual').slice(0, 200),
      active: true,
      createdAt: nowIso(),
    };
    store.get('suppression').unshift(entry);
    store.event('suppression_added', `${value} suppressed (${entry.reason})`);
    store.save();
    return { entry, existed: false };
  });

  on('DELETE', /^\/api\/suppression\/([^/]+)$/, (_req, _res, match) => {
    const entries = store.get('suppression');
    const index = entries.findIndex((entry) => entry.id === match[1]);
    if (index === -1) throw missing('suppression entry not found');
    const [removed] = entries.splice(index, 1);
    store.event('suppression_removed', `${removed.value} removed from suppression`);
    store.save();
    return { removed };
  });

  /* ----------------------------- settings ---------------------------- */

  on('GET', /^\/api\/settings$/, () => ({
    settings: store.get('settings'),
    channels: channelsSummary(store.get('settings')),
  }));

  on('PATCH', /^\/api\/settings$/, (_req, _res, _match, _url, body) => {
    const settings = store.get('settings');
    if (body.dailyCap !== undefined) {
      settings.dailyCap = {
        email: number(body.dailyCap.email ?? settings.dailyCap.email, 'dailyCap.email', { min: 0, max: 100000 }),
        sms: number(body.dailyCap.sms ?? settings.dailyCap.sms, 'dailyCap.sms', { min: 0, max: 100000 }),
      };
    }
    if (body.minHoursBetweenTouches !== undefined) {
      settings.minHoursBetweenTouches = number(body.minHoursBetweenTouches, 'minHoursBetweenTouches', {
        min: 0,
        max: 720,
      });
    }
    if (body.quietHours !== undefined) {
      settings.quietHours = {
        start: number(body.quietHours.start, 'quietHours.start', { min: 0, max: 23 }),
        end: number(body.quietHours.end, 'quietHours.end', { min: 1, max: 24 }),
      };
    }
    if (body.timezone !== undefined) {
      const zone = String(body.timezone ?? '').trim();
      if (!zone) {
        settings.timezone = null;
      } else {
        try {
          new Intl.DateTimeFormat('en-US', { timeZone: zone });
          settings.timezone = zone;
        } catch {
          throw bad(`unknown timezone: ${zone}`);
        }
      }
    }
    if (body.transport !== undefined) {
      if (!['console', 'webhook'].includes(body.transport)) {
        throw bad('transport must be console or webhook');
      }
      settings.transport = body.transport;
    }
    if (body.webhookUrl !== undefined) {
      const url = String(body.webhookUrl ?? '').trim();
      if (url && !/^https?:\/\//.test(url)) throw bad('webhookUrl must start with http:// or https://');
      settings.webhookUrl = url || null;
    }
    if (body.optOutKeywords !== undefined) {
      if (!Array.isArray(body.optOutKeywords)) throw bad('optOutKeywords must be an array');
      settings.optOutKeywords = body.optOutKeywords
        .map((word) => String(word).trim().toLowerCase())
        .filter(Boolean)
        .slice(0, 40);
      if (!settings.optOutKeywords.length) throw bad('keep at least one opt-out keyword');
    }
    store.event('settings_updated', 'reach settings updated');
    store.save();
    return { settings, channels: channelsSummary(settings) };
  });

  /* ------------------------------ reset ------------------------------ */

  on('POST', /^\/api\/reset$/, () => {
    store.reset();
    return { ok: true };
  });

  /* ----------------------------- dispatch ---------------------------- */

  return async function handle(req, res, url, body) {
    const path = url.pathname.replace(/\/+$/, '') || '/api';
    for (const route of routes) {
      if (route.method !== req.method) continue;
      const match = path.match(route.pattern);
      if (!match) continue;
      try {
        const payload = await route.handler(req, res, match, url, body ?? {});
        sendJson(res, 200, payload);
      } catch (error) {
        const status = error.status ?? 500;
        sendJson(res, status, { error: error.message ?? 'internal error' });
      }
      return true;
    }
    return false;
  };
}

function sendJson(res, status, payload) {
  const text = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
  });
  res.end(text);
}

export { HttpError };
