import test from 'node:test';
import assert from 'node:assert/strict';
import { newCode, normCode, deriveKeys, seal, open, backupPayload } from '../js/backup.js';
import worker from '../server/worker.js';

test('code de récupération : format et saisie tolérante', () => {
  const c = newCode();
  assert.match(c, /^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){4}$/);
  assert.notEqual(newCode(), c);
  assert.equal(normCode(c.toLowerCase().replace(/-/g, ' ')), c);
  assert.equal(normCode('OOOO-IIII-LLLL-2222-3333'), '0000-1111-1111-2222-3333');
  assert.equal(normCode('trop court'), null);
});

test('chiffrement : aller-retour, mauvais code refusé', async () => {
  const code = newCode();
  const k = await deriveKeys(code, 1000);
  assert.equal(k.id.length, 64); assert.ok(k.token.length >= 40);
  assert.equal((await deriveKeys(code, 1000)).id, k.id);
  const state = { bankrolls: [{ id: 'b1', name: 'Noël' }], tickets: [], settings: { currency: '€', backupCode: code, pushToken: 'x', pushOn: true, pushServer: 'https://s' } };
  const p = backupPayload(state);
  assert.equal(p.state.settings.backupCode, undefined); assert.equal(p.state.settings.pushToken, undefined);
  assert.equal(p.state.settings.pushServer, 'https://s');
  const blob = await seal(p, k);
  assert.ok(!blob.data.includes('Noël') && !atob(blob.data).includes('Noël'));
  assert.deepEqual((await open(blob, k)).state.bankrolls, state.bankrolls);
  await assert.rejects(open(blob, await deriveKeys(newCode(), 1000)), /Code incorrect/);
});

test('serveur : sauvegarde, lecture, reprise des notifications avec le code', async () => {
  const store = new Map();
  const env = { PITON: {
    get: async (k, t) => (store.has(k) ? (t === 'json' ? JSON.parse(store.get(k)) : store.get(k)) : null),
    put: async (k, v) => { store.set(k, v); },
    list: async ({ prefix }) => ({ keys: [...store.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })) }),
  } };
  const call = (method, path, { body, token, id } = {}) => worker.fetch(new Request(`https://piton.test${path}`, {
    method, body: body == null ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    headers: { 'content-type': 'application/json', ...(token ? { 'x-piton-token': token } : {}), ...(id ? { 'x-piton-backup': id } : {}) },
  }), env);
  const k = await deriveKeys(newCode(), 1000);
  const blob = await seal({ app: 'Piton', state: { bankrolls: [1] } }, k);
  assert.equal((await call('GET', '/backup', { id: k.id })).status, 404);
  assert.equal((await call('PUT', '/backup', { id: 'pas-un-id', body: blob })).status, 400);
  assert.equal((await call('PUT', '/backup', { id: k.id, body: { v: 1 } })).status, 400);
  assert.equal((await call('PUT', '/backup', { id: k.id, body: blob })).status, 200);
  assert.deepEqual(await (await call('GET', '/backup', { id: k.id })).json(), blob);
  // une ancienne installation possède le serveur
  store.set('owner', 'ancien-jeton-perdu-000000000');
  const sub = { subscription: { endpoint: 'https://web.push.apple.com/n' } };
  assert.equal((await call('POST', '/register', { token: k.token, body: sub })).status, 403); // sans preuve
  assert.equal((await call('POST', '/register', { token: k.token, id: 'f'.repeat(64), body: sub })).status, 403); // mauvais code
  assert.equal((await call('POST', '/register', { token: k.token, id: k.id, body: sub })).status, 200); // avec le code
  assert.equal(store.get('owner'), k.token);
  assert.equal((await call('POST', '/watch', { token: 'ancien-jeton-perdu-000000000', body: { tickets: [] } })).status, 403);
  // limite du nombre de sauvegardes
  for (let i = 0; i < 4; i++) assert.equal((await call('PUT', '/backup', { id: String(i).repeat(64), body: blob })).status, 200);
  assert.equal((await call('PUT', '/backup', { id: 'a'.repeat(64), body: blob })).status, 403);
  assert.equal((await call('PUT', '/backup', { id: k.id, body: blob })).status, 200); // la sienne : toujours possible
});
