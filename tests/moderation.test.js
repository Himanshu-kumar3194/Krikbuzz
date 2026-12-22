'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { localModeration, moderate } = require('../server/moderation');

test('blocks profanity, evasions, slurs, threats and direct insults', () => {
  for (const t of ['you are a stupid idiot', 'f u c k this team', 'what the fuuuck', 'sh1t umpire', 'kill yourself', 'I will kill you',
    'tu chutiya hai', 'madarchod umpire', 'u r trash', 'hope you die', 'b.i.t.c.h']) {
    assert.equal(localModeration(t).blocked, true, t);
  }
});

test('allows passionate but clean cricket talk', () => {
  for (const t of ['What a shot by Aarav!', 'That umpire call was awful', 'worst over ever', 'Scunthorpe school class assignment', 'bowling is a bit stupid there, bring a spinner', 'Come on Kings!!!', 'six sixes in the final over']) {
    assert.equal(localModeration(t).blocked, false, t);
  }
});

test('LLM layer can block what rules miss, and fails open on errors', async () => {
  const blockingLlm = { enabled: () => true, chat: async () => '{"abusive": true, "reason": "personal_attack"}' };
  assert.deepEqual((await moderate('subtle nasty thing', blockingLlm)).blocked, true);
  const brokenLlm = { enabled: () => true, chat: async () => { throw new Error('down'); } };
  assert.equal((await moderate('hello fans', brokenLlm)).blocked, false);
  const garbage = { enabled: () => true, chat: async () => 'not json' };
  assert.equal((await moderate('hello fans', garbage)).blocked, false);
});
