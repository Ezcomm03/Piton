// Piton — aide de l'IA (Google Gemini, offre gratuite) pour :
//  1. lire une capture de ticket (image → champs du ticket) ;
//  2. trouver le résultat d'un pari avec une recherche Google (buteurs, golf, petites ligues…).
// L'IA ne règle jamais rien : Piton PROPOSE, l'utilisateur confirme.
// La clé (GEMINI_API_KEY) est un secret du Worker : elle n'est jamais dans le code ni sur le téléphone.

export const API = 'https://generativelanguage.googleapis.com/v1beta/models';
// Modèles gratuits (offre gratuite Google AI Studio) :
// - lecture d'image : Flash-Lite de 3e génération ;
// - recherche Google : seuls les modèles 2.5 ont la recherche dans l'offre gratuite (500 par jour).
export const READ_MODEL = 'gemini-3.1-flash-lite';
export const CHECK_MODEL = 'gemini-3.5-flash-lite'; // 2.5 fermé aux nouveaux comptes (déc. 2026)

export const SPORTS = ['Football', 'Tennis', 'Basketball', 'Hockey', 'Rugby', 'Football US', 'Baseball', 'MMA / Boxe', 'Golf', 'Autre'];
export const OUTCOMES = ['won', 'lost', 'void', 'unknown'];

// ---------------- 1. Lecture d'une capture ----------------
const READ_PROMPT = `Tu lis une capture d'écran d'une appli de paris sportifs (Betclic, Winamax, Unibet, Parions Sport, PMU, etc.).
Réponds uniquement avec le JSON demandé.
- kind : "ticket" si c'est un pari (en cours ou à valider), "result" si le pari est déjà réglé (gagné/perdu/remboursé affiché), "bookmaker_page" si c'est une page du bookmaker sans pari, "unrelated" sinon.
- Montants et cotes en nombres décimaux avec un point (1,67 → 1.67 ; 8,35 € → 8.35). Ne devine jamais : 0 si absent.
- stake = mise ; totalOdds = cote totale ; potentialReturn = gains potentiels affichés (mise × cote, bonus compris si affiché).
- selections : une entrée par sélection. event = "Équipe A - Équipe B" (ou le nom du joueur / de la course pour le golf, le tennis…), market = type de pari (Résultat, Buteur, Plus/Moins, Handicap, Les deux équipes marquent…), pick = le choix exact tel qu'écrit, odds = cote de la sélection.
- eventDate : date et heure du match si visibles, au format AAAA-MM-JJTHH:MM (année ${'{YEAR}'} si absente), sinon "".
- sport parmi : ${SPORTS.join(', ')} (déduis-le des icônes ou des noms si besoin).
- shownStatus : "pending", "won", "lost", "void" ou "unknown" selon ce qui est affiché.
- Un pari « MyCombi » / « bet builder » (plusieurs choix sur un même match, une seule cote) : une sélection par choix, odds = 0 pour chacune, et totalOdds = la cote affichée.`;

const READ_SCHEMA = {
  type: 'OBJECT',
  properties: {
    kind: { type: 'STRING', enum: ['ticket', 'result', 'bookmaker_page', 'unrelated'] },
    bookmaker: { type: 'STRING' }, sport: { type: 'STRING', enum: SPORTS }, competition: { type: 'STRING' },
    stake: { type: 'NUMBER' }, totalOdds: { type: 'NUMBER' }, potentialReturn: { type: 'NUMBER' },
    currency: { type: 'STRING', enum: ['€', '$'] }, eventDate: { type: 'STRING' }, ref: { type: 'STRING' },
    shownStatus: { type: 'STRING', enum: ['pending', 'won', 'lost', 'void', 'unknown'] },
    selections: { type: 'ARRAY', items: { type: 'OBJECT', properties: { event: { type: 'STRING' }, market: { type: 'STRING' }, pick: { type: 'STRING' }, odds: { type: 'NUMBER' } }, required: ['event', 'pick', 'odds'] } },
  },
  required: ['kind', 'stake', 'totalOdds', 'potentialReturn', 'selections', 'sport', 'bookmaker'],
};

export { READ_SCHEMA };
export function readRequest(imageB64, mime = 'image/jpeg', now = new Date()) {
  return {
    contents: [{ role: 'user', parts: [{ inline_data: { mime_type: mime, data: imageB64 } }, { text: READ_PROMPT.replace('{YEAR}', String(now.getFullYear())) }] }],
    generationConfig: { temperature: 0, responseMimeType: 'application/json', responseSchema: READ_SCHEMA },
  };
}

const n = (v) => { const x = Number(String(v ?? '').replace(',', '.')); return Number.isFinite(x) && x > 0 ? Math.round(x * 100) / 100 : 0; };
const s = (v, max = 120) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

/** Réponse de Gemini → ticket au même format que la lecture locale (parser.js). */
export function normalizeRead(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const selections = (Array.isArray(r.selections) ? r.selections : []).slice(0, 30)
    .map((x) => ({ event: s(x.event), market: s(x.market, 60), pick: s(x.pick), odds: n(x.odds) }))
    .filter((x) => x.event || x.pick);
  let totalOdds = n(r.totalOdds);
  if (!totalOdds && selections.length && selections.every((x) => x.odds > 1)) totalOdds = Math.round(selections.reduce((p, x) => p * x.odds, 1) * 100) / 100;
  const stake = n(r.stake);
  let potentialReturn = n(r.potentialReturn);
  if (!potentialReturn && stake && totalOdds) potentialReturn = Math.round(stake * totalOdds * 100) / 100;
  const date = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?$/.test(s(r.eventDate)) ? s(r.eventDate) : '';
  const kind = ['ticket', 'result', 'bookmaker_page', 'unrelated'].includes(r.kind) ? r.kind : 'unrelated';
  const sport = SPORTS.includes(r.sport) && r.sport !== 'Autre' ? r.sport : '';
  const conf = (v) => (v ? 'high' : 'missing');
  return {
    kind,
    fields: {
      bookmaker: s(r.bookmaker, 40), sport, competition: s(r.competition, 60), market: selections.length === 1 ? selections[0].market : '',
      ref: s(r.ref, 40), eventDate: date, currency: r.currency === '$' ? '$' : '€',
      shownStatus: ['pending', 'won', 'lost', 'void'].includes(r.shownStatus) ? r.shownStatus : '',
      stake, totalOdds, potentialReturn, type: selections.length > 1 ? 'combo' : 'single',
    },
    selections,
    confidence: { bookmaker: conf(r.bookmaker), sport: sport ? 'high' : 'missing', stake: conf(stake), totalOdds: conf(totalOdds), potentialReturn: conf(potentialReturn), eventDate: date ? 'low' : 'missing' },
    notes: ['Lu par l\'IA (Gemini) : vérifie la mise, la cote et les gains.'],
    by: 'ai',
  };
}

// ---------------- 2. Résultat d'un pari ----------------
export function checkPrompt(ticket, now = new Date()) {
  const when = ticket.eventDate ? `prévu le ${ticket.eventDate.replace('T', ' à ')}` : `pari placé le ${String(ticket.createdAt || '').slice(0, 10)}`;
  const lines = (ticket.selections || []).slice(0, 20).map((x, i) => `${i + 1}. Match/épreuve : ${s(x.event)} | Pari : ${s(x.market, 60) || '—'} | Choix : ${s(x.pick)}`);
  return `Nous sommes le ${now.toISOString().slice(0, 10)}. Trouve sur Google le résultat réel de ce pari sportif (${s(ticket.sport, 30) || 'sport à déduire'}${ticket.competition ? `, ${s(ticket.competition, 60)}` : ''}, ${when}).
${lines.join('\n')}
${ticket.hint ? `Précision de l'utilisateur : ${s(ticket.hint, 300)}\n` : ''}
Pour chaque sélection, dis si le choix est gagnant ("won"), perdant ("lost"), remboursé/annulé ("void", ex. joueur absent, match reporté) ou inconnu ("unknown" si le match n'est pas terminé, introuvable, ou si tu as le moindre doute).
Règles : base-toi uniquement sur des résultats publiés et vérifiables ; pour un buteur, vérifie la liste officielle des buteurs ; « ou remplaçant » ne change rien si le joueur a joué. Ne devine jamais.
Réponds UNIQUEMENT avec un bloc JSON, sans texte autour :
{"selections":[{"n":1,"outcome":"won|lost|void|unknown","finished":true,"score":"score final ou résultat court","why":"explication courte en français (max 15 mots)"}]}`;
}

export function checkRequest(ticket, now = new Date()) {
  return { contents: [{ role: 'user', parts: [{ text: checkPrompt(ticket, now) }] }], tools: [{ google_search: {} }], generationConfig: { temperature: 0 } };
}

/** Texte de la réponse de Gemini (toutes les parties). */
export const responseText = (res) => (res?.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('');

/** Sources web utilisées par la recherche Google. */
export function sourcesOf(res) {
  const chunks = res?.candidates?.[0]?.groundingMetadata?.groundingChunks || [];
  const seen = new Set();
  return chunks.map((c) => c.web).filter((w) => w?.uri && !seen.has(w.title || w.uri) && seen.add(w.title || w.uri)).slice(0, 4).map((w) => ({ title: s(w.title || w.uri, 80), uri: w.uri }));
}

/** Réponse texte → résultats propres (un par sélection, dans l'ordre). */
export function parseCheck(text, count) {
  const m = String(text || '').match(/\{[\s\S]*\}/);
  let data = null;
  if (m) { try { data = JSON.parse(m[0]); } catch { data = null; } }
  const list = Array.isArray(data?.selections) ? data.selections : [];
  return Array.from({ length: count }, (_, i) => {
    const x = list.find((y) => Number(y.n) === i + 1) || list[i] || {};
    const outcome = OUTCOMES.includes(x.outcome) ? x.outcome : 'unknown';
    return { outcome: outcome === 'unknown' || x.finished === false ? null : outcome, score: s(x.score, 60), why: s(x.why, 140) };
  });
}

/** Proposition pour le ticket entier (même logique que les scores ESPN). */
export function proposeFromAi(results, isCombo) {
  if (!results.length) return { status: null };
  if (results.some((r) => r.outcome === 'lost')) return { status: 'lost', why: isCombo ? 'Au moins une sélection perdue' : results[0].why };
  if (results.some((r) => r.outcome == null)) return { status: null, why: results.find((r) => r.outcome == null).why || 'Résultat pas encore trouvé' };
  if (results.every((r) => r.outcome === 'void')) return { status: 'void', why: results[0].why };
  if (results.some((r) => r.outcome === 'void')) return { status: 'review', why: 'Une sélection remboursée : le gain change, vérifie-le chez le bookmaker' };
  return { status: 'won', why: isCombo ? 'Toutes les sélections gagnées' : results[0].why };
}

// ---------------- 3. Trouver le match avant le début ----------------
export function findPrompt(ticket, now = new Date()) {
  const lines = (ticket.selections || []).slice(0, 20).map((x, i) => `${i + 1}. ${s(x.event)} | ${s(x.market, 60) || '—'} | ${s(x.pick)}`);
  return `Nous sommes le ${now.toISOString().slice(0, 10)}. Un parieur a ce ticket (${s(ticket.sport, 30) || 'sport à déduire'}${ticket.competition ? `, ${s(ticket.competition, 60)}` : ''}${ticket.bookmaker ? `, chez ${s(ticket.bookmaker, 30)}` : ''}, pari placé le ${String(ticket.createdAt || '').slice(0, 10)}${ticket.eventDate ? `, match annoncé le ${ticket.eventDate.replace('T', ' à ')}` : ''}) :
${lines.join('\n')}
${ticket.hint ? `Précision de l'utilisateur : ${s(ticket.hint, 300)}\n` : ''}
Cherche sur Google le match (ou l'épreuve) concerné, prévu aujourd'hui ou dans les jours qui viennent (ou tout juste joué). Vérifie que les joueurs cités jouent bien dans ces équipes.
Réponds UNIQUEMENT avec un bloc JSON :
{"found":true,"competition":"nom de la compétition","home":"équipe à domicile","away":"équipe à l'extérieur","date":"AAAA-MM-JJTHH:MM en heure de Paris","status":"scheduled|live|finished|postponed","note":"une phrase courte en français : ce que tu as trouvé ou ce qui manque"}
Si tu n'es pas sûr du match, mets "found":false et explique dans note ce qu'il faudrait préciser.`;
}
export function findRequest(ticket, now = new Date()) {
  return { contents: [{ role: 'user', parts: [{ text: findPrompt(ticket, now) }] }], tools: [{ google_search: {} }], generationConfig: { temperature: 0 } };
}
export function parseFind(text) {
  const m = String(text || '').match(/\{[\s\S]*\}/);
  let d = null; if (m) { try { d = JSON.parse(m[0]); } catch { d = null; } }
  if (!d) return { found: false, note: 'Réponse de l\'IA illisible' };
  const date = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(s(d.date)) ? s(d.date) : '';
  return { found: d.found === true, competition: s(d.competition, 60), home: s(d.home, 60), away: s(d.away, 60), date,
    status: ['scheduled', 'live', 'finished', 'postponed'].includes(d.status) ? d.status : '', note: s(d.note, 200) };
}

// ---------------- Appel ----------------
/** Messages d'erreur de Google traduits en français. */
export function geminiError(status, msg) {
  const noSearch = /search|grounding|billing|free[ _-]?tier|limit: ?0\b|not available|no longer available/i.test(msg);
  if (noSearch) return 'La recherche Google de l\'IA n\'est pas gratuite sur ton compte Google. Voir Réglages › IA.';
  if (status === 429) return 'Limite gratuite de l\'IA atteinte pour aujourd\'hui. Réessaie demain.';
  if (status === 400 || status === 403) return `L'IA a refusé la demande (${msg.slice(0, 120) || status}).`;
  return `IA momentanément indisponible (${status}).`;
}
export async function callGemini(model, body, key, fetchImpl = fetch, base = API) {
  const res = await fetchImpl(`${base}/${model}:generateContent`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': key }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(geminiError(res.status, data?.error?.message || ''));
    err.status = res.status; throw err;
  }
  return data;
}
