/* Krikbuzz Live client. Vanilla JS, no build step. All user text is inserted with textContent (no innerHTML). */
(() => {
  'use strict';
  const MATCH = 'demo';
  const $ = (id) => document.getElementById(id);
  const store = {
    get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* storage may be blocked */ } },
    del(k) { try { localStorage.removeItem(k); } catch { /* ignore */ } },
  };
  const el = (tag, props = {}, ...kids) => {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k === 'class') n.className = v; else if (k === 'text') n.textContent = v;
      else if (k.startsWith('on')) n.addEventListener(k.slice(2), v); else if (v !== false && v != null) n.setAttribute(k, v === true ? '' : v);
    }
    for (const c of kids) if (c != null) n.append(c);
    return n;
  };

  const S = {
    token: store.get('kb:token'), user: store.get('kb:user'),
    state: null, balls: [], lastSeq: 0, game: 0, score: null, nextOver: null, maxOvers: 5,
    chat: [], chatIds: new Set(), myPreds: [], predictedKey: new Set(), board: [],
    ws: null, retry: 0, lastMsgAt: 0, tab: 'live', offline: false, alerts: !!store.get('kb:alerts'),
  };

  // ------------------------------------------------------------------------------------------------ api helpers
  async function api(path, { method = 'GET', body } = {}) {
    const res = await fetch(path, {
      method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(S.token ? { authorization: `Bearer ${S.token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    let data = null;
    try { data = await res.json(); } catch { /* empty body */ }
    S.fromCache = res.headers.get('x-kb-offline') === '1';
    if (!res.ok) { if (res.status === 401 && S.token) signOut(true); throw Object.assign(new Error(data?.message || `Request failed (${res.status})`), { status: res.status, data, retryAfter: Number(res.headers.get('retry-after')) || 0 }); }
    return data;
  }
  const say = (t) => { const a = $('announcer'); a.textContent = ''; setTimeout(() => { a.textContent = t; }, 30); };
  const setMsg = (id, text, kind) => { const m = $(id); m.textContent = text || ''; m.className = `msg${kind ? ` ${kind}` : ''}`; };

  // ------------------------------------------------------------------------------------------------------ tabs
  const TABS = ['live', 'predict', 'board', 'chat', 'ask'];
  function showTab(name, focus) {
    S.tab = name;
    for (const t of TABS) {
      const b = $(`tab-${t}`), on = t === name;
      b.setAttribute('aria-selected', String(on)); b.tabIndex = on ? 0 : -1;
      $(`panel-${t}`).hidden = !on;
    }
    if (focus) $(`tab-${name}`).focus();
    if (name === 'board') loadBoard();
    if (name === 'predict') { renderPredict(); loadMyPreds(); }
    if (name === 'chat') { const log = $('chatLog'); log.scrollTop = log.scrollHeight; }
  }
  document.querySelector('.tabs').addEventListener('click', (e) => { const b = e.target.closest('[data-tab]'); if (b) showTab(b.dataset.tab); });
  document.querySelector('.tabs').addEventListener('keydown', (e) => {
    const i = TABS.indexOf(S.tab); let n = null;
    if (e.key === 'ArrowRight') n = (i + 1) % TABS.length; else if (e.key === 'ArrowLeft') n = (i + TABS.length - 1) % TABS.length;
    else if (e.key === 'Home') n = 0; else if (e.key === 'End') n = TABS.length - 1;
    if (n != null) { e.preventDefault(); showTab(TABS[n], true); }
  });

  // ------------------------------------------------------------------------------------------- connection badge
  function setConn(kind, text) {
    $('conn').className = `conn conn-${kind}`; $('connText').textContent = text;
  }
  function setBanner(text) { const b = $('banner'); b.hidden = !text; b.textContent = text || ''; }

  // ------------------------------------------------------------------------------------------------ scoreboard
  const label = (b) => {
    if (b.wicket) return 'W';
    if (b.extraType === 'wide') return b.extras > 1 ? `${b.extras}wd` : 'Wd';
    if (b.extraType === 'noball') return b.runsBat ? `${b.runsBat}nb` : 'Nb';
    if (b.extraType === 'bye') return `${b.extras}b`;
    if (b.extraType === 'legbye') return `${b.extras}lb`;
    return String(b.runsBat);
  };
  const chipClass = (b) => (b.wicket ? 'cW' : b.runsBat === 4 && !b.extraType ? 'c4' : b.runsBat === 6 ? 'c6' : b.extraType ? 'cx' : '');
  const batter = (p) => (p ? `${p.name} ${p.runs}(${p.balls})` : '-');

  function renderScore() {
    const s = S.score; if (!s) return;
    $('scoreSkeleton').hidden = true; $('scoreBody').hidden = false; $('scoreCard').setAttribute('aria-busy', 'false');
    const last = S.balls[S.balls.length - 1];
    $('scTeam').textContent = s.battingTeam;
    $('scInnings').textContent = s.innings === 1 ? '1st innings' : '2nd innings';
    $('scRuns').textContent = `${s.runs}/${s.wickets}`;
    $('scOvers').textContent = `${s.overs} ov`;
    $('scRR').textContent = `Run rate ${Number(s.runRate).toFixed(2)}`;
    const chase = $('scChase');
    if (s.target != null && s.innings === 2 && !s.finished) {
      const left = S.maxOvers * 6 - s.legalBalls;
      chase.hidden = false;
      chase.textContent = `Need ${s.requiredRuns} from ${left} ball${left === 1 ? '' : 's'}${s.requiredRate != null ? ` | RRR ${Number(s.requiredRate).toFixed(2)}` : ''}`;
    } else { chase.hidden = true; }
    const r = $('scResult'); r.hidden = !s.finished; r.textContent = s.finished ? s.result : '';
    $('scStriker').textContent = s.complete ? '-' : batter(s.striker);
    $('scNonStriker').textContent = s.complete ? '-' : batter(s.nonStriker);
    $('scBowler').textContent = last ? last.bowler : '-';
    const chips = $('overChips'); chips.replaceChildren();
    if (last) {
      $('overLabel').textContent = `Over ${last.over + 1}`;
      for (const b of S.balls.filter((x) => x.game === last.game && x.innings === last.innings && x.over === last.over)) {
        chips.append(el('li', { class: `chip ${chipClass(b)}`, text: label(b) }));
      }
    }
    const prev = $('prevResult');
    const p = S.state?.previous;
    prev.hidden = !(p && p.result && S.game === S.state.match.game);
    if (!prev.hidden) prev.textContent = `Previous match: ${p.result}`;
    document.title = `${s.runs}/${s.wickets} (${s.overs}) | Krikbuzz Live`;
  }

  // ------------------------------------------------------------------------------------------------------ feed
  let feedDirty = false;
  const newSeqs = new Set();
  function scheduleFeed() { if (!feedDirty) { feedDirty = true; requestAnimationFrame(renderFeed); } }
  function renderFeed() {
    feedDirty = false;
    const list = $('feed');
    $('feedEmpty').hidden = S.balls.length > 0;
    const shown = S.balls.slice(-80).reverse();
    list.replaceChildren(...shown.map((b) => {
      const tag = b.wicket ? 'rW' : b.runsBat === 4 && !b.extraType ? 'r4' : b.runsBat === 6 ? 'r6' : '';
      const sub = [b.extraType ? `${b.extras} ${b.extraType === 'noball' ? 'no-ball' : b.extraType}` : null, `${b.bowler} to ${b.batter}`, b.commentarySource === 'ai' ? 'AI commentary' : null].filter(Boolean).join(' | ');
      return el('li', { class: `ball${b.wicket ? ' wicket' : ''}${newSeqs.has(b.seq) ? ' new' : ''}`, 'data-seq': b.seq },
        el('span', { class: 'ball-over', text: `${b.over}.${b.ball}` }),
        el('span', { class: 'ball-text' }, b.commentary || '...', el('small', { text: sub })),
        el('span', { class: `ball-runs ${tag}`, text: label(b), 'aria-label': b.wicket ? 'Wicket' : `${b.runs} run${b.runs === 1 ? '' : 's'}` }));
    }));
    newSeqs.clear();
  }

  function applyBall(m, live) {
    if (S.balls.length && m.seq <= S.balls[S.balls.length - 1].seq) return false;      // duplicate / old
    if (S.game && m.game > S.game && live) { reloadState(); }                          // a new match began
    S.balls.push(m); if (S.balls.length > 160) S.balls.splice(0, S.balls.length - 160);
    S.lastSeq = m.seq; S.game = m.game; S.score = m.score;
    S.nextOver = m.score.finished ? { innings: 1, over: 0, game: m.game + 1 } : m.score.complete ? { innings: 2, over: 0, game: m.game } : { innings: m.innings, over: m.over + 1, game: m.game };
    if (live) newSeqs.add(m.seq);
    if (live) {
      if (m.wicket) { say(`Wicket! ${m.dismissed} is out. ${m.score.runs} for ${m.score.wickets}.`); localNotify(m); }
      else if (m.runsBat === 4 && !m.extraType) say(`Four runs by ${m.batter}.`);
      else if (m.runsBat === 6) say(`Six runs by ${m.batter}!`);
      if (m.score.finished) say(m.score.result);
    }
    return true;
  }
  function onBalls(msgs, live) {
    let changed = false;
    for (const m of msgs) changed = applyBall(m, live) || changed;
    if (!changed) return;
    store.set('kb:seq', S.lastSeq);
    renderScore(); scheduleFeed();
    if (S.tab === 'predict') renderPredict();
  }

  // ---------------------------------------------------------------------------------------------- state loading
  async function reloadState(first) {
    $('liveError').hidden = true;
    try {
      const st = await api(`/api/matches/${MATCH}`);
      if (S.fromCache) throw new Error('offline');          // service worker served its saved copy
      S.offline = false; setBanner('');
      store.set('kb:state', { at: Date.now(), st });
      adopt(st, first);
    } catch (e) {
      const cached = store.get('kb:state');
      if (cached) {
        adopt(cached.st, first);
        S.offline = true;
        setBanner(`Offline. Showing the last saved scorecard from ${new Date(cached.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.`);
      } else {
        $('scoreSkeleton').hidden = true; $('liveError').hidden = false; $('liveErrorMsg').textContent = e.message || 'Check your connection and try again.';
      }
    }
  }
  function adopt(st, first) {
    S.state = st; S.maxOvers = st.match.maxOvers; S.game = st.game;
    S.balls = st.recentBalls.slice(); S.lastSeq = st.lastSeq;
    const lastBall = S.balls[S.balls.length - 1];
    S.score = lastBall ? lastBall.score : { innings: 1, runs: 0, wickets: 0, legalBalls: 0, overs: '0.0', runRate: 0, battingTeam: st.match.teamA, target: null, finished: false, striker: null, nonStriker: null };
    S.nextOver = st.nextOver ? { ...st.nextOver, game: st.predictionGame } : null;
    renderScore(); renderFeed(); renderSummary(st.summaries[st.summaries.length - 1]);
    store.set('kb:seq', S.lastSeq);
    if (first) connectWS();
  }
  function renderSummary(s) {
    const box = $('summaryBox'); box.hidden = !s; if (!s) return;
    $('sumTitle').textContent = `${s.innings === 1 ? 'First' : 'Second'} innings summary`;
    $('sumHeadline').textContent = s.headline;
    $('sumList').replaceChildren(...s.highlights.map((h) => el('li', { text: h })));
    $('sumSource').textContent = s.source === 'ai' ? 'Written by AI from the scorecard' : 'Generated from the scorecard';
  }
  $('retryBtn').addEventListener('click', () => reloadState(true));

  // ------------------------------------------------------------------------------------------------- websocket
  function connectWS() {
    if (S.ws && (S.ws.readyState === WebSocket.OPEN || S.ws.readyState === WebSocket.CONNECTING)) return;
    setConn('connecting', S.retry ? 'Reconnecting' : 'Connecting');
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/ws?matchId=${MATCH}&since=${S.lastSeq}`);   // replay everything after our last seq
    S.ws = ws;
    ws.onopen = () => { S.retry = 0; S.lastMsgAt = Date.now(); setConn('live', 'Live'); if (!S.offline) setBanner(''); };
    ws.onmessage = (ev) => {
      S.lastMsgAt = Date.now();
      let m; try { m = JSON.parse(ev.data); } catch { return; }
      switch (m.type) {
        case 'ball': onBalls([m], true); break;
        case 'commentary': { const b = S.balls.find((x) => x.seq === m.seq); if (b) { b.commentary = m.text; b.commentarySource = m.source; scheduleFeed(); } break; }
        case 'chat': addChat(m, true); break;
        case 'leaderboard': S.board = m.leaderboard; if (S.tab === 'board') renderBoard(); if (S.user) loadMyPreds(); break;
        case 'summary': renderSummary(m); say('Innings summary available.'); break;
        case 'resync': reloadState(false); break;
        default: break;
      }
    };
    const down = () => {
      if (S.ws !== ws) return;
      S.ws = null; setConn('down', 'Reconnecting');
      const delay = Math.min(8000, 400 * 1.7 ** S.retry++) * (0.7 + Math.random() * 0.6);
      setTimeout(connectWS, delay);
    };
    ws.onclose = down; ws.onerror = () => { try { ws.close(); } catch { /* ignore */ } };
  }
  // Liveness: the match never goes quiet for long, so silence means a dead socket (common on mobile networks).
  setInterval(() => {
    const ws = S.ws; if (!ws || ws.readyState !== WebSocket.OPEN) return;
    if (Date.now() - S.lastMsgAt > 14000) { try { ws.close(); } catch { /* ignore */ } return; }
    try { ws.send('ping'); } catch { /* ignore */ }
  }, 6000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden && !S.ws) { S.retry = 0; connectWS(); } });
  window.addEventListener('online', () => { if (!S.ws) { S.retry = 0; connectWS(); } reloadState(false); });
  window.addEventListener('offline', () => { S.offline = true; setBanner('You are offline. Showing the last saved scorecard.'); });

  // ------------------------------------------------------------------------------------------------ auth
  const dlg = $('authDialog');
  let mode = 'login';
  function setMode(m) {
    mode = m;
    $('modeLogin').setAttribute('aria-pressed', String(m === 'login')); $('modeSignup').setAttribute('aria-pressed', String(m === 'signup'));
    $('nameRow').hidden = m !== 'signup'; $('authSubmit').textContent = m === 'login' ? 'Sign in' : 'Create account';
    $('authTitle').textContent = m === 'login' ? 'Sign in to play' : 'Join the match';
    $('authPassword').autocomplete = m === 'login' ? 'current-password' : 'new-password';
    setMsg('authMsg', '');
  }
  function openAuth(m = 'login') { setMode(m); dlg.showModal ? dlg.showModal() : dlg.setAttribute('open', ''); $('authEmail').focus(); }
  $('modeLogin').addEventListener('click', () => setMode('login'));
  $('modeSignup').addEventListener('click', () => setMode('signup'));
  $('authCancel').addEventListener('click', () => dlg.close());
  $('accountBtn').addEventListener('click', () => (S.user ? signOut() : openAuth()));
  $('authForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const email = $('authEmail').value.trim(), password = $('authPassword').value, name = $('authName').value.trim();
    if (!email || password.length < 8 || (mode === 'signup' && !name)) { setMsg('authMsg', mode === 'signup' && !name ? 'Please enter a display name.' : 'Enter your email and a password of at least 8 characters.', 'err'); return; }
    $('authSubmit').disabled = true; setMsg('authMsg', 'One moment...');
    try {
      const out = await api(`/api/auth/${mode === 'login' ? 'login' : 'signup'}`, { method: 'POST', body: mode === 'login' ? { email, password } : { email, password, name } });
      S.token = out.token; S.user = out.user; store.set('kb:token', S.token); store.set('kb:user', S.user);
      $('authPassword').value = ''; dlg.close(); renderAccount(); say(`Signed in as ${S.user.name}`);
      loadMyPreds(); renderPredict();
    } catch (err) { setMsg('authMsg', err.message, 'err'); } finally { $('authSubmit').disabled = false; }
  });
  function signOut(expired) {
    S.token = null; S.user = null; store.del('kb:token'); store.del('kb:user'); S.myPreds = []; S.predictedKey.clear();
    renderAccount(); renderPredict(); renderMyPreds(); if (expired) setBanner('Your session expired. Please sign in again.');
  }
  function renderAccount() { $('accountBtn').textContent = S.user ? 'Sign out' : 'Sign in'; $('accountBtn').setAttribute('aria-label', S.user ? `Signed in as ${S.user.name}. Sign out` : 'Sign in'); $('accountBtn').title = S.user ? `Signed in as ${S.user.name}` : ''; }
  const needAuth = (msgId, what) => { setMsg(msgId, `Sign in to ${what}.`, 'err'); openAuth(); };

  // --------------------------------------------------------------------------------------------- predictions
  const BUCKETS = [['0-5', 'Quiet over'], ['6-10', 'Steady'], ['11+', 'Big over']];
  (function buildBuckets() {
    const set = $('bucketSet');
    for (const [v, hint] of BUCKETS) {
      set.append(el('label', { class: 'bucket' }, el('input', { type: 'radio', name: 'bucket', value: v }), el('span', {}, v, el('small', { text: hint }))));
    }
  })();
  const keyOf = (n) => `${n.game}|${n.innings}|${n.over}`;
  function renderPredict() {
    const n = S.nextOver, set = $('bucketSet'), btn = $('lockBtn');
    const inputs = set.querySelectorAll('input');
    if (!n) { $('predictPrompt').textContent = 'The match is over. A new one starts shortly.'; inputs.forEach((i) => { i.disabled = true; }); btn.disabled = true; return; }
    const done = S.predictedKey.has(keyOf(n));
    $('predictPrompt').textContent = `Over ${n.over + 1}, ${n.innings === 1 ? '1st' : '2nd'} innings: how many runs?`;
    inputs.forEach((i) => { i.disabled = done || !S.user; });
    btn.disabled = done; btn.textContent = done ? 'Prediction locked in' : S.user ? 'Lock in prediction' : 'Sign in to predict';
    if (done) setMsg('predictMsg', 'Locked in. Good luck!', 'ok'); else if (!S.user) setMsg('predictMsg', '');
  }
  async function loadMyPreds() {
    if (!S.user) return;
    try {
      const { predictions } = await api(`/api/matches/${MATCH}/predictions/mine`);
      S.myPreds = predictions; S.predictedKey = new Set(predictions.map((p) => `${p.game}|${p.innings}|${p.over}`));
      renderMyPreds(); renderPredict();
    } catch { /* non-fatal */ }
  }
  function renderMyPreds() {
    $('myPredEmpty').hidden = S.myPreds.length > 0;
    $('myPreds').replaceChildren(...S.myPreds.slice(0, 15).map((p) => el('li', {},
      el('span', { text: `Over ${p.over + 1} (${p.innings === 1 ? '1st' : '2nd'} inn): ${p.bucket}` }),
      el('span', { class: `pts${p.points === 10 ? ' good' : ''}`, text: p.scored ? `+${p.points}` : 'pending' }))));
  }
  $('lockBtn').addEventListener('click', async () => {
    if (!S.user) return needAuth('predictMsg', 'predict');
    const pick = document.querySelector('input[name=bucket]:checked');
    if (!pick) return setMsg('predictMsg', 'Choose a bucket first.', 'err');
    const n = S.nextOver; if (!n) return;
    $('lockBtn').disabled = true;
    try {
      await api(`/api/matches/${MATCH}/predictions`, { method: 'POST', body: { innings: n.innings, over: n.over, bucket: pick.value } });
      S.predictedKey.add(keyOf(n)); await loadMyPreds(); renderPredict(); say('Prediction locked in.');
    } catch (e) {
      const text = e.data?.error === 'over_locked' ? 'Too late: that over has started. Try the next one.' : e.data?.error === 'already_predicted' ? 'You already predicted this over.' : e.message;
      setMsg('predictMsg', text, 'err'); if (e.data?.error === 'already_predicted') S.predictedKey.add(keyOf(n)); renderPredict(); $('lockBtn').disabled = false;
    }
  });

  // ---------------------------------------------------------------------------------------------- leaderboard
  async function loadBoard() {
    try { const { leaderboard } = await api(`/api/matches/${MATCH}/leaderboard`); S.board = leaderboard; } catch { /* keep previous */ }
    renderBoard();
  }
  function renderBoard() {
    $('boardSkeleton').hidden = true;
    $('boardEmpty').hidden = S.board.length > 0; $('boardTable').hidden = S.board.length === 0;
    $('boardBody').replaceChildren(...S.board.map((r) => el('tr', { class: S.user && r.userId === S.user.id ? 'me' : '' },
      el('td', { text: r.rank }), el('td', { text: S.user && r.userId === S.user.id ? `${r.name} (you)` : r.name }),
      el('td', { class: 'num', text: `${r.correct}/${r.predictions}` }), el('td', { class: 'num', text: r.points }))));
  }

  // ---------------------------------------------------------------------------------------------------- chat
  function addChat(m, live) {
    if (S.chatIds.has(m.id)) return; S.chatIds.add(m.id); S.chat.push(m);
    $('chatEmpty').hidden = true;
    const log = $('chatLog'), atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
    log.append(el('li', { class: `chat-msg${S.user && m.userId === S.user.id ? ' mine' : ''}` }, el('b', { text: m.name }), m.text));
    while (log.children.length > 150) log.firstChild.remove();
    if (atBottom || (S.user && m.userId === S.user.id)) log.scrollTop = log.scrollHeight;
  }
  async function loadChat() { try { const { messages } = await api(`/api/matches/${MATCH}/chat?limit=50`); messages.forEach((m) => addChat(m, false)); } catch { /* ignore */ } }
  $('chatForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!S.user) return needAuth('chatMsg', 'chat');
    const input = $('chatInput'), text = input.value.trim(); if (!text) return;
    $('chatSend').disabled = true; setMsg('chatMsg', '');
    try { await api(`/api/matches/${MATCH}/chat`, { method: 'POST', body: { text } }); input.value = ''; }
    catch (err) {
      if (err.status === 422) setMsg('chatMsg', 'That message was blocked by moderation. Keep it friendly and try again.', 'err');
      else if (err.status === 429) {
        let s = err.retryAfter || 5; setMsg('chatMsg', `Slow down! You can send again in ${s}s.`, 'err');
        const t = setInterval(() => { s -= 1; if (s <= 0) { clearInterval(t); setMsg('chatMsg', ''); } else setMsg('chatMsg', `Slow down! You can send again in ${s}s.`, 'err'); }, 1000);
      } else setMsg('chatMsg', err.message, 'err');
    } finally { $('chatSend').disabled = false; input.focus(); }
  });

  // ------------------------------------------------------------------------------------------------ ask + voice
  const SUGGEST = ['Who is the top scorer?', 'How many wickets have fallen?', 'What is the run rate?', 'Who has taken the most wickets?', 'What happened on the last ball?', 'How many sixes?'];
  $('suggest').replaceChildren(...SUGGEST.map((q) => el('li', {}, el('button', { type: 'button', text: q, onclick: () => ask(q) }))));
  async function ask(q) {
    if (!S.user) return needAuth('askMsg', 'ask the match');
    $('askSend').disabled = true; setMsg('askMsg', '');
    const item = el('li', {}, el('p', { class: 'q', text: q }), el('p', { class: 'a muted', text: 'Checking the scorecard...' }));
    $('askLog').prepend(item);
    try {
      const out = await api(`/api/matches/${MATCH}/ask`, { method: 'POST', body: { question: q } });
      const a = item.querySelector('.a'); a.textContent = out.answer; a.className = `a${out.refused ? ' refused' : ''}`;
      $('askInput').value = '';
      if ($('speakToggle').checked && 'speechSynthesis' in window) { speechSynthesis.cancel(); speechSynthesis.speak(new SpeechSynthesisUtterance(out.answer)); }
    } catch (err) { item.remove(); setMsg('askMsg', err.status === 429 ? 'Too many questions, wait a few seconds.' : err.message, 'err'); }
    finally { $('askSend').disabled = false; }
  }
  $('askForm').addEventListener('submit', (e) => { e.preventDefault(); const q = $('askInput').value.trim(); if (q) ask(q); });
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (SR) {
    const mic = $('micBtn'); mic.hidden = false;
    mic.addEventListener('click', () => {
      const r = new SR(); r.lang = 'en-IN'; r.interimResults = false; r.maxAlternatives = 1;
      mic.setAttribute('aria-label', 'Listening...'); setMsg('askMsg', 'Listening...');
      r.onresult = (ev) => { const t = ev.results[0][0].transcript; $('askInput').value = t; setMsg('askMsg', ''); ask(t); };
      r.onerror = () => setMsg('askMsg', 'Could not hear that. Try again or type your question.', 'err');
      r.onend = () => mic.setAttribute('aria-label', 'Ask by voice');
      try { r.start(); } catch { /* already started */ }
    });
  }

  // ------------------------------------------------------------------------------------------ wicket alerts
  const b64 = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
  function renderAlertBtn() {
    const b = $('alertBtn'); b.setAttribute('aria-pressed', String(S.alerts));
    b.setAttribute('aria-label', S.alerts ? 'Wicket alerts are on. Turn off' : 'Turn on wicket alerts');
  }
  async function enableAlerts() {
    if (!('Notification' in window)) { setBanner('This browser does not support notifications.'); return false; }
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') { setBanner('Notifications are blocked. Enable them in your browser settings for wicket alerts.'); return false; }
    try {   // real Web Push, so alerts arrive even when the tab is closed
      const reg = await navigator.serviceWorker.ready;
      const { publicKey } = await api('/api/push/key');
      const sub = (await reg.pushManager.getSubscription()) || await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64(publicKey) });
      await api('/api/push/subscribe', { method: 'POST', body: sub.toJSON() });
    } catch { /* push unavailable: in-page alerts still work */ }
    return true;
  }
  async function disableAlerts() {
    try { const reg = await navigator.serviceWorker.ready; const sub = await reg.pushManager.getSubscription(); if (sub) { await api('/api/push/unsubscribe', { method: 'POST', body: { endpoint: sub.endpoint } }); await sub.unsubscribe(); } } catch { /* ignore */ }
  }
  $('alertBtn').addEventListener('click', async () => {
    if (S.alerts) { S.alerts = false; await disableAlerts(); } else S.alerts = await enableAlerts();
    store.set('kb:alerts', S.alerts); renderAlertBtn();
  });
  function localNotify(m) {   // when the page is open but hidden; closed-tab alerts come through Web Push
    if (!S.alerts || !document.hidden || !('Notification' in window) || Notification.permission !== 'granted') return;
    try { new Notification('WICKET!', { body: `${m.dismissed} out ${m.wicketKind} (${m.score.runs}/${m.score.wickets})`, tag: 'wicket', icon: '/icons/icon-192.png' }); } catch { /* ignore */ }
  }

  // ------------------------------------------------------------------------------------------------ boot
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
  renderAccount(); renderAlertBtn(); renderPredict();
  reloadState(true).then(() => { loadChat(); if (S.user) loadMyPreds(); });
})();
