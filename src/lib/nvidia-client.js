'use strict';

class NvidiaApiError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = 'NvidiaApiError';
    this.status = options.status || 0;
    this.retryAfterMs = options.retryAfterMs || 0;
  }
}

function retryAfterMs(response) {
  const value = response.headers.get('retry-after');
  if (!value) return 0;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  return Number.isNaN(date) ? 0 : Math.max(0, date - Date.now());
}

class NvidiaClient {
  constructor(store, fetchImpl = globalThis.fetch) {
    this.store = store;
    this.fetch = fetchImpl;
  }

  async complete(messages, overrides = {}, signal) {
    const key = this.store.selectKey();
    if (!key) throw new NvidiaApiError('Kein aktiver API-Key ist verfügbar. Prüfe deaktivierte Keys und Sperrzeiten.');
    return this.completeWithKey(key.id, messages, overrides, signal);
  }

  async completeWithKey(keyId, messages, overrides = {}, signal) {
    const settings = this.store.state.settings;
    const secret = this.store.decryptKey(keyId);
    let response;
    try {
      response = await this.fetch(settings.baseUrl, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${secret}`,
          'content-type': 'application/json',
          accept: 'application/json'
        },
        body: JSON.stringify({
          model: settings.model,
          messages,
          temperature: settings.temperature,
          max_tokens: settings.maxTokens,
          stream: false,
          ...overrides
        }),
        signal
      });
    } catch (error) {
      if (error.name === 'AbortError') throw error;
      await this.store.recordKeyResult(keyId, { ok: false, error: `Netzwerkfehler: ${error.message}`, cooldownMs: 15_000 });
      throw new NvidiaApiError(`NVIDIA API nicht erreichbar: ${error.message}`, { retryAfterMs: 15_000 });
    }

    if (!response.ok) {
      const body = (await response.text()).slice(0, 1000);
      const wait = retryAfterMs(response);
      const disable = response.status === 401 || response.status === 403;
      const cooldownMs = response.status === 429
        ? Math.max(wait, 60_000)
        : response.status === 402
          ? 60 * 60_000
          : response.status >= 500
            ? 30_000
            : 0;
      await this.store.recordKeyResult(keyId, {
        ok: false,
        error: `HTTP ${response.status}: ${body}`,
        disable,
        cooldownMs
      });
      throw new NvidiaApiError(`NVIDIA API: HTTP ${response.status} – ${body || response.statusText}`, {
        status: response.status,
        retryAfterMs: cooldownMs
      });
    }

    let data;
    try {
      data = await response.json();
    } catch {
      await this.store.recordKeyResult(keyId, { ok: false, error: 'Ungültige JSON-Antwort', cooldownMs: 10_000 });
      throw new NvidiaApiError('Die NVIDIA API hat kein gültiges JSON geliefert.', { retryAfterMs: 10_000 });
    }
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content !== 'string') {
      await this.store.recordKeyResult(keyId, { ok: false, error: 'Antwort ohne choices[0].message.content' });
      throw new NvidiaApiError('Die NVIDIA-Antwort enthält keinen Text.');
    }
    await this.store.recordKeyResult(keyId, { ok: true });
    return { content, model: data.model || settings.model, usage: data.usage || null, keyId };
  }

  async testKey(keyId, signal) {
    const result = await this.completeWithKey(keyId, [
      { role: 'user', content: 'Antworte exakt mit: OK' }
    ], { max_tokens: 8, temperature: 0 }, signal);
    return result.content.trim();
  }
}

module.exports = { NvidiaApiError, NvidiaClient, retryAfterMs };
