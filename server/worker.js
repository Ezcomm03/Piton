// Piton — serveur de notifications (Cloudflare Worker, offre gratuite).
// Toutes les 5 minutes, il regarde les scores des matchs de tes tickets en cours et te prévient
// quand un résultat est connu. Il ne règle rien : c'est toujours toi qui confirmes dans Piton.
//
// Stockage (KV « PITON ») : owner (jeton de ton téléphone), vapid (clés d'envoi), subs (appareils),
// watch (tickets surveillés), sent (messages déjà envoyés), inbox (messages en attente de lecture).
import { boardsNeeded, boardUrl, parseScoreboard, computeMessages, pruneSent, newVapidKeys, sendPush } from './notify.js';

const SUBJECT = 'https://ezcomm03.github.io/Piton/'; // contact VAPID : l'adresse de l'appli

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'content-type, x-piton-token',
  'Access-Control-Max-Age': '86400',
};
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', ...CORS } });

async function vapid(env) {
  let v = await env.PITON.get('vapid', 'json');
  if (!v) { v = await newVapidKeys(); await env.PITON.put('vapid', JSON.stringify(v)); }
  return v;
}

/** Le premier téléphone qui s'inscrit devient le propriétaire : les autres sont refusés. */
async function authorize(req, env, { claim = false } = {}) {
  const token = req.headers.get('x-piton-token') || '';
  if (token.length < 20) return false;
  const owner = await env.PITON.get('owner');
  if (!owner) { if (!claim) return false; await env.PITON.put('owner', token); return true; }
  return owner === token;
}

async function notifyAll(env) {
  const v = await vapid(env);
  const subs = (await env.PITON.get('subs', 'json')) || [];
  const keep = [];
  for (const s of subs) {
    const status = await sendPush(s, v, SUBJECT).catch(() => 0);
    if (status !== 404 && status !== 410) keep.push(s); // appareil désinscrit : on l'oublie
  }
  if (keep.length !== subs.length) await env.PITON.put('subs', JSON.stringify(keep));
  return subs.length;
}

async function queue(env, messages) {
  const inbox = (await env.PITON.get('inbox', 'json')) || [];
  await env.PITON.put('inbox', JSON.stringify([...inbox, ...messages].slice(-20)));
}

async function tick(env) {
  const watch = (await env.PITON.get('watch', 'json')) || { tickets: [] };
  if (!watch.tickets.length) return { checked: 0 };
  const boards = new Map();
  for (const key of boardsNeeded(watch)) {
    try {
      const res = await fetch(boardUrl(key));
      if (res.ok) { const [sport, league] = key.split('/'); boards.set(key, parseScoreboard(await res.json(), sport, league)); }
    } catch { /* ESPN indisponible : on réessaiera au prochain passage */ }
  }
  const sent = (await env.PITON.get('sent', 'json')) || {};
  const messages = computeMessages(watch, boards, sent);
  if (messages.length) {
    for (const m of messages) sent[m.key] = m.at;
    await env.PITON.put('sent', JSON.stringify(pruneSent(sent)));
    await queue(env, messages);
    await notifyAll(env);
  }
  return { checked: watch.tickets.length, sent: messages.length };
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
    try {
      switch (`${req.method} ${url.pathname}`) {
        case 'GET /': return json({ app: 'Piton', ok: true, owner: !!(await env.PITON.get('owner')) });
        case 'GET /vapid': return json({ publicKey: (await vapid(env)).publicKey });
        case 'POST /register': {
          if (!(await authorize(req, env, { claim: true }))) return json({ error: 'Ce serveur appartient déjà à un autre téléphone.' }, 403);
          const { subscription } = await req.json();
          if (!subscription?.endpoint?.startsWith('https://')) return json({ error: 'Abonnement invalide' }, 400);
          const subs = ((await env.PITON.get('subs', 'json')) || []).filter((s) => s.endpoint !== subscription.endpoint);
          await env.PITON.put('subs', JSON.stringify([...subs, subscription].slice(-5)));
          return json({ ok: true, devices: subs.length + 1 });
        }
        case 'POST /watch': {
          if (!(await authorize(req, env))) return json({ error: 'Non autorisé' }, 403);
          const { tickets } = await req.json();
          if (!Array.isArray(tickets)) return json({ error: 'Liste invalide' }, 400);
          await env.PITON.put('watch', JSON.stringify({ tickets: tickets.slice(0, 100), at: Date.now() }));
          return json({ ok: true, watched: tickets.length });
        }
        case 'GET /inbox': {
          if (!(await authorize(req, env))) return json({ error: 'Non autorisé' }, 403);
          const inbox = (await env.PITON.get('inbox', 'json')) || [];
          if (inbox.length) await env.PITON.put('inbox', '[]');
          return json({ messages: inbox });
        }
        case 'POST /test': {
          if (!(await authorize(req, env))) return json({ error: 'Non autorisé' }, 403);
          await queue(env, [{ key: `test:${Date.now()}`, tag: 'test', url: './#/settings', title: 'Piton', body: 'Les notifications fonctionnent ✓', at: Date.now() }]);
          return json({ ok: true, devices: await notifyAll(env) });
        }
        case 'POST /check': {
          if (!(await authorize(req, env))) return json({ error: 'Non autorisé' }, 403);
          return json(await tick(env));
        }
        default: return json({ error: 'Introuvable' }, 404);
      }
    } catch (e) { return json({ error: String(e.message || e) }, 500); }
  },
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(tick(env));
  },
};
