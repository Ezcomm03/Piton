// Piton — logique du serveur de notifications (pure, testable sous Node).
import { parseScoreboard, matchSelection, resolveSelection, proposeTicket, ESPN } from '../js/scores.js';

const LABEL = { won: 'gagné', lost: 'perdu', void: 'remboursé', review: 'à vérifier' };
export const boardKey = (l) => `${l.sport}/${l.league}/${l.day}`;
export const boardUrl = (key) => { const [sport, league, day] = key.split('/'); return `${ESPN}/${sport}/${league}/scoreboard?dates=${day}`; };
export { parseScoreboard };

/** Tableaux de scores à télécharger pour la liste surveillée. */
export function boardsNeeded(watch) {
  const keys = new Set();
  for (const t of watch.tickets || []) for (const s of t.selections || []) if (s.espn?.day) keys.add(boardKey(s.espn));
  return [...keys];
}

/**
 * Messages à envoyer : un par ticket dont le résultat devient connu (une seule fois par résultat).
 * @param boards Map clé -> matchs (parseScoreboard)
 * @param sent { [clé]: date } messages déjà envoyés
 */
export function computeMessages(watch, boards, sent = {}, now = Date.now()) {
  const messages = [];
  for (const t of watch.tickets || []) {
    const results = (t.selections || []).map((s) => {
      if (!s.espn) return { outcome: null, why: 'non relié' };
      const g = (boards.get(boardKey(s.espn)) || []).find((x) => x.id === s.espn.id);
      if (!g) return { outcome: null, why: 'introuvable' };
      const m = matchSelection(s, [g]);
      return { game: g, ...resolveSelection(s, g, m ? m.flip : false) };
    });
    const p = proposeTicket(results, results.length > 1);
    if (!p.status) continue;
    const key = `${t.id}:${p.status}`;
    if (sent[key]) continue;
    const done = results.filter((r) => r.game && r.game.completed);
    const g = done.length === 1 ? done[0].game : null;
    const score = g && g.home.score != null ? ` (${g.home.names[0]} ${g.home.score}-${g.away.score} ${g.away.names[0]})` : '';
    messages.push({
      key, tag: `t-${t.id}`, url: `./#/t/${t.id}`,
      title: p.status === 'review' ? 'Pari à vérifier' : `Pari ${LABEL[p.status]} ?`,
      body: `${t.title}${score}. ${p.status === 'review' ? p.why : 'Ouvre Piton pour confirmer le résultat.'}`,
      at: now,
    });
  }
  return messages;
}

/** Oublie les envois de plus de 14 jours. */
export function pruneSent(sent, now = Date.now()) {
  return Object.fromEntries(Object.entries(sent).filter(([, at]) => now - at < 14 * 864e5));
}

// ---------------- Web Push (VAPID), avec WebCrypto ----------------
const enc = (s) => new TextEncoder().encode(s);
export const b64u = (buf) => {
  let s = ''; for (const b of new Uint8Array(buf)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

export async function newVapidKeys() {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  return { publicKey: b64u(await crypto.subtle.exportKey('raw', kp.publicKey)), privateJwk: await crypto.subtle.exportKey('jwk', kp.privateKey) };
}

/** En-tête Authorization VAPID (JWT ES256) pour un point d'envoi donné. */
export async function vapidHeader(endpoint, vapid, subject, now = Date.now()) {
  const head = b64u(enc(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const body = b64u(enc(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject })));
  const { key_ops: _ops, ...jwk } = vapid.privateJwk;
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc(`${head}.${body}`));
  return `vapid t=${head}.${body}.${b64u(sig)}, k=${vapid.publicKey}`;
}

/**
 * Envoie un « réveil » sans contenu : le téléphone vient ensuite chercher les messages (/inbox).
 * Pas de contenu = pas de chiffrement à gérer, et rien de lisible ne transite par Apple ou Google.
 */
export async function sendPush(subscription, vapid, subject, fetchImpl = fetch) {
  const res = await fetchImpl(subscription.endpoint, {
    method: 'POST',
    headers: { Authorization: await vapidHeader(subscription.endpoint, vapid, subject), TTL: '86400', Urgency: 'high', 'Content-Length': '0' },
  });
  return res.status;
}
