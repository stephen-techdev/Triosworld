/**
 * Resend transactional email client for the Cloudflare Worker.
 *
 * The API key is read only from a Worker secret (`RESEND_API_KEY`) and is never
 * returned to the browser. Every request is a plain HTTPS call to Resend's REST
 * API, which keeps the Worker free of Node-only SDK dependencies.
 *
 *   RESEND_API_KEY     secret   required to send
 *   RESEND_FROM_EMAIL  secret   verified sender, e.g. support@triosworld.in
 *   RESEND_FROM_NAME   var      display name, defaults to TriosWorld
 */

const RESEND_ENDPOINT = 'https://api.resend.com/emails';
const REQUEST_TIMEOUT_MS = 15_000;

export function resendConfig(env) {
  return {
    apiKey: String(env?.RESEND_API_KEY ?? '').trim(),
    fromEmail: String(env?.RESEND_FROM_EMAIL ?? '').trim(),
    fromName: String(env?.RESEND_FROM_NAME ?? 'TriosWorld').trim() || 'TriosWorld',
    supportEmail: String(env?.SUPPORT_EMAIL ?? 'support@triosworld.in').trim(),
  };
}

export function resendConfigured(env) {
  const cfg = resendConfig(env);
  return Boolean(cfg.apiKey && cfg.fromEmail && validEmail(cfg.fromEmail));
}

/**
 * Deliberately conservative: a real address, one @, a dot in the domain, no
 * whitespace or angle brackets, and short enough for every mail provider.
 */
export function validEmail(value) {
  if (typeof value !== 'string') return false;
  const email = value.trim();
  if (!email || email.length > 254) return false;
  if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]{2,}$/.test(email)) return false;
  const [local, domain] = email.split('@');
  if (!local || !domain) return false;
  if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) return false;
  if (domain.startsWith('.') || domain.endsWith('.') || domain.includes('..')) return false;
  return true;
}

/** Safe for logs: never print a customer's full address. */
export function maskEmail(value) {
  const email = String(value ?? '').trim();
  const at = email.lastIndexOf('@');
  if (at < 1) return '***';
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  const keep = local.length <= 2 ? 1 : 2;
  return `${local.slice(0, keep)}${'*'.repeat(Math.max(2, Math.min(6, local.length - keep)))}@${domain}`;
}

/** Strip anything token-shaped so a provider error can never echo a key. */
export function sanitizeMailError(error) {
  const message = String(error?.message ?? error ?? 'Unknown email error');
  return message
    .replace(/\bre_[A-Za-z0-9_-]{8,}\b/g, 're_***')
    .replace(/Bearer\s+\S+/gi, 'Bearer ***')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 500);
}

export function bytesToBase64(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < view.length; i += chunk) {
    binary += String.fromCharCode(...view.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/**
 * Send one message. Returns `{ ok, id, status, error }` and never throws, so a
 * mail failure can be recorded against the order without breaking the webhook.
 */
export async function sendResendEmail(env, message) {
  const cfg = resendConfig(env);
  if (!cfg.apiKey || !cfg.fromEmail) {
    return { ok: false, status: 0, error: 'Resend is not configured (RESEND_API_KEY / RESEND_FROM_EMAIL).' };
  }
  if (!validEmail(message?.to)) {
    return { ok: false, status: 0, error: 'Recipient email is missing or invalid.' };
  }

  const fromName = cfg.fromName.replace(/[<>"\r\n]/g, '').trim();
  const body = {
    from: fromName ? `${fromName} <${cfg.fromEmail}>` : cfg.fromEmail,
    to: [message.to.trim()],
    subject: String(message.subject ?? 'TriosWorld'),
    html: String(message.html ?? ''),
    text: String(message.text ?? ''),
    reply_to: cfg.supportEmail || cfg.fromEmail,
  };
  if (Array.isArray(message.attachments) && message.attachments.length) {
    body.attachments = message.attachments;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(RESEND_ENDPOINT, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    const data = await res.json().catch(() => null);
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        error: sanitizeMailError(data?.message ?? data?.error ?? `Resend returned HTTP ${res.status}`),
      };
    }
    if (!data?.id) {
      return { ok: false, status: res.status, error: 'Resend accepted the request but returned no message id.' };
    }
    return { ok: true, status: res.status, id: String(data.id) };
  } catch (error) {
    const timedOut = error?.name === 'AbortError';
    return {
      ok: false,
      status: 0,
      error: timedOut ? 'Resend request timed out.' : 'Could not reach Resend.',
    };
  } finally {
    clearTimeout(timer);
  }
}
