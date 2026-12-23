// Piton — serveur de notifications (Cloudflare Worker, offre gratuite).
// Toutes les 5 minutes, il regarde les scores des matchs de tes tickets en cours et te prévient
// quand un résultat est connu. Il ne règle rien : c'est toujours toi qui confirmes dans Piton.
//
// Stockage (KV « PITON ») : owner (jeton de ton téléphone), vapid (clés d'envoi), subs (appareils),
// watch (tickets surveillés), sent (messages déjà envoyés), inbox (messages en attente de lecture),
// bk:<id> (sauvegardes chiffrées sur le téléphone : illisibles ici, l'identifiant vient du code de récupération).
import { boardsNeeded, boardUrl, parseScoreboard, computeMessages, pruneSent, newVapidKeys, sendPush } from './notify.js';
import { READ_MODEL, CHECK_MODEL, readRequest, normalizeRead, checkRequest, findRequest, parseFind, responseText, sourcesOf, parseCheck, proposeFromAi, callGemini } from './ai.js';

// L'IA gratuite a des limites par jour : on garde de la marge (la recherche Google est limitée à 500 par jour).
const AI_LIMITS = { read: 150, check: 150 }; // 150 recherches/jour max = moins de 5 000/mois (quota de recherches offert par Google)
const MAX_IMAGE = 4 * 1024 * 1024; // image en base64
async function aiBudget(env, kind) {
  const key = `ai:${kind}:${new Date().toISOString().slice(0, 10)}`;
  const used = Number(await env.PITON.get(key)) || 0;
  if (used >= AI_LIMITS[kind]) return false;
  await env.PITON.put(key, String(used + 1), { expirationTtl: 3 * 86400 });
  return true;
}

const SUBJECT = 'https://ezcomm03.github.io/Piton/'; // contact VAPID : l'adresse de l'appli

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS',
  'Access-Control-Allow-Headers': 'content-type, x-piton-token, x-piton-backup',
  'Access-Control-Max-Age': '86400',
};
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', ...CORS } });

async function vapid(env) {
  let v = await env.PITON.get('vapid', 'json');
  if (!v) { v = await newVapidKeys(); await env.PITON.put('vapid', JSON.stringify(v)); }
  return v;
}

const MAX_BACKUP = 5 * 1024 * 1024; // 5 Mo
const MAX_BACKUPS = 5;
const backupId = (req) => { const id = req.headers.get('x-piton-backup') || ''; return /^[0-9a-f]{64}$/.test(id) ? id : null; };

/**
 * Le premier téléphone qui s'inscrit devient le propriétaire : les autres sont refusés.
 * Exception : un téléphone qui prouve avoir le code de récupération (sa sauvegarde existe ici)
 * peut reprendre la place, par exemple après une réinstallation de Piton.
 */
async function authorize(req, env, { claim = false } = {}) {
  const token = req.headers.get('x-piton-token') || '';
  if (token.length < 20) return false;
  const owner = await env.PITON.get('owner');
  if (owner === token) return true;
  if (!claim) return false;
  const id = backupId(req);
  if (owner && !(id && (await env.PITON.get(`bk:${id}`)))) return false;
  await env.PITON.put('owner', token);
  return true;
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
        case 'GET /': return json({ app: 'Piton', ok: true, owner: !!(await env.PITON.get('owner')), ai: !!env.GEMINI_API_KEY });
        case 'GET /vapid': return json({ publicKey: (await vapid(env)).publicKey });
        case 'POST /register': {
          if (!(await authorize(req, env, { claim: true }))) return json({ error: 'Ce serveur appartient déjà à un autre téléphone.' }, 403);
          const { subscription } = await req.json();
          if (!subscription?.endpoint?.startsWith('https://')) return json({ error: 'Abonnement invalide' }, 400);
          const subs = ((await env.PITON.get('subs', 'json')) || []).filter((s) => s.endpoint !== subscription.endpoint);
          await env.PITON.put('subs', JSON.stringify([...subs, subscription].slice(-5)));
          return json({ ok: true, devices: subs.length + 1 });
        }
        case 'PUT /backup': {
          const id = backupId(req);
          if (!id) return json({ error: 'Identifiant de sauvegarde invalide' }, 400);
          const body = await req.text();
          if (body.length > MAX_BACKUP) return json({ error: 'Sauvegarde trop lourde' }, 413);
          let blob; try { blob = JSON.parse(body); } catch { return json({ error: 'Sauvegarde invalide' }, 400); }
          if (blob?.v !== 1 || typeof blob.iv !== 'string' || typeof blob.data !== 'string') return json({ error: 'Sauvegarde invalide' }, 400);
          if (!(await env.PITON.get(`bk:${id}`))) {
            const { keys } = await env.PITON.list({ prefix: 'bk:' });
            if (keys.length >= MAX_BACKUPS) return json({ error: 'Trop de sauvegardes sur ce serveur' }, 403);
          }
          await env.PITON.put(`bk:${id}`, body);
          return json({ ok: true, at: Date.now() });
        }
        case 'GET /backup': {
          const id = backupId(req);
          if (!id) return json({ error: 'Identifiant de sauvegarde invalide' }, 400);
          const body = await env.PITON.get(`bk:${id}`);
          if (!body) return json({ error: 'Aucune sauvegarde pour ce code' }, 404);
          return new Response(body, { headers: { 'content-type': 'application/json', ...CORS } });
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
        case 'POST /ai/read': {
          if (!(await authorize(req, env, { claim: true }))) return json({ error: 'Ce serveur appartient déjà à un autre téléphone.' }, 403);
          if (!env.GEMINI_API_KEY) return json({ error: 'IA non configurée sur le serveur' }, 501);
          const { image, mime } = await req.json();
          if (typeof image !== 'string' || !image || image.length > MAX_IMAGE) return json({ error: 'Image invalide ou trop lourde' }, 400);
          if (!/^image\/(jpeg|png|webp)$/.test(mime || '')) return json({ error: 'Format d\'image non pris en charge' }, 400);
          if (!(await aiBudget(env, 'read'))) return json({ error: 'Limite de lectures par l\'IA atteinte pour aujourd\'hui' }, 429);
          const res = await callGemini(READ_MODEL, readRequest(image, mime), env.GEMINI_API_KEY, fetch, env.GEMINI_BASE || undefined); // GEMINI_BASE : tests locaux uniquement
          let raw = null; try { raw = JSON.parse(responseText(res)); } catch { raw = null; }
          if (!raw) return json({ error: 'Réponse de l\'IA illisible' }, 502);
          return json({ ticket: normalizeRead(raw) });
        }
        case 'POST /ai/find': {
          if (!(await authorize(req, env, { claim: true }))) return json({ error: 'Ce serveur appartient déjà à un autre téléphone.' }, 403);
          if (!env.GEMINI_API_KEY) return json({ error: 'IA non configurée sur le serveur' }, 501);
          const { ticket } = await req.json();
          const sels = Array.isArray(ticket?.selections) ? ticket.selections.slice(0, 20) : [];
          if (!sels.length) return json({ error: 'Ticket sans sélection' }, 400);
          if (!(await aiBudget(env, 'check'))) return json({ error: 'Limite de recherches par l\'IA atteinte pour aujourd\'hui' }, 429);
          const res = await callGemini(CHECK_MODEL, findRequest({ ...ticket, selections: sels }), env.GEMINI_API_KEY, fetch, env.GEMINI_BASE || undefined); // GEMINI_BASE : tests locaux uniquement
          return json({ ...parseFind(responseText(res)), sources: sourcesOf(res) });
        }
        case 'POST /ai/check': {
          if (!(await authorize(req, env, { claim: true }))) return json({ error: 'Ce serveur appartient déjà à un autre téléphone.' }, 403);
          if (!env.GEMINI_API_KEY) return json({ error: 'IA non configurée sur le serveur' }, 501);
          const { ticket } = await req.json();
          const sels = Array.isArray(ticket?.selections) ? ticket.selections.slice(0, 20) : [];
          if (!sels.length) return json({ error: 'Ticket sans sélection' }, 400);
          if (!(await aiBudget(env, 'check'))) return json({ error: 'Limite de recherches par l\'IA atteinte pour aujourd\'hui' }, 429);
          const res = await callGemini(CHECK_MODEL, checkRequest({ ...ticket, selections: sels }), env.GEMINI_API_KEY, fetch, env.GEMINI_BASE || undefined); // GEMINI_BASE : tests locaux uniquement
          const results = parseCheck(responseText(res), sels.length);
          return json({ results, proposal: proposeFromAi(results, sels.length > 1), sources: sourcesOf(res) });
        }
        default: return json({ error: 'Introuvable' }, 404);
      }
    } catch (e) { return json({ error: String(e.message || e) }, e.status === 429 ? 429 : 500); }
  },
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(tick(env));
  },
};
