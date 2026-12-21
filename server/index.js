'use strict';
const { createApp } = require('./app');

(async () => {
  const app = await createApp();
  const port = await app.start();
  const { cfg } = app;
  console.log(`[krikbuzz] listening on :${port} | instance ${app.instanceId} | sim ${cfg.simulator ? `${cfg.ballIntervalMs}ms/ball` : 'off'}`
    + ` | redis ${cfg.redisUrl ? 'on' : 'off'} | llm ${JSON.stringify(app.llm.info())}`);
  if (process.env.NODE_ENV === 'production' && !process.env.ADMIN_PASSWORD) {
    console.warn('[krikbuzz] WARNING: ADMIN_PASSWORD not set, using the documented default. Set it in production.');
  }
  const stop = async () => { await app.close(); process.exit(0); };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
})().catch((e) => { console.error(e); process.exit(1); });
