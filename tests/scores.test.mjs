import test from 'node:test';
import assert from 'node:assert/strict';
import { splitEvent, nameScore, matchSelection, resolveSelection, proposeTicket, parseScoreboard, leaguesFor, datesFor, checkTicket } from '../js/scores.js';

const side = (displayName, score, extra = {}) => ({ names: [displayName, extra.short, extra.location].filter(Boolean), abbr: extra.abbr || '', score, winner: !!extra.winner, sets: [] });
const game = (home, away, o = {}) => ({ id: o.id || 'g1', date: o.date || '2026-12-13T20:00Z', sport: o.sport || 'soccer', league: 'fra.1', state: o.state || 'post', completed: o.completed ?? true, statusName: o.statusName || 'STATUS_FULL_TIME', detail: o.detail || 'FT', home, away });
const psgOm = (hs, as, o) => game(side('Paris Saint-Germain', hs, { short: 'PSG', abbr: 'PSG', location: 'Paris Saint-Germain' }), side('Marseille', as, { abbr: 'MAR' }), o);
const sel = (event, pick, market = '') => ({ event, pick, market });

test('découpage des matchs', () => {
  assert.deepEqual(splitEvent('PSG - OM'), ['PSG', 'OM']);
  assert.deepEqual(splitEvent('Lille vs Lorient'), ['Lille', 'Lorient']);
  assert.deepEqual(splitEvent('Djokovic N. – Alcaraz C.'), ['Djokovic N.', 'Alcaraz C.']);
  assert.equal(splitEvent('Paris-SG'), null);
});

test('noms français -> noms ESPN', () => {
  assert.equal(nameScore('PSG', side('Paris Saint-Germain', 0, { abbr: 'PSG' })), 1);
  assert.equal(nameScore('OM', side('Marseille', 0)), 1);
  assert.equal(nameScore('Inter Milan', side('Internazionale', 0)), 1);
  assert.equal(nameScore('Angleterre', side('England', 0)), 1);
  assert.equal(nameScore('Man Utd', side('Manchester United', 0)), 1);
  assert.ok(nameScore('Man Utd', side('Manchester City', 0)) < 0.75);
  assert.ok(nameScore('Djokovic N.', side('Novak Djokovic', 0)) >= 0.75);
  assert.ok(nameScore('Montréal', side('Montreal Canadiens', 0, { location: 'Montreal' })) >= 0.75);
});

test('trouver le bon match, même à l\'envers ; refuser un faux match', () => {
  const games = [game(side('Manchester City', 2), side('Liverpool', 1), { id: 'x' }), psgOm(2, 1, { id: 'y' })];
  const m = matchSelection(sel('OM - PSG', 'OM'), games);
  assert.equal(m.game.id, 'y'); assert.equal(m.flip, true);
  assert.equal(matchSelection(sel('Man Utd - Liverpool', '1'), games), null);
  assert.equal(matchSelection(sel('OM - PSG', 'OM'), games, { reject: ['y'] }), null);
});

test('1N2, nul, double chance', () => {
  const g = psgOm(2, 1);
  assert.equal(resolveSelection(sel('PSG - OM', 'PSG', 'Résultat'), g, false).outcome, 'won');
  assert.equal(resolveSelection(sel('PSG - OM', '2', '1N2'), g, false).outcome, 'lost');
  assert.equal(resolveSelection(sel('PSG - OM', 'Match nul', 'Résultat'), psgOm(1, 1), false).outcome, 'won');
  assert.equal(resolveSelection(sel('PSG - OM', 'N2', 'Double chance'), g, false).outcome, 'lost');
  assert.equal(resolveSelection(sel('PSG - OM', 'PSG ou nul', 'Double chance'), psgOm(1, 1), false).outcome, 'won');
  assert.equal(resolveSelection(sel('OM - PSG', 'OM', 'Résultat'), g, true).outcome, 'lost'); // ticket écrit à l'envers
});

test('totaux, les deux marquent, handicap', () => {
  const g = psgOm(2, 1);
  assert.equal(resolveSelection(sel('PSG - OM', 'Plus de 2,5 buts', 'Total'), g, false).outcome, 'won');
  assert.equal(resolveSelection(sel('PSG - OM', 'Moins de 2.5', 'Total'), g, false).outcome, 'lost');
  assert.equal(resolveSelection(sel('PSG - OM', 'Plus de 3', 'Total'), g, false).outcome, 'void');
  assert.equal(resolveSelection(sel('PSG - OM', 'Oui', 'Les deux équipes marquent'), g, false).outcome, 'won');
  assert.equal(resolveSelection(sel('PSG - OM', 'Non', 'Les deux équipes marquent'), g, false).outcome, 'lost');
  assert.equal(resolveSelection(sel('PSG - OM', 'PSG (-1.5)', 'Handicap'), g, false).outcome, 'lost');
  assert.equal(resolveSelection(sel('PSG - OM', 'OM (+1,5)', 'Handicap'), g, false).outcome, 'won');
});

test('ce que Piton laisse à l\'utilisateur', () => {
  const g = psgOm(2, 1);
  assert.equal(resolveSelection(sel('PSG - OM', 'Mbappé', 'Buteur'), g, false).outcome, null);
  assert.equal(resolveSelection(sel('PSG - OM', 'PSG', 'Résultat mi-temps'), g, false).outcome, null);
  assert.equal(resolveSelection(sel('PSG - OM', 'PSG', '1N2'), psgOm(2, 1, { statusName: 'STATUS_FINAL_AET', detail: 'AET' }), false).outcome, null);
  const live = resolveSelection(sel('PSG - OM', 'PSG'), psgOm(1, 0, { state: 'in', completed: false, detail: "63'" }), false);
  assert.equal(live.outcome, null); assert.equal(live.live, true);
  assert.equal(resolveSelection(sel('PSG - OM', 'PSG'), psgOm(0, 0, { completed: false, state: 'post', statusName: 'STATUS_POSTPONED' }), false).postponed, true);
});

test('hockey : prolongation = nul en 1N2, victoire en « vainqueur »', () => {
  const g = { ...game(side('Montreal Canadiens', 3, { winner: true }), side('Toronto Maple Leafs', 2), { sport: 'hockey', statusName: 'STATUS_FINAL', detail: 'Final/OT' }) };
  assert.equal(resolveSelection(sel('Montréal - Toronto', '1', '1N2'), g, false).outcome, 'lost');
  assert.equal(resolveSelection(sel('Montréal - Toronto', 'N', '1N2'), g, false).outcome, 'won');
  assert.equal(resolveSelection(sel('Montréal - Toronto', 'Montréal', 'Vainqueur (prolongations incluses)'), g, false).outcome, 'won');
});

test('tennis : vainqueur du match', () => {
  const g = game(side('Novak Djokovic', null, { winner: true, short: 'N. Djokovic' }), side('Carlos Alcaraz', null), { sport: 'tennis', statusName: 'STATUS_FINAL', detail: 'Final' });
  assert.equal(resolveSelection(sel('Djokovic N. - Alcaraz C.', 'Djokovic N.', 'Vainqueur'), g, false).outcome, 'won');
  assert.equal(resolveSelection(sel('Djokovic N. - Alcaraz C.', 'Alcaraz C.', 'Vainqueur'), g, false).outcome, 'lost');
  assert.equal(resolveSelection(sel('Djokovic N. - Alcaraz C.', 'Plus de 22,5 jeux', 'Total jeux'), g, false).outcome, null);
});

test('proposition pour le ticket entier', () => {
  assert.equal(proposeTicket([{ outcome: 'won' }, { outcome: 'won' }], true).status, 'won');
  assert.equal(proposeTicket([{ outcome: 'won' }, { outcome: null, live: true }, { outcome: 'lost' }], true).status, 'lost');
  assert.equal(proposeTicket([{ outcome: 'won' }, { outcome: null }], true).status, null);
  assert.equal(proposeTicket([{ outcome: 'won' }, { outcome: 'void' }], true).status, 'review');
  assert.equal(proposeTicket([{ outcome: null, postponed: true }], false).status, 'review');
});

test('lecture d\'un tableau ESPN (équipes et tennis)', () => {
  const foot = { leagues: [{ name: 'French Ligue 1' }], events: [{ id: '1', date: 'd', competitions: [{ id: '1', date: 'd', status: { type: { state: 'post', completed: true, name: 'STATUS_FULL_TIME', shortDetail: 'FT' } }, competitors: [{ homeAway: 'home', score: '2', winner: true, team: { displayName: 'Lorient', abbreviation: 'LOR' } }, { homeAway: 'away', score: '0', team: { displayName: 'Lille' } }] }] }] };
  const [g] = parseScoreboard(foot, 'soccer', 'fra.1');
  assert.equal(g.home.score, 2); assert.equal(g.away.names[0], 'Lille'); assert.equal(g.completed, true);
  const tennis = { events: [{ id: 't', groupings: [{ competitions: [{ id: 'm1', status: { type: { state: 'post', completed: true, name: 'STATUS_FINAL' } }, competitors: [{ athlete: { displayName: 'Moise Kouame' }, winner: true, linescores: [{ value: 4 }] }, { athlete: { displayName: 'Pierluigi Basile' }, linescores: [{ value: 2 }] }] }] }] }] };
  const [m] = parseScoreboard(tennis, 'tennis', 'atp');
  assert.equal(m.id, 'm1'); assert.equal(m.home.winner, true);
});

test('compétitions et jours interrogés', () => {
  assert.deepEqual(leaguesFor({ competition: 'Ligue 1 McDonald\'s' }), [['soccer', 'fra.1']]);
  assert.deepEqual(leaguesFor({ competition: 'Top 14' }), [['rugby', '270559']]);
  assert.ok(leaguesFor({ sport: 'Basketball' }).every(([s]) => s === 'basketball'));
  assert.ok(leaguesFor({}).length > 30);
  assert.deepEqual(datesFor({ eventDate: '2026-12-13T20:00:00' }, new Date('2026-12-22')), ['20261212', '20261213']);
});

test('checkTicket de bout en bout avec un faux ESPN', async () => {
  const fake = async (url) => ({ ok: true, json: async () => (url.includes('fra.1') && url.includes('20261213') ? { events: [{ id: '9', date: '2026-12-13T20:00Z', competitions: [{ id: '9', date: '2026-12-13T20:00Z', status: { type: { state: 'post', completed: true, name: 'STATUS_FULL_TIME', shortDetail: 'FT' } }, competitors: [{ homeAway: 'home', score: '2', team: { displayName: 'Lorient' } }, { homeAway: 'away', score: '0', team: { displayName: 'Lille' } }] }] }] } : { events: [] }) });
  const t = { competition: 'Ligue 1', eventDate: '2026-12-13T21:00:00', selections: [sel('Lorient - Lille', '1', '1N2')] };
  const r = await checkTicket(t, { fetchImpl: fake, now: new Date('2026-12-22') });
  assert.equal(r.proposal.status, 'won');
  assert.deepEqual(r.results[0].link, { sport: 'soccer', league: 'fra.1', day: '20261213', id: '9' });
});
