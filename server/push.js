'use strict';
/** Web Push for wickets (bonus). VAPID keys are generated once and persisted in the meta table. */
const webpush = require('web-push');

function createPush(db, subject = 'mailto:admin@krikbuzz.live') {
  const get = (k) => db.prepare('SELECT value FROM meta WHERE key=?').get(k)?.value;
  let pub = get('vapid_public'), priv = get('vapid_private');
  if (!pub || !priv) {
    const keys = webpush.generateVAPIDKeys();
    db.prepare('INSERT OR REPLACE INTO meta (key,value) VALUES (?,?)').run('vapid_public', keys.publicKey);
    db.prepare('INSERT OR REPLACE INTO meta (key,value) VALUES (?,?)').run('vapid_private', keys.privateKey);
    pub = keys.publicKey; priv = keys.privateKey;
  }
  webpush.setVapidDetails(subject, pub, priv);

  return {
    publicKey: pub,
    subscribe(sub) {
      if (!sub || typeof sub.endpoint !== 'string' || !/^https:\/\//.test(sub.endpoint) || !sub.keys?.p256dh || !sub.keys?.auth) return false;
      db.prepare('INSERT OR REPLACE INTO push_subs (endpoint,data,created_at) VALUES (?,?,?)').run(sub.endpoint, JSON.stringify(sub), Date.now());
      return true;
    },
    unsubscribe(endpoint) { db.prepare('DELETE FROM push_subs WHERE endpoint=?').run(endpoint); },
    count() { return db.prepare('SELECT COUNT(*) c FROM push_subs').get().c; },
    /** Fire-and-forget; prunes subscriptions the push service says are gone. */
    async notify(payload) {
      const subs = db.prepare('SELECT endpoint,data FROM push_subs').all();
      const body = JSON.stringify(payload);
      await Promise.allSettled(subs.map(async (s) => {
        try { await webpush.sendNotification(JSON.parse(s.data), body, { TTL: 60 }); }
        catch (e) { if (e.statusCode === 404 || e.statusCode === 410) db.prepare('DELETE FROM push_subs WHERE endpoint=?').run(s.endpoint); }
      }));
    },
  };
}

module.exports = { createPush };
