const view = document.querySelector('#view');
const toastEl = document.querySelector('#toast');
const modalEl = document.querySelector('#modal');
const pillEl = document.querySelector('#transport-pill');

const state = {
  tab: 'overview',
  query: '',
  summary: null,
  leads: [],
  campaigns: [],
  outbox: [],
  events: [],
  enrollments: [],
  settings: null,
  suppression: [],
  selected: new Set(),
  ui: { addLead: false, importCsv: false, newCampaign: false },
};

/* ------------------------------------------------------------------ utils */

const esc = (value = '') =>
  String(value).replace(/[&<>"']/g, (char) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char],
  );

const fmtWhen = (iso) => {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
};

const fmtRelative = (iso) => {
  if (!iso) return '—';
  const diff = new Date(iso).getTime() - Date.now();
  const abs = Math.abs(diff);
  const minutes = Math.round(abs / 60000);
  const label =
    minutes < 60
      ? `${minutes}m`
      : abs < 86400000
        ? `${Math.round(minutes / 60)}h`
        : `${Math.round(minutes / 1440)}d`;
  return diff <= 0 ? `due ${label} ago` : `in ${label}`;
};

function quietBanner() {
  const settings = state.settings;
  const window = settings?.quietHours;
  if (!window) return '';
  const start = Number(window.start ?? 0);
  const end = Number(window.end ?? 24);
  if (start <= 0 && end >= 24) return '';

  let hour;
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: settings.timezone || undefined,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(new Date());
    hour =
      (Number(parts.find((part) => part.type === 'hour').value) % 24) +
      Number(parts.find((part) => part.type === 'minute').value) / 60;
  } catch {
    return '';
  }

  const inside = start <= end ? hour >= start && hour < end : hour >= start || hour < end;
  if (inside) return '';

  return `<div class="notice">
    <strong>Quiet hours active</strong>
    <span>Sends are deferred until ${start}:00 in ${esc(settings.timezone || 'server local time')}. Everything you queue stays safe in the sequence.</span>
  </div>`;
}

let toastTimer;
function toast(message, isError = false) {
  toastEl.textContent = message;
  toastEl.className = `toast show${isError ? ' error' : ''}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.className = 'toast';
  }, 3600);
}

async function api(path, { method = 'GET', body } = {}) {
  const response = await fetch(path, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await response.json().catch(() => ({ error: `HTTP ${response.status}` }));
  if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status}`);
  return data;
}

async function act(fn, successMessage) {
  try {
    const result = await fn();
    if (successMessage) toast(typeof successMessage === 'function' ? successMessage(result) : successMessage);
    await load();
    render();
    return result;
  } catch (error) {
    toast(error.message, true);
    return null;
  }
}

/* ------------------------------------------------------------------- data */

async function load() {
  const tab = state.tab;
  if (tab === 'overview') {
    const [summary, events, enrollments] = await Promise.all([
      api('/api/summary'),
      api('/api/events?limit=14'),
      api('/api/enrollments'),
    ]);
    state.summary = summary;
    state.events = events.events;
    state.enrollments = enrollments.enrollments;
  }
  if (tab === 'leads') {
    const [leads, campaigns] = await Promise.all([
      api(`/api/leads?query=${encodeURIComponent(state.query)}`),
      api('/api/campaigns'),
    ]);
    state.leads = leads.leads;
    state.campaigns = campaigns.campaigns;
    const ids = new Set(state.leads.map((lead) => lead.id));
    state.selected = new Set([...state.selected].filter((id) => ids.has(id)));
  }
  if (tab === 'campaigns') {
    const campaigns = await api('/api/campaigns');
    state.campaigns = campaigns.campaigns;
  }
  if (tab === 'outbox') {
    const outbox = await api('/api/outbox?limit=60');
    state.outbox = outbox.messages;
  }
  if (tab === 'settings') {
    const [settings, suppression] = await Promise.all([
      api('/api/settings'),
      api('/api/suppression'),
    ]);
    state.settings = settings.settings;
    state.suppression = suppression.suppression;
  }
  if (state.settings) {
    pillEl.textContent = `transport: ${state.settings.transport}`;
  }
}

/* ----------------------------------------------------------------- render */

function render() {
  document.querySelectorAll('.tab').forEach((tab) => {
    tab.classList.toggle('active', tab.dataset.tab === state.tab);
  });
  const views = {
    overview: viewOverview,
    leads: viewLeads,
    campaigns: viewCampaigns,
    outbox: viewOutbox,
    settings: viewSettings,
  };
  view.innerHTML = views[state.tab]();
}

/* --------------------------------------------------------------- overview */

function viewOverview() {
  const s = state.summary;
  if (!s) return `<div class="empty">Loading…</div>`;

  const consentPct = s.leads.total ? Math.round((s.leads.consented / s.leads.total) * 100) : 0;
  const days = s.coverage;
  const max = Math.max(1, ...days.map((day) => (day.email ?? 0) + (day.sms ?? 0)));

  const chart = days.length
    ? `<div class="chart">${days
        .map((day) => {
          const total = (day.email ?? 0) + (day.sms ?? 0);
          const height = Math.max(3, Math.round((total / max) * 100));
          const smsShare = total ? Math.round(((day.sms ?? 0) / total) * 100) : 0;
          return `<div class="bar-wrap" title="${esc(day.day)} — email ${day.email ?? 0}, sms ${day.sms ?? 0}">
            <div class="bar" style="height:${height}%;background:linear-gradient(180deg,#818cf8 ${100 - smsShare}%, #34d399 ${100 - smsShare}%)"></div>
            <div class="axis">${esc(day.day.slice(5))}</div>
          </div>`;
        })
        .join('')}</div>
        <div class="legend"><span><i style="background:#818cf8"></i>email</span><span><i style="background:#34d399"></i>sms</span></div>`
    : `<div class="empty">Nothing sent yet. Start a campaign, enroll consented leads and run the agent.</div>`;

  const active = state.enrollments.filter((item) => item.status === 'active');
  const queue = active.length
    ? `<div class="stack">${active
        .slice()
        .sort((a, b) => String(a.nextDueAt).localeCompare(String(b.nextDueAt)))
        .slice(0, 6)
        .map((item) => {
          const due = item.nextDueAt && new Date(item.nextDueAt).getTime() <= Date.now();
          return `<div class="list-row">
            <div>
              <div><strong>${esc(item.leadName)}</strong> <span class="muted">· ${esc(item.campaignName)}</span></div>
              <div class="muted" style="font-size:12px">step ${item.stepIndex + 1}/${item.stepCount} · ${esc(fmtRelative(item.nextDueAt))}</div>
            </div>
            <span class="badge ${due ? 'amber' : ''}">${due ? 'due now' : 'scheduled'}</span>
          </div>`;
        })
        .join('')}</div>`
    : `<div class="empty">No active sequences. Enroll leads into a campaign to fill the queue.</div>`;

  const feed = state.events.length
    ? `<div class="feed">${state.events
        .map(
          (event) => `<div class="feed-item">
            <span class="type">${esc(event.type.replace(/_/g, ' '))}</span>
            <span class="detail">${esc(event.detail)}</span>
            <span class="when">${esc(fmtWhen(event.at))}</span>
          </div>`,
        )
        .join('')}</div>`
    : `<div class="empty">No activity yet.</div>`;

  return `<div class="stack">
    ${quietBanner()}
    <div class="cards">
      <div class="card">
        <div class="label">Leads</div>
        <div class="value">${s.leads.total}</div>
        <div class="sub">${s.leads.consented} consented · ${s.leads.withoutConsent} without consent</div>
      </div>
      <div class="card">
        <div class="label">Consent coverage</div>
        <div class="value">${consentPct}%</div>
        <div class="sub">${s.leads.optedOut} opted out · suppression enforced first</div>
      </div>
      <div class="card">
        <div class="label">Reached today</div>
        <div class="value">${s.outbox.sentToday}</div>
        <div class="sub">email ${s.outbox.emailToday}/${s.caps.email} · sms ${s.outbox.smsToday}/${s.caps.sms}</div>
      </div>
      <div class="card">
        <div class="label">Reply rate</div>
        <div class="value">${s.rates.reply}%</div>
        <div class="sub">${s.outbox.sent} sends · ${s.outbox.failed} failed · opt-out ${s.rates.optOut}%</div>
      </div>
    </div>

    <div class="grid-2">
      <section class="panel">
        <div class="panel-head">
          <h2>Reach over time</h2>
          <span class="hint">${s.outbox.sent} messages all time</span>
        </div>
        ${chart}
      </section>

      <section class="panel">
        <div class="panel-head">
          <h2>Sequence queue</h2>
          <span class="hint">${s.sequences.active} active · ${s.sequences.dueNow} due</span>
        </div>
        ${queue}
      </section>
    </div>

    <section class="panel">
      <div class="panel-head">
        <h2>Activity log</h2>
        <span class="hint">every decision is recorded</span>
      </div>
      ${feed}
    </section>
  </div>`;
}

/* ------------------------------------------------------------------ leads */

function viewLeads() {
  const rows = state.leads
    .map((lead) => {
      const consent = lead.consent?.granted === true;
      const statusBadge =
        lead.status === 'optedOut'
          ? 'red'
          : lead.status === 'replied'
            ? 'green'
            : lead.status === 'contacted'
              ? 'indigo'
              : '';
      return `<tr>
        <td><input type="checkbox" data-select="${esc(lead.id)}" ${state.selected.has(lead.id) ? 'checked' : ''} /></td>
        <td>
          <div class="name">${esc(lead.name)}</div>
          <div class="muted">${esc(lead.company || '—')}${lead.role ? ` · ${esc(lead.role)}` : ''}</div>
        </td>
        <td>
          <div>${esc(lead.email || '—')}</div>
          <div class="muted">${esc(lead.phone || '—')}</div>
        </td>
        <td><span class="badge ${consent ? 'green' : 'amber'}">${consent ? 'consented' : 'no consent'}</span></td>
        <td><span class="badge ${statusBadge}">${esc(lead.status)}</span></td>
        <td class="muted">${lead.touches ?? 0}</td>
        <td>
          <div class="row-actions">
            <button class="btn small ghost" data-action="toggle-consent" data-id="${esc(lead.id)}" data-granted="${consent}">
              ${consent ? 'Revoke' : 'Grant'}
            </button>
            <button class="btn small danger" data-action="optout" data-id="${esc(lead.id)}" ${lead.status === 'optedOut' ? 'disabled' : ''}>
              Opt out
            </button>
          </div>
        </td>
      </tr>`;
    })
    .join('');

  const addLeadForm = state.ui.addLead
    ? `<form data-form="add-lead" class="panel" style="margin-bottom:16px">
        <div class="panel-head"><h2>Add a lead</h2><span class="hint">consent is required before any message goes out</span></div>
        <div class="form-row">
          <label class="field">Name<input name="name" required placeholder="Priya Nair" /></label>
          <label class="field">Email<input name="email" type="email" placeholder="priya@company.com" /></label>
          <label class="field">Phone<input name="phone" placeholder="+919800000000" /></label>
          <label class="field">Company<input name="company" placeholder="Company" /></label>
        </div>
        <div class="form-row" style="margin-top:12px">
          <label class="field">Role<input name="role" placeholder="Head of Growth" /></label>
          <label class="field">Tags<input name="tags" placeholder="warm, saas" /></label>
          <label class="field">Consent source<input name="source" placeholder="website form, webinar, call notes…" /></label>
        </div>
        <label class="checkbox" style="margin-top:12px">
          <input type="checkbox" name="consent" /> This person agreed to be contacted and I can point to where that happened
        </label>
        <div class="form-actions">
          <button type="button" class="btn" data-action="toggle-add-lead">Cancel</button>
          <button class="btn primary" type="submit">Add lead</button>
        </div>
      </form>`
    : '';

  const importForm = state.ui.importCsv
    ? `<form data-form="import-csv" class="panel" style="margin-bottom:16px">
        <div class="panel-head"><h2>Import leads</h2><span class="hint">CSV columns: name, email, phone, company, role, tags, consent, source</span></div>
        <label class="field">Paste CSV
          <textarea name="csv" rows="7" required placeholder="name,email,company,consent&#10;Priya Nair,priya@stonefield.co,Stonefield,true&#10;Rahul Verma,rahul@bricklane.io,Bricklane,false"></textarea>
        </label>
        <p class="help" style="margin-top:8px">Rows with <code>consent=true</code> (or yes/1/subscribed) become reachable immediately; everything else is stored but never messaged.</p>
        <div class="form-actions">
          <button type="button" class="btn" data-action="toggle-import">Cancel</button>
          <button class="btn primary" type="submit">Import</button>
        </div>
      </form>`
    : '';

  const campaignOptions = state.campaigns
    .filter((campaign) => campaign.status !== 'archived')
    .map((campaign) => `<option value="${esc(campaign.id)}">${esc(campaign.name)}</option>`)
    .join('');

  return `<div class="stack">
    <section class="panel">
      <div class="panel-head">
        <div>
          <h2>Leads</h2>
          <span class="hint">${state.leads.length} shown · consent checked before every send</span>
        </div>
        <div class="toolbar">
          <input type="search" id="lead-search" placeholder="Search name, email, company…" value="${esc(state.query)}" />
          <button class="btn" data-action="toggle-add-lead">+ Add lead</button>
          <button class="btn" data-action="toggle-import">Import CSV</button>
        </div>
      </div>

      ${addLeadForm}
      ${importForm}

      <div class="toolbar" style="margin-bottom:12px">
        <span class="hint">${state.selected.size} selected</span>
        <div class="spacer"></div>
        <select id="enroll-campaign" style="max-width:260px" ${campaignOptions ? '' : 'disabled'}>
          ${campaignOptions || '<option>No campaigns yet</option>'}
        </select>
        <button class="btn primary" data-action="enroll-selected" ${state.selected.size && campaignOptions ? '' : 'disabled'}>
          Enroll selected
        </button>
      </div>

      ${
        state.leads.length
          ? `<div class="table-wrap"><table>
              <thead>
                <tr>
                  <th style="width:34px"></th><th>Lead</th><th>Contact</th><th>Consent</th><th>Status</th><th>Touches</th><th></th>
                </tr>
              </thead>
              <tbody>${rows}</tbody>
            </table></div>`
          : `<div class="empty">No leads match. Add one, or import a CSV.</div>`
      }
    </section>
  </div>`;
}

/* -------------------------------------------------------------- campaigns */

const stepEditor = (index, step = {}) => `<div class="step-edit" style="border:1px solid var(--line);border-radius:10px;padding:12px;display:grid;gap:10px;background:#0d1320aa">
  <div class="toolbar">
    <strong style="font-size:12.5px">Step <span class="step-number">${index + 1}</span></strong>
    <div class="spacer"></div>
    <button type="button" class="btn small ghost" data-action="remove-step">Remove</button>
  </div>
  <div class="form-row">
    <label class="field">Delay (hours after previous step)
      <input name="delayHours" type="number" min="0" max="1440" value="${Number(step.delayHours ?? (index === 0 ? 0 : 48))}" />
    </label>
    <label class="field">Subject (email only)
      <input name="subject" value="${esc(step.subject ?? '')}" placeholder="Quick intro, {{first_name}}" />
    </label>
  </div>
  <label class="field">Message
    <textarea name="template" rows="4" placeholder="Hi {{first_name}}, …">${esc(step.template ?? '')}</textarea>
  </label>
  <p class="help">Merge fields: <code>{{first_name}}</code>, <code>{{name}}</code>, <code>{{company}}</code>, <code>{{role}}</code></p>
</div>`;

function viewCampaigns() {
  const newCampaign = state.ui.newCampaign
    ? `<form data-form="new-campaign" class="panel">
        <div class="panel-head"><h2>New campaign</h2><span class="hint">sequences respect caps, pacing and quiet hours</span></div>
        <div class="form-row">
          <label class="field">Name<input name="name" required placeholder="Q1 product intro" /></label>
          <label class="field">Channel
            <select name="channel">
              <option value="email">email</option>
              <option value="sms">sms</option>
            </select>
          </label>
        </div>
        <div id="draft-steps" class="stack" style="margin-top:14px">${stepEditor(0)}</div>
        <div class="toolbar" style="margin-top:10px">
          <button type="button" class="btn small" data-action="add-step">+ Add step</button>
        </div>
        <div class="form-actions">
          <button type="button" class="btn" data-action="toggle-new-campaign">Cancel</button>
          <button class="btn primary" type="submit">Create campaign</button>
        </div>
      </form>`
    : '';

  const cards = state.campaigns
    .map((campaign) => {
      const statusColor =
        campaign.status === 'running' ? 'green' : campaign.status === 'paused' ? 'amber' : '';
      const steps = campaign.steps
        .map(
          (step, index) => `<div class="step">
            <div class="step-head">
              <span class="muted">Step ${index + 1}${index === 0 ? '' : ` · +${step.delayHours}h`}</span>
            </div>
            <div class="step-body">${esc(step.template.slice(0, 240))}${step.template.length > 240 ? '…' : ''}</div>
          </div>`,
        )
        .join('');

      return `<article class="campaign">
        <header>
          <div>
            <h3>${esc(campaign.name)}</h3>
            <div class="meta" style="margin-top:6px">
              <span class="badge">${esc(campaign.channel)}</span>
              <span class="badge ${statusColor}">${esc(campaign.status)}</span>
              <span>${campaign.steps.length} step(s)</span>
              <span>${campaign.stats.enrolled} enrolled · ${campaign.stats.active} active · ${campaign.stats.sent} sent</span>
            </div>
          </div>
          <div class="row-actions">
            <button class="btn small" data-action="preview" data-id="${esc(campaign.id)}">Preview</button>
            <button class="btn small" data-action="enroll-all" data-id="${esc(campaign.id)}">Enroll consented</button>
            <button class="btn small ${campaign.status === 'running' ? '' : 'primary'}"
              data-action="campaign-status"
              data-id="${esc(campaign.id)}"
              data-status="${campaign.status === 'running' ? 'paused' : 'running'}">
              ${campaign.status === 'running' ? 'Pause' : 'Start'}
            </button>
          </div>
        </header>
        <div class="step-list">${steps}</div>
      </article>`;
    })
    .join('');

  return `<div class="stack">
    <div class="section-title">
      <div>
        <h2>Campaigns</h2>
        <p>Start a campaign, enroll consented leads, then run the agent (or let the 60s tick do it).</p>
      </div>
      <button class="btn primary" data-action="toggle-new-campaign">+ New campaign</button>
    </div>
    ${newCampaign}
    ${cards || `<div class="empty">No campaigns yet. Create one to get started.</div>`}
  </div>`;
}

/* ----------------------------------------------------------------- outbox */

function viewOutbox() {
  const items = state.outbox;
  return `<div class="stack">
    <div class="section-title">
      <div>
        <h2>Outbox</h2>
        <p>Exactly what the agent handed to the transport, with the reason for every skip.</p>
      </div>
    </div>
    ${
      items.length
        ? items
            .map(
              (message) => `<article class="msg">
                <header>
                  <div>
                    <div class="subject">${esc(message.subject || message.campaignName)}</div>
                    <div class="to">${esc(message.campaignName)} · step ${message.stepIndex + 1} · to ${esc(message.to)} (${esc(message.leadName)})</div>
                  </div>
                  <div class="row-actions">
                    <span class="badge ${message.status === 'sent' ? 'green' : message.status === 'failed' ? 'red' : 'amber'}">${esc(message.status)}</span>
                    <span class="badge">${esc(message.channel)}</span>
                    <span class="hint">${esc(fmtWhen(message.sentAt || message.createdAt))}</span>
                  </div>
                </header>
                <pre>${esc(message.body)}</pre>
                ${
                  message.missingFields?.length
                    ? `<p class="help" style="color:var(--amber)">Missing merge fields: ${esc(message.missingFields.join(', '))}</p>`
                    : ''
                }
                ${message.reason ? `<p class="help" style="color:var(--red)">${esc(message.reason)}</p>` : ''}
              </article>`,
            )
            .join('')
        : `<div class="empty">Nothing in the outbox yet. Run the agent once a campaign is started.</div>`
    }
  </div>`;
}

/* --------------------------------------------------------------- settings */

function viewSettings() {
  const s = state.settings;
  if (!s) return `<div class="empty">Loading…</div>`;

  const suppression = state.suppression.length
    ? `<div class="list">${state.suppression
        .map(
          (entry) => `<div class="list-row">
            <div><strong>${esc(entry.value)}</strong><div class="muted" style="font-size:12px">${esc(entry.reason)} · ${esc(fmtWhen(entry.createdAt))}</div></div>
            <button class="btn small danger" data-action="remove-suppression" data-id="${esc(entry.id)}">Remove</button>
          </div>`,
        )
        .join('')}</div>`
    : `<div class="empty">Suppression list is empty.</div>`;

  return `<div class="stack">
    <form data-form="settings" class="panel">
      <div class="panel-head">
        <h2>Reach rules</h2>
        <span class="hint">the agent cannot send outside these limits</span>
      </div>
      <div class="form-row">
        <label class="field">Email daily cap<input name="capEmail" type="number" min="0" max="100000" value="${Number(s.dailyCap.email)}" /></label>
        <label class="field">SMS daily cap<input name="capSms" type="number" min="0" max="100000" value="${Number(s.dailyCap.sms)}" /></label>
        <label class="field">Min hours between touches<input name="gap" type="number" min="0" max="720" value="${Number(s.minHoursBetweenTouches)}" /></label>
      </div>
      <div class="form-row" style="margin-top:12px">
        <label class="field">Quiet hours start (hour)<input name="quietStart" type="number" min="0" max="23" value="${Number(s.quietHours.start)}" /></label>
        <label class="field">Quiet hours end (hour)<input name="quietEnd" type="number" min="1" max="24" value="${Number(s.quietHours.end)}" /></label>
        <label class="field">Timezone (send window)<input name="timezone" value="${esc(s.timezone ?? '')}" placeholder="Asia/Kolkata" /></label>
        <label class="field">Transport
          <select name="transport">
            <option value="console" ${s.transport === 'console' ? 'selected' : ''}>console (safe, no network)</option>
            <option value="webhook" ${s.transport === 'webhook' ? 'selected' : ''}>webhook (your sender)</option>
          </select>
        </label>
      </div>
      <div class="form-row" style="margin-top:12px">
        <label class="field">Webhook URL
          <input name="webhookUrl" value="${esc(s.webhookUrl ?? '')}" placeholder="https://your-sender.example.com/reach" />
        </label>
      </div>
      <label class="field" style="margin-top:12px">Opt-out keywords (comma separated)
        <textarea name="optOutKeywords" rows="2">${esc(s.optOutKeywords.join(', '))}</textarea>
      </label>
      <p class="help" style="margin-top:8px">A reply that matches a keyword stops the sequence and adds the address to the suppression list.</p>
      <div class="form-actions">
        <button class="btn primary" type="submit">Save rules</button>
      </div>
    </form>

    <section class="panel">
      <div class="panel-head">
        <h2>Suppression list</h2>
        <span class="hint">${state.suppression.length} entries · checked before consent</span>
      </div>
      <form data-form="suppression" class="form-row" style="margin-bottom:14px">
        <label class="field">Email or phone<input name="value" required placeholder="someone@company.com" /></label>
        <label class="field">Reason<input name="reason" placeholder="do-not-contact list" /></label>
        <div style="display:flex;align-items:flex-end">
          <button class="btn" type="submit">Suppress</button>
        </div>
      </form>
      ${suppression}
    </section>
  </div>`;
}

/* --------------------------------------------------------------- actions */

document.querySelectorAll('.tab').forEach((tab) => {
  tab.addEventListener('click', async () => {
    state.tab = tab.dataset.tab;
    state.ui = { addLead: false, importCsv: false, newCampaign: false };
    render();
    await act(async () => {});
  });
});

document.querySelector('#run-agent').addEventListener('click', async () => {
  await act(async () => {
    const result = await api('/api/tick', { method: 'POST' });
    const reasons = {};
    for (const item of [...result.deferred, ...result.skipped]) {
      reasons[item.reason] = (reasons[item.reason] ?? 0) + 1;
    }
    const detail = Object.entries(reasons)
      .map(([reason, count]) => `${count} ${reason.replace(/_/g, ' ')}`)
      .join(', ');
    const parts = [
      `${result.sent.length} sent`,
      `${result.deferred.length} deferred`,
      `${result.skipped.length} skipped`,
      `${result.completed.length} completed`,
    ];
    if (detail) parts.push(`(${detail})`);
    if (result.errors.length) parts.push(`${result.errors.length} errors`);
    return parts.join(' · ');
  }, (result) => result);
});

document.addEventListener('input', (event) => {
  if (event.target.id === 'lead-search') {
    state.query = event.target.value;
    clearTimeout(state.searchTimer);
    state.searchTimer = setTimeout(async () => {
      await load();
      render();
      const input = document.querySelector('#lead-search');
      if (input) {
        input.focus();
        input.setSelectionRange(input.value.length, input.value.length);
      }
    }, 220);
  }
});

document.addEventListener('change', (event) => {
  const select = event.target.closest('[data-select]');
  if (!select) return;
  if (select.checked) state.selected.add(select.dataset.select);
  else state.selected.delete(select.dataset.select);
  render();
});

document.addEventListener('submit', async (event) => {
  const form = event.target.closest('form[data-form]');
  if (!form) return;
  event.preventDefault();
  const data = new FormData(form);

  if (form.dataset.form === 'add-lead') {
    await act(
      () =>
        api('/api/leads', {
          method: 'POST',
          body: {
            name: data.get('name'),
            email: data.get('email'),
            phone: data.get('phone'),
            company: data.get('company'),
            role: data.get('role'),
            tags: data.get('tags'),
            source: data.get('source') || 'manual',
            consent: { granted: data.get('consent') === 'on', source: data.get('source') || 'manual' },
          },
        }),
      (result) => `Added ${result.lead.name}`,
    );
    state.ui.addLead = false;
    render();
  }

  if (form.dataset.form === 'import-csv') {
    await act(
      () => api('/api/leads/import', { method: 'POST', body: { csv: data.get('csv') } }),
      (result) =>
        `Imported ${result.imported} leads${result.duplicates.length ? `, ${result.duplicates.length} duplicates skipped` : ''}`,
    );
    state.ui.importCsv = false;
    render();
  }

  if (form.dataset.form === 'new-campaign') {
    const steps = [...form.querySelectorAll('.step-edit')].map((block) => ({
      delayHours: Number(block.querySelector('[name="delayHours"]').value || 0),
      subject: block.querySelector('[name="subject"]').value,
      template: block.querySelector('[name="template"]').value,
    }));
    await act(
      () =>
        api('/api/campaigns', {
          method: 'POST',
          body: { name: data.get('name'), channel: data.get('channel'), steps },
        }),
      (result) => `Created ${result.campaign.name}`,
    );
    state.ui.newCampaign = false;
    render();
  }

  if (form.dataset.form === 'settings') {
    await act(
      () =>
        api('/api/settings', {
          method: 'PATCH',
          body: {
            dailyCap: { email: Number(data.get('capEmail')), sms: Number(data.get('capSms')) },
            minHoursBetweenTouches: Number(data.get('gap')),
            quietHours: { start: Number(data.get('quietStart')), end: Number(data.get('quietEnd')) },
            timezone: String(data.get('timezone') ?? '').trim(),
            transport: data.get('transport'),
            webhookUrl: data.get('webhookUrl'),
            optOutKeywords: String(data.get('optOutKeywords') ?? '')
              .split(',')
              .map((word) => word.trim())
              .filter(Boolean),
          },
        }),
      'Rules saved',
    );
  }

  if (form.dataset.form === 'suppression') {
    await act(
      () =>
        api('/api/suppression', {
          method: 'POST',
          body: { value: data.get('value'), reason: data.get('reason') || 'manual' },
        }),
      'Added to suppression list',
    );
  }
});

document.addEventListener('click', async (event) => {
  const button = event.target.closest('[data-action]');
  if (button) {
    const { action, id } = button.dataset;

    if (action === 'toggle-add-lead') {
      state.ui.addLead = !state.ui.addLead;
      render();
      return;
    }
    if (action === 'toggle-import') {
      state.ui.importCsv = !state.ui.importCsv;
      render();
      return;
    }
    if (action === 'toggle-new-campaign') {
      state.ui.newCampaign = !state.ui.newCampaign;
      render();
      return;
    }
    if (action === 'add-step') {
      const container = document.querySelector('#draft-steps');
      const index = container.querySelectorAll('.step-edit').length;
      container.insertAdjacentHTML('beforeend', stepEditor(index));
      return;
    }
    if (action === 'remove-step') {
      const container = document.querySelector('#draft-steps');
      if (container.querySelectorAll('.step-edit').length === 1) {
        toast('A campaign needs at least one step', true);
        return;
      }
      button.closest('.step-edit').remove();
      return;
    }
    if (action === 'toggle-consent') {
      const granted = button.dataset.granted === 'true';
      await act(
        () =>
          api(`/api/leads/${id}`, {
            method: 'PATCH',
            body: { consent: { granted: !granted, source: granted ? 'revoked in UI' : 'manual, confirmed in UI' } },
          }),
        granted ? 'Consent revoked' : 'Consent recorded',
      );
      return;
    }
    if (action === 'optout') {
      await act(
        () => api(`/api/leads/${id}/optout`, { method: 'POST', body: { text: 'stop', channel: 'manual' } }),
        'Lead opted out and suppressed',
      );
      return;
    }
    if (action === 'enroll-selected') {
      const campaignId = document.querySelector('#enroll-campaign')?.value;
      if (!campaignId) {
        toast('Create a campaign first', true);
        return;
      }
      await act(
        () =>
          api(`/api/campaigns/${campaignId}/enroll`, {
            method: 'POST',
            body: { leadIds: [...state.selected] },
          }),
        (result) => `${result.enrolled.length} enrolled, ${result.skipped.length} skipped`,
      );
      state.selected.clear();
      return;
    }
    if (action === 'campaign-status') {
      await act(
        () => api(`/api/campaigns/${id}`, { method: 'PATCH', body: { status: button.dataset.status } }),
        `Campaign ${button.dataset.status}`,
      );
      return;
    }
    if (action === 'enroll-all') {
      await act(
        () => api(`/api/campaigns/${id}/enroll`, { method: 'POST', body: { all: true } }),
        (result) => `${result.enrolled.length} enrolled, ${result.skipped.length} skipped`,
      );
      return;
    }
    if (action === 'preview') {
      try {
        const preview = await api(`/api/campaigns/${id}/preview`, { method: 'POST', body: {} });
        openModal(`<div class="panel-head">
            <h2>Preview for ${esc(preview.lead.name)}</h2>
            <button class="btn small" data-action="close-modal">Close</button>
          </div>
          <div class="stack">
            ${preview.steps
              .map(
                (step) => `<div class="step">
                  <div class="step-head"><span class="muted">Step ${step.index + 1}${step.index ? ` · +${step.delayHours}h` : ''}</span></div>
                  ${step.subject ? `<div class="subject" style="margin-bottom:6px"><strong>${esc(step.subject)}</strong></div>` : ''}
                  <div class="step-body">${esc(step.body)}</div>
                  ${step.missing.length ? `<div class="missing">Missing: ${esc(step.missing.join(', '))}</div>` : ''}
                </div>`,
              )
              .join('')}
          </div>`);
      } catch (error) {
        toast(error.message, true);
      }
      return;
    }
    if (action === 'remove-suppression') {
      await act(
        () => api(`/api/suppression/${id}`, { method: 'DELETE' }),
        'Removed from suppression list',
      );
      return;
    }
    if (action === 'close-modal') {
      closeModal();
      return;
    }
  }

  if (event.target === modalEl) closeModal();
});

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') closeModal();
});

function openModal(html) {
  modalEl.innerHTML = `<div class="modal-card">${html}</div>`;
  modalEl.hidden = false;
}

function closeModal() {
  modalEl.hidden = true;
  modalEl.innerHTML = '';
}

/* ------------------------------------------------------------------ boot */

(async function boot() {
  try {
    const info = await api('/api/state');
    state.settings = info.settings;
    pillEl.textContent = `transport: ${info.settings.transport}`;
  } catch (error) {
    toast(error.message, true);
  }
  await act(async () => {});
  setInterval(() => {
    if (state.tab === 'overview') act(async () => {});
  }, 30_000);
})();
