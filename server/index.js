'use strict';
const path = require('path');
// Load .env if present (real environment variables always win). Needs Node >= 20.12.
try { process.loadEnvFile(path.join(__dirname, '..', '.env')); } catch { /* no .env file */ }
const { createApp } = require('./app');

(async () => {
  const app = await createApp();
  const port = await app.start();
  const { cfg } = app;
  console.log(`[krikbuzz] listening on :${port} | instance ${app.instanceId} | sim ${cfg.simulator ? `${cfg.ballIntervalMs}ms/ball` : 'off'}`
    + ` | redis ${cfg.redisUrl ? 'on' : 'off'} | llm ${JSON.stringify(app.llm.info())}`);
  if (!app.llm.info()) console.log('[krikbuzz] No LLM key found (GEMINI_API_KEY / GROQ_API_KEY / OPENROUTER_API_KEY): using template fallbacks.');
  if (process.env.NODE_ENV === 'production' && !process.env.ADMIN_PASSWORD) {
    console.warn('[krikbuzz] WARNING: ADMIN_PASSWORD not set, using the documented default. Set it in production.');
  }
  const stop = async () => { await app.close(); process.exit(0); };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
})().catch((e) => { console.error(e); process.exit(1); });
