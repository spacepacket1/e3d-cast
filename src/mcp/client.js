'use strict';

// Thin HTTP client for the Cast REST API. Knows nothing about MCP.
// The credit key is only ever sent as a Bearer header to baseUrl, and is
// scrubbed from every string this module returns or throws.

const KEY_PATTERN = /e3d_cast_pay_[0-9a-zA-Z]+/g;

function redact(value, key) {
  let out = String(value);
  if (key) out = out.split(key).join('[credit-key]');
  return out.replace(KEY_PATTERN, '[credit-key]');
}

class CastApiError extends Error {
  constructor(message, { status, code, payload } = {}) {
    super(message);
    this.name = 'CastApiError';
    this.status = status;
    this.code = code;
    this.payload = payload;
  }
}

function createClient({ baseUrl = 'https://cast.e3d.ai', key = '', timeoutMs = 60000, fetchImpl = fetch } = {}) {
  const base = new URL(baseUrl);
  if (base.protocol !== 'https:' && !['localhost', '127.0.0.1', '::1', '[::1]'].includes(base.hostname)) {
    throw new Error('CAST_API_URL must be https (plain http is only allowed for localhost)');
  }
  const origin = base.origin;

  async function raw(path, { method = 'GET', body, auth = false, headers = {}, signal } = {}) {
    if (!path.startsWith('/') || path.startsWith('//')) throw new Error('internal: API path must be origin-relative');
    if (auth && !key) {
      throw new CastApiError('No credit key configured. Set CAST_CREDIT_KEY in the MCP server environment (buy credits and copy your key at https://cast.e3d.ai/account.html).', { status: 401, code: 'NO_KEY' });
    }
    const h = { accept: 'application/json', ...headers };
    if (auth) h.authorization = `Bearer ${key}`;
    if (body !== undefined) h['content-type'] = 'application/json';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    if (signal) signal.addEventListener('abort', () => controller.abort(), { once: true });
    try {
      // redirect: 'error' so a redirect can never carry the Bearer key to another host.
      return await fetchImpl(origin + path, {
        method,
        headers: h,
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'error',
        signal: controller.signal,
      }).finally(() => clearTimeout(timer));
    } catch (error) {
      clearTimeout(timer);
      if (error && error.name === 'AbortError') throw new CastApiError(`Request to Cast timed out after ${timeoutMs / 1000}s`, { code: 'TIMEOUT' });
      throw new CastApiError(`Could not reach Cast: ${redact(error && error.message || error, key)}`, { code: 'NETWORK' });
    }
  }

  async function json(path, options) {
    const response = await raw(path, options);
    const text = await response.text();
    let payload = null;
    try { payload = text ? JSON.parse(text) : null; } catch (_error) { payload = { raw: text.slice(0, 300) }; }
    if (!response.ok) {
      const message = (payload && (payload.error || payload.message)) || `HTTP ${response.status}`;
      throw new CastApiError(redact(message, key), { status: response.status, code: payload && payload.code, payload });
    }
    return payload;
  }

  return { json, raw, hasKey: Boolean(key), baseUrl: origin };
}

module.exports = { createClient, CastApiError, redact };
