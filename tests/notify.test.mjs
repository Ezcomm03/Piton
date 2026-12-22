import test from 'node:test';
import assert from 'node:assert/strict';
import { boardsNeeded, computeMessages, pruneSent, newVapidKeys, vapidHeader } from '../server/notify.js';
import worker from '../server/worker.js';

const espn = (home, hs, away, as, completed = true) => ({ events: [{ id: '9', date: '2026-12-13T20:00Z', competitions: [{ id: '9', status: { type: { state: completed ? 'post' : 'in', completed, name: completed ? 'STATUS_FULL_TIME' : 'STATUS_IN_PROGRESS', shortDetail: completed ? 'FT' : "60'" } }, competitors: [{ homeAway: 'home', score: String(hs), team: { displayName: home } }, { homeAway: 'away', score: String(as), team: { displayName: away } }] }] }] });
const link = { sport: 'soccer', league: 'fra.1', day: '20261213', id: '9' };
const watch = { tickets: [{ id: 't1', title: 'Lorient - Lille', selections: [{ event: 'Lille - Lorient', pick: 'Lille', market: 'Résultat', espn: link }] }] };

test('tableaux à télécharger', () => {
  assert.deepEqual(boardsNeeded(watch), ['soccer/fra.1/20261213']);
});

test('un message par résultat, une seule fois', async () => {
  const { parseScoreboard } = await import('../js/scores.js');
  const boards = new Map([['soccer/fra.1/20261213', parseScoreboard(espn('Lorient', 2, 'Lille', 0), 'soccer', 'fra.1')]]);
  const [m] = computeMessages(watch, boards, {}, 1000);
  assert.equal(m.title, 'Pari perdu ?'); // ticket écrit à l'envers : Lille a perdu
  assert.ok(m.body.includes('Lorient 2-0 Lille'));
  assert.equal(m.url, './#/t/t1');
  assert.equal(computeMessages(watch, boards, { [m.key]: 1000 }).length, 0);
  const live = new Map([['soccer/fra.1/20261213', parseScoreboard(espn('Lorient', 1, 'Lille', 0, false), 'soccer', 'fra.1')]]);
  assert.equal(computeMessages(watch, live, {}).length, 0); // match en cours : rien
  assert.deepEqual(pruneSent({ a: 0, b: 20 * 864e5 }, 21 * 864e5), { b: 20 * 864e5 });
});

test('signature VAPID valide (ES256)', async () => {
  const v = await newVapidKeys();
  const h = await vapidHeader('https://web.push.apple.com/abc', v, 'https://ezcomm03.github.io/Piton/', Date.parse('2026-12-22T12:00:00Z'));
  const [, jwt, k] = h.match(/^vapid t=([^,]+), k=(.+)$/);
  assert.equal(k, v.publicKey);
  const [head, body, sig] = jwt.split('.');
  const dec = (s) => Buffer.from(s, 'base64url');
  const claims = JSON.parse(dec(body));
  assert.equal(claims.aud, 'https://web.push.apple.com'); assert.equal(claims.sub, 'https://ezcomm03.github.io/Piton/');
  const pub = await crypto.subtle.importKey('raw', dec(v.publicKey), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  assert.ok(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pub, dec(sig), new TextEncoder().encode(`${head}.${body}`)));
});

test('serveur de bout en bout (faux KV, faux ESPN, faux Apple)', async () => {
  const store = new Map();
  const env = { PITON: { get: async (k, t) => (store.has(k) ? (t === 'json' ? JSON.parse(store.get(k)) : store.get(k)) : null), put: async (k, v) => { store.set(k, v); } } };
  const pushes = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    if (String(url).includes('espn.com')) return new Response(JSON.stringify(espn('Lorient', 2, 'Lille', 0)));
    pushes.push({ url, auth: opts.headers.Authorization }); return new Response('', { status: 201 });
  };
  try {
    const call = (method, path, body, token = 'jeton-du-telephone-0123456789') => worker.fetch(new Request(`https://piton.test${path}`, { method, headers: { 'x-piton-token': token, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }), env);
    assert.ok((await (await call('GET', '/vapid')).json()).publicKey);
    assert.equal((await call('POST', '/register', { subscription: { endpoint: 'https://web.push.apple.com/xyz', keys: {} } })).status, 200);
    assert.equal((await call('POST', '/register', { subscription: { endpoint: 'https://evil/x' } }, 'autre-telephone-9876543210')).status, 403);
    assert.equal((await call('POST', '/watch', { tickets: watch.tickets }, 'autre-telephone-9876543210')).status, 403);
    assert.equal((await (await call('POST', '/watch', { tickets: watch.tickets })).json()).watched, 1);
    let waited; await worker.scheduled({}, env, { waitUntil: (p) => { waited = p; } }); await waited;
    assert.equal(pushes.length, 1); assert.ok(pushes[0].auth.startsWith('vapid t='));
    const inbox = await (await call('GET', '/inbox')).json();
    assert.equal(inbox.messages.length, 1); assert.equal(inbox.messages[0].title, 'Pari perdu ?');
    assert.equal((await (await call('GET', '/inbox')).json()).messages.length, 0);
    await worker.scheduled({}, env, { waitUntil: (p) => { waited = p; } }); await waited;
    assert.equal(pushes.length, 1); // pas de doublon
  } finally { globalThis.fetch = realFetch; }
});
