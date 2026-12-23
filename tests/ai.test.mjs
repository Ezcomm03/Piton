import test from 'node:test';
import assert from 'node:assert/strict';
import { geminiError, findPrompt, findRequest, parseFind, READ_SCHEMA, readRequest, normalizeRead, checkRequest, checkPrompt, parseCheck, proposeFromAi, sourcesOf, responseText, callGemini, READ_MODEL, CHECK_MODEL } from '../server/ai.js';

test('lecture : la demande envoie l\'image et attend du JSON', () => {
  const r = readRequest('QUJD', 'image/png', new Date('2026-12-23T10:00:00Z'));
  assert.equal(r.contents[0].parts[0].inline_data.mime_type, 'image/png');
  assert.equal(r.contents[0].parts[0].inline_data.data, 'QUJD');
  assert.match(r.contents[0].parts[1].text, /année 2026/);
  assert.equal(r.generationConfig.responseMimeType, 'application/json');
});

test('lecture : réponse de l\'IA → ticket Piton', () => {
  const t = normalizeRead({
    kind: 'ticket', bookmaker: 'Betclic', sport: 'Basketball', stake: '5', totalOdds: 1.67, potentialReturn: 8.35,
    eventDate: '2026-12-23T18:30', shownStatus: 'pending',
    selections: [{ event: 'Gence BC - CSM Universitatea Craiova', market: 'Vainqueur', pick: 'CSM Universitatea Craiova', odds: 1.67 }],
  });
  assert.equal(t.kind, 'ticket');
  assert.equal(t.fields.stake, 5); assert.equal(t.fields.totalOdds, 1.67); assert.equal(t.fields.potentialReturn, 8.35);
  assert.equal(t.fields.sport, 'Basketball'); assert.equal(t.fields.type, 'single'); assert.equal(t.fields.market, 'Vainqueur');
  assert.equal(t.selections[0].pick, 'CSM Universitatea Craiova');
  assert.equal(t.by, 'ai');
});

test('lecture : valeurs manquantes complétées, jamais inventées', () => {
  const t = normalizeRead({ kind: 'ticket', stake: 2, selections: [{ event: 'A - B', pick: 'A', odds: 1.5 }, { event: 'C - D', pick: 'D', odds: 2 }], eventDate: 'demain', sport: 'Autre' });
  assert.equal(t.fields.totalOdds, 3);          // produit des cotes
  assert.equal(t.fields.potentialReturn, 6);    // mise × cote
  assert.equal(t.fields.eventDate, '');         // date illisible : vide
  assert.equal(t.fields.sport, '');
  assert.equal(t.fields.type, 'combo');
  assert.equal(normalizeRead(null).kind, 'unrelated');
});

test('résultat : la demande utilise la recherche Google et décrit chaque sélection', () => {
  const ticket = { sport: 'Football', eventDate: '2026-12-21T20:00', selections: [{ event: 'Sporting CP - Benfica', market: 'Buteur', pick: 'Luis Suarez ou remplaçant' }] };
  const r = checkRequest(ticket, new Date('2026-12-23T10:00:00Z'));
  assert.deepEqual(r.tools, [{ google_search: {} }]);
  const p = checkPrompt(ticket, new Date('2026-12-23T10:00:00Z'));
  assert.match(p, /Sporting CP - Benfica/); assert.match(p, /Luis Suarez/); assert.match(p, /2026-12-23/);
  assert.ok(READ_MODEL && CHECK_MODEL);
});

test('résultat : lecture de la réponse (bloc JSON au milieu du texte)', () => {
  const text = 'Voici :\n```json\n{"selections":[{"n":1,"outcome":"won","finished":true,"score":"2-1","why":"Suarez a marqué à la 34e"},{"n":2,"outcome":"unknown","finished":false}]}\n```';
  const r = parseCheck(text, 2);
  assert.deepEqual(r[0], { outcome: 'won', score: '2-1', why: 'Suarez a marqué à la 34e' });
  assert.equal(r[1].outcome, null);
  assert.deepEqual(parseCheck('pas de json', 1), [{ outcome: null, score: '', why: '' }]);
  assert.equal(parseCheck('{"selections":[{"n":1,"outcome":"won","finished":false}]}', 1)[0].outcome, null); // pas fini : rien
});

test('résultat : proposition pour le ticket', () => {
  assert.equal(proposeFromAi([{ outcome: 'won', why: 'ok' }], false).status, 'won');
  assert.equal(proposeFromAi([{ outcome: 'won' }, { outcome: 'lost' }], true).status, 'lost');
  assert.equal(proposeFromAi([{ outcome: 'won' }, { outcome: null, why: 'pas fini' }], true).status, null);
  assert.equal(proposeFromAi([{ outcome: 'won' }, { outcome: 'void' }], true).status, 'review');
  assert.equal(proposeFromAi([{ outcome: 'void' }], false).status, 'void');
});

test('sources et texte de la réponse Gemini', () => {
  const res = { candidates: [{ content: { parts: [{ text: 'a' }, { text: 'b' }] }, groundingMetadata: { groundingChunks: [{ web: { uri: 'https://x', title: 'lequipe.fr' } }, { web: { uri: 'https://y', title: 'lequipe.fr' } }, { web: { uri: 'https://z', title: 'espn.com' } }] } }] };
  assert.equal(responseText(res), 'ab');
  assert.deepEqual(sourcesOf(res).map((x) => x.title), ['lequipe.fr', 'espn.com']);
});

test('appel : la clé part dans l\'en-tête, jamais dans l\'adresse ; limite gratuite expliquée', async () => {
  let seen;
  const ok = async (url, init) => { seen = { url, init }; return { ok: true, json: async () => ({ candidates: [] }) }; };
  await callGemini('m', { a: 1 }, 'SECRET', ok);
  assert.ok(!seen.url.includes('SECRET'));
  assert.equal(seen.init.headers['x-goog-api-key'], 'SECRET');
  const limited = async () => ({ ok: false, status: 429, json: async () => ({ error: { message: 'quota' } }) });
  await assert.rejects(callGemini('m', {}, 'k', limited), /Limite gratuite/);
});

test('schéma accepté par Gemini : aucune valeur vide dans les listes', () => {
  const walk = (o) => { if (!o || typeof o !== 'object') return; if (Array.isArray(o.enum)) for (const v of o.enum) assert.ok(String(v).length > 0, 'valeur vide dans enum'); Object.values(o).forEach(walk); };
  walk(READ_SCHEMA);
});
test('lecture : MyCombi (une seule cote pour plusieurs choix)', () => {
  const t = normalizeRead({ kind: 'ticket', bookmaker: 'Betclic', sport: 'Basketball', stake: 5, totalOdds: 1.74, potentialReturn: 8.7, shownStatus: 'unknown',
    selections: [{ event: 'Kendrick Nunn', market: 'Points du joueur', pick: '+ de 9,5', odds: 0 }, { event: 'Filip Petrusev', market: 'Rebonds du joueur', pick: '+ de 2,5', odds: 0 }] });
  assert.equal(t.fields.totalOdds, 1.74); assert.equal(t.fields.shownStatus, ''); assert.equal(t.selections.length, 2);
});

test('trouver le match : demande avec précision de l\'utilisateur, réponse lue', () => {
  const tk = { sport: 'Basketball', createdAt: '2026-12-23T15:00:00Z', hint: 'Euroligue, Francisco joue au Panathinaïkos', selections: [{ event: 'BC Dubai - Panathinaikos', market: 'Points du joueur', pick: 'Sylvain Francisco + de 9,5' }] };
  const p = findPrompt(tk, new Date('2026-12-23T15:00:00Z'));
  assert.match(p, /BC Dubai - Panathinaikos/); assert.match(p, /Euroligue, Francisco/);
  assert.deepEqual(findRequest(tk).tools, [{ google_search: {} }]);
  const r = parseFind('```json\n{"found":true,"competition":"EuroLeague","home":"Dubai Basketball","away":"Panathinaikos","date":"2026-12-23T18:30","status":"scheduled","note":"Match d\'Euroligue ce soir"}\n```');
  assert.equal(r.found, true); assert.equal(r.date, '2026-12-23T18:30'); assert.equal(r.competition, 'EuroLeague'); assert.equal(r.status, 'scheduled');
  assert.equal(parseFind('rien').found, false);
  assert.equal(parseFind('{"found":true,"date":"ce soir"}').date, '');
});
test('résultat : la précision de l\'utilisateur est transmise', () => {
  assert.match(checkPrompt({ selections: [{ event: 'A - B', pick: 'A' }], hint: 'match retour' }), /Précision de l'utilisateur : match retour/);
});

test('erreurs Google traduites', () => {
  assert.match(geminiError(400, 'This model models/gemini-2.5-flash-lite is no longer available to new users.'), /pas gratuite/);
  assert.match(geminiError(429, 'Quota exceeded for metric: grounding, limit: 0'), /pas gratuite/);
  assert.match(geminiError(429, 'Resource exhausted'), /Limite gratuite/);
  assert.match(geminiError(500, ''), /indisponible/);
});
