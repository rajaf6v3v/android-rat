/**
 * Transports hand a rendered message to the outside world.
 *
 * `console` is the default and never touches the network: it is what makes the
 * agent safe to run locally and in tests. `webhook` forwards to a URL you
 * control (your own SMTP/SMS bridge, a CRM, a queue).
 */

export async function deliver(message, settings = {}) {
  const transport = settings.transport ?? 'console';

  if (transport === 'webhook') {
    if (!settings.webhookUrl) {
      return { ok: false, error: 'webhook transport selected but webhookUrl is empty' };
    }
    try {
      const response = await fetch(settings.webhookUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          channel: message.channel,
          to: message.to,
          subject: message.subject ?? null,
          body: message.body,
          leadId: message.leadId,
          campaignId: message.campaignId,
          step: message.stepIndex,
        }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) {
        return { ok: false, error: `webhook responded ${response.status}` };
      }
      return { ok: true, transportId: `webhook:${response.status}` };
    } catch (error) {
      return { ok: false, error: `webhook failed: ${error.message}` };
    }
  }

  return { ok: true, transportId: `console:${Math.random().toString(36).slice(2, 10)}` };
}

export function channelsSummary(settings = {}) {
  return [
    {
      channel: 'email',
      transport: settings.transport ?? 'console',
      ready: (settings.transport ?? 'console') !== 'webhook' || Boolean(settings.webhookUrl),
    },
    {
      channel: 'sms',
      transport: settings.transport ?? 'console',
      ready: (settings.transport ?? 'console') !== 'webhook' || Boolean(settings.webhookUrl),
    },
  ];
}
