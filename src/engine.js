import { randomUUID } from 'node:crypto';
import { deliver } from './transport.js';
import {
  dayKey,
  detectOptOut,
  eligibility,
  hasAddress,
  pct,
  renderTemplate,
} from './reach.js';

const nowIso = () => new Date().toISOString();

function findLead(state, id) {
  return state.leads.find((lead) => lead.id === id) ?? null;
}

function findCampaign(state, id) {
  return state.campaigns.find((campaign) => campaign.id === id) ?? null;
}

function activeSuppression(state) {
  return state.suppression.filter((entry) => entry.active !== false);
}

export function sentToday(state, channel, now = new Date()) {
  const bucket = state.counters?.[dayKey(now)] ?? {};
  return Number(bucket[channel] ?? 0);
}

function bumpCounter(state, channel, now = new Date()) {
  const key = dayKey(now);
  state.counters ??= {};
  state.counters[key] ??= {};
  state.counters[key][channel] = Number(state.counters[key][channel] ?? 0) + 1;
}

function alreadySent(state, campaignId, leadId, stepIndex) {
  return state.outbox.some(
    (item) =>
      item.campaignId === campaignId &&
      item.leadId === leadId &&
      item.stepIndex === stepIndex &&
      item.status === 'sent',
  );
}

/* -------------------------------------------------------------------------- */
/* enrollment                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Put leads into a campaign sequence.
 *
 * A lead that cannot be reached on the campaign channel, or that has no
 * consent on record, is refused here instead of being queued and dropped later.
 */
export function enroll(store, campaignId, { leadIds = null, all = false } = {}) {
  const state = store.data;
  const campaign = findCampaign(state, campaignId);
  if (!campaign) throw Object.assign(new Error('campaign not found'), { status: 404 });
  if (!Array.isArray(campaign.steps) || !campaign.steps.length) {
    throw Object.assign(new Error('campaign has no steps'), { status: 400 });
  }

  const targets = all
    ? state.leads
    : (leadIds ?? []).map((id) => findLead(state, id)).filter(Boolean);

  const enrolled = [];
  const skipped = [];
  const firstDelay = Number(campaign.steps[0]?.delayHours ?? 0);

  for (const lead of targets) {
    const existing = state.enrollments.find(
      (item) =>
        item.campaignId === campaignId &&
        item.leadId === lead.id &&
        item.status === 'active',
    );
    if (existing) {
      skipped.push({ leadId: lead.id, reason: 'already_enrolled' });
      continue;
    }
    if (lead.consent?.granted !== true) {
      skipped.push({ leadId: lead.id, reason: 'no_consent' });
      continue;
    }
    if (lead.status === 'optedOut') {
      skipped.push({ leadId: lead.id, reason: 'opted_out' });
      continue;
    }
    if (!hasAddress(lead, campaign.channel ?? 'email')) {
      skipped.push({ leadId: lead.id, reason: `missing_${campaign.channel ?? 'email'}` });
      continue;
    }

    state.enrollments.unshift({
      id: randomUUID(),
      campaignId,
      leadId: lead.id,
      stepIndex: 0,
      nextDueAt: new Date(Date.now() + firstDelay * 3600_000).toISOString(),
      status: 'active',
      createdAt: nowIso(),
    });
    enrolled.push(lead.id);
  }

  store.event(
    'enroll',
    `${campaign.name}: ${enrolled.length} enrolled, ${skipped.length} skipped`,
  );
  store.save();
  return { enrolled, skipped };
}

export function stopEnrollment(store, enrollment, reason) {
  enrollment.status = 'stopped';
  enrollment.stopReason = reason;
  enrollment.updatedAt = nowIso();
}

/* -------------------------------------------------------------------------- */
/* the agent tick                                                             */
/* -------------------------------------------------------------------------- */

/**
 * One pass of the reach agent: look at every due enrollment, decide, and send.
 *
 * Safe to call as often as you like — pacing, daily caps and dedupe make a tick
 * idempotent, and nothing leaves the process unless a transport is configured.
 */
export async function tick(store, now = new Date()) {
  const state = store.data;
  const settings = state.settings;
  const result = { sent: [], skipped: [], deferred: [], completed: [], errors: [] };

  const due = state.enrollments
    .filter(
      (item) =>
        item.status === 'active' &&
        (!item.nextDueAt || new Date(item.nextDueAt).getTime() <= now.getTime()),
    )
    .sort((a, b) => new Date(a.nextDueAt ?? 0) - new Date(b.nextDueAt ?? 0));

  for (const enrollment of due) {
    const campaign = findCampaign(state, enrollment.campaignId);
    const lead = findLead(state, enrollment.leadId);
    const step = campaign?.steps?.[enrollment.stepIndex];

    if (!campaign) {
      stopEnrollment(store, enrollment, 'campaign_missing');
      result.skipped.push({ leadId: enrollment.leadId, reason: 'campaign_missing' });
      continue;
    }
    if (!lead) {
      stopEnrollment(store, enrollment, 'lead_missing');
      result.skipped.push({ leadId: enrollment.leadId, reason: 'lead_missing' });
      continue;
    }
    if (!step) {
      enrollment.status = 'done';
      enrollment.updatedAt = nowIso();
      result.completed.push({ leadId: lead.id, campaignId: campaign.id });
      continue;
    }
    if (alreadySent(state, campaign.id, lead.id, enrollment.stepIndex)) {
      advance(store, enrollment, campaign, now);
      result.skipped.push({ leadId: lead.id, reason: 'duplicate' });
      continue;
    }

    const verdict = eligibility({
      lead,
      campaign,
      settings,
      suppression: activeSuppression(state),
      sentToday: sentToday(state, campaign.channel ?? 'email', now),
      lastTouchAt: lead.lastTouchAt,
      now,
      stepIndex: enrollment.stepIndex,
    });

    if (!verdict.ok) {
      if (verdict.terminal) {
        stopEnrollment(store, enrollment, verdict.reason);
        result.skipped.push({ leadId: lead.id, reason: verdict.reason });
      } else {
        if (verdict.retryAt) enrollment.nextDueAt = new Date(verdict.retryAt).toISOString();
        result.deferred.push({ leadId: lead.id, reason: verdict.reason });
      }
      continue;
    }

    const channel = campaign.channel ?? 'email';
    const to = channel === 'email' ? lead.email : lead.phone;
    const body = renderTemplate(step.template, lead);
    const subject = step.subject ? renderTemplate(step.subject, lead) : null;
    const missing = [...new Set([...body.missing, ...(subject?.missing ?? [])])];

    const message = {
      id: randomUUID(),
      campaignId: campaign.id,
      campaignName: campaign.name,
      leadId: lead.id,
      leadName: lead.name,
      stepIndex: enrollment.stepIndex,
      channel,
      to,
      subject: subject?.text ?? null,
      body: body.text,
      missingFields: missing,
      status: 'queued',
      reason: null,
      createdAt: nowIso(),
      sentAt: null,
      transportId: null,
    };

    const receipt = await deliver(message, settings);
    if (receipt.ok) {
      message.status = 'sent';
      message.sentAt = nowIso();
      message.transportId = receipt.transportId;
      bumpCounter(state, channel, now);
      lead.lastTouchAt = message.sentAt;
      lead.touches = Number(lead.touches ?? 0) + 1;
      if (lead.status === 'new') lead.status = 'contacted';
      result.sent.push({ leadId: lead.id, channel, to });
      advance(store, enrollment, campaign, now);
    } else {
      message.status = 'failed';
      message.reason = receipt.error;
      result.errors.push({ leadId: lead.id, error: receipt.error });
      enrollment.nextDueAt = new Date(now.getTime() + 15 * 60_000).toISOString();
    }

    state.outbox.unshift(message);
    if (state.outbox.length > 2000) state.outbox.length = 2000;
  }

  if (result.sent.length || result.completed.length || result.skipped.length) {
    store.event(
      'tick',
      `sent ${result.sent.length}, skipped ${result.skipped.length}, deferred ${result.deferred.length}, completed ${result.completed.length}`,
    );
  }
  store.save();
  return result;
}

function advance(store, enrollment, campaign, now) {
  enrollment.stepIndex += 1;
  enrollment.updatedAt = nowIso();
  const next = campaign.steps[enrollment.stepIndex];
  if (!next) {
    enrollment.status = 'done';
    enrollment.nextDueAt = null;
    return;
  }
  enrollment.nextDueAt = new Date(
    now.getTime() + Math.max(0, Number(next.delayHours ?? 0)) * 3600_000,
  ).toISOString();
}

/* -------------------------------------------------------------------------- */
/* inbound replies                                                            */
/* -------------------------------------------------------------------------- */

/**
 * Record a reply. Opt-out wording stops every future touch for that lead and
 * adds the address to the suppression list, so no campaign can reach it again.
 */
export function applyInbound(store, { leadId, text, channel = 'email' }) {
  const state = store.data;
  const lead = findLead(state, leadId);
  if (!lead) throw Object.assign(new Error('lead not found'), { status: 404 });

  const optedOut = detectOptOut(text, state.settings.optOutKeywords);
  lead.lastReplyAt = nowIso();
  lead.lastReply = String(text ?? '').slice(0, 2000);

  if (optedOut) {
    lead.status = 'optedOut';
    lead.consent = { ...lead.consent, granted: false, revokedAt: nowIso(), source: lead.consent?.source ?? 'reply opt-out' };
    for (const enrollment of state.enrollments) {
      if (enrollment.leadId === lead.id && enrollment.status === 'active') {
        stopEnrollment(store, enrollment, 'opted_out');
      }
    }
    const values = [lead.email, lead.phone].filter(Boolean);
    for (const value of values) {
      if (!state.suppression.some((entry) => entry.value === value && entry.active !== false)) {
        state.suppression.push({
          id: randomUUID(),
          value,
          reason: `opted out via ${channel} reply`,
          active: true,
          createdAt: nowIso(),
        });
      }
    }
    store.event('opt_out', `${lead.name} opted out via ${channel} reply: "${String(text).slice(0, 60)}"`);
  } else {
    if (lead.status !== 'optedOut') lead.status = 'replied';
    store.event('reply', `${lead.name} replied: "${String(text).slice(0, 60)}"`);
  }

  store.save();
  return { optedOut, lead };
}

/* -------------------------------------------------------------------------- */
/* reporting                                                                  */
/* -------------------------------------------------------------------------- */

export function summary(store, now = new Date()) {
  const state = store.data;
  const leads = state.leads;
  const sent = state.outbox.filter((item) => item.status === 'sent');
  const replies = leads.filter((lead) => ['replied', 'optedOut'].includes(lead.status));
  const optedOut = leads.filter((lead) => lead.status === 'optedOut');
  const consented = leads.filter((lead) => lead.consent?.granted === true);
  const activeEnrollments = state.enrollments.filter((item) => item.status === 'active');
  const dueNow = activeEnrollments.filter(
    (item) => item.nextDueAt && new Date(item.nextDueAt).getTime() <= now.getTime(),
  );

  const byDay = {};
  for (const item of sent) {
    const key = item.sentAt?.slice(0, 10);
    if (!key) continue;
    byDay[key] ??= { email: 0, sms: 0 };
    byDay[key][item.channel] = (byDay[key][item.channel] ?? 0) + 1;
  }
  const timeline = Object.entries(byDay)
    .sort(([a], [b]) => a.localeCompare(b))
    .slice(-14)
    .map(([day, counts]) => ({ day, ...counts }));

  return {
    leads: {
      total: leads.length,
      consented: consented.length,
      withoutConsent: leads.length - consented.length,
      replied: leads.filter((lead) => lead.status === 'replied').length,
      optedOut: optedOut.length,
      contacted: leads.filter((lead) => lead.touches > 0).length,
    },
    campaigns: {
      total: state.campaigns.length,
      running: state.campaigns.filter((campaign) => campaign.status === 'running').length,
      draft: state.campaigns.filter((campaign) => campaign.status === 'draft').length,
    },
    outbox: {
      sent: sent.length,
      failed: state.outbox.filter((item) => item.status === 'failed').length,
      sentToday: sentToday(state, 'email', now) + sentToday(state, 'sms', now),
      emailToday: sentToday(state, 'email', now),
      smsToday: sentToday(state, 'sms', now),
    },
    sequences: {
      active: activeEnrollments.length,
      dueNow: dueNow.length,
      done: state.enrollments.filter((item) => item.status === 'done').length,
      stopped: state.enrollments.filter((item) => item.status === 'stopped').length,
    },
    rates: {
      reply: pct(replies.length, sent.length),
      optOut: pct(optedOut.length, leads.length),
    },
    caps: {
      email: state.settings.dailyCap?.email ?? 0,
      sms: state.settings.dailyCap?.sms ?? 0,
    },
    coverage: timeline,
  };
}
