'use strict';
/**
 * Thin provider-agnostic LLM client: Gemini, Groq, OpenRouter, or any OpenAI-compatible endpoint.
 * Every call has a hard timeout and a circuit breaker, so a slow or dead provider can never
 * hold up the live feed. Callers always have a deterministic fallback.
 */
function resolveConfig(env = process.env) {
  const forced = (env.LLM_PROVIDER || '').toLowerCase();
  const pick = (provider, key, model, baseUrl) => ({ provider, apiKey: key, model: env.LLM_MODEL || model, baseUrl: env.LLM_BASE_URL || baseUrl });
  if ((forced === 'gemini' || !forced) && env.GEMINI_API_KEY) return pick('gemini', env.GEMINI_API_KEY, 'gemini-3.5-flash-lite', 'https://generativelanguage.googleapis.com/v1beta');
  if ((forced === 'groq' || !forced) && env.GROQ_API_KEY) return pick('openai', env.GROQ_API_KEY, 'llama-3.1-8b-instant', 'https://api.groq.com/openai/v1');
  if ((forced === 'openrouter' || !forced) && env.OPENROUTER_API_KEY) return pick('openai', env.OPENROUTER_API_KEY, 'meta-llama/llama-3.1-8b-instruct', 'https://openrouter.ai/api/v1');
  if (forced === 'openai' && env.LLM_API_KEY) return pick('openai', env.LLM_API_KEY, 'gpt-4o-mini', 'https://api.openai.com/v1');
  return null;
}

async function httpError(res) {
  let detail = '';
  try { detail = (await res.text()).replace(/\s+/g, ' ').slice(0, 200); } catch { /* ignore */ }
  return new Error(`HTTP ${res.status}${detail ? `: ${detail}` : ''}`);
}

function createLLM(cfg) {
  const state = { failures: 0, openUntil: 0, ok: 0, failed: 0, lastError: null, lastErrorAt: null };
  const enabled = () => !!cfg && Date.now() >= state.openUntil;

  async function chat({ system, user, json = false, maxTokens = 160, timeoutMs = 3500 }) {
    if (!enabled()) throw new Error('llm_unavailable');
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      let res, text;
      if (cfg.provider === 'gemini') {
        res = await fetch(`${cfg.baseUrl}/models/${cfg.model}:generateContent`, {
          method: 'POST', signal: ctl.signal,
          headers: { 'content-type': 'application/json', 'x-goog-api-key': cfg.apiKey },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: system }] },
            contents: [{ role: 'user', parts: [{ text: user }] }],
            generationConfig: { maxOutputTokens: maxTokens, temperature: 0.6, ...(json ? { responseMimeType: 'application/json' } : {}) },
          }),
        });
        if (!res.ok) throw await httpError(res);
        const data = await res.json();
        text = data.candidates?.[0]?.content?.parts?.map((p) => p.text).join('') || '';
      } else {
        res = await fetch(`${cfg.baseUrl}/chat/completions`, {
          method: 'POST', signal: ctl.signal,
          headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.apiKey}` },
          body: JSON.stringify({
            model: cfg.model, max_tokens: maxTokens, temperature: 0.6,
            messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
            ...(json ? { response_format: { type: 'json_object' } } : {}),
          }),
        });
        if (!res.ok) throw await httpError(res);
        const data = await res.json();
        text = data.choices?.[0]?.message?.content || '';
      }
      state.failures = 0; state.ok++;
      return String(text).trim();
    } catch (e) {
      state.failed++;
      if (e.message !== state.lastError) console.warn(`[llm] ${cfg.provider}/${cfg.model} failed: ${e.message}`);   // visible in the server log
      state.lastError = e.message; state.lastErrorAt = new Date().toISOString();
      // 3 consecutive failures -> stop calling the provider for 30s (fallbacks keep the product working).
      if (++state.failures >= 3) { state.openUntil = Date.now() + 30000; state.failures = 0; }
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  return { enabled, chat, stats: () => ({ ok: state.ok, failed: state.failed, lastError: state.lastError, lastErrorAt: state.lastErrorAt, pausedUntil: state.openUntil > Date.now() ? new Date(state.openUntil).toISOString() : null }), info: () => (cfg ? { provider: cfg.provider, model: cfg.model } : null) };
}

module.exports = { createLLM, resolveConfig };
