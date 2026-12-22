import test from 'node:test';
import assert from 'node:assert/strict';
import { TX, makeTx, settleTicketTxs } from '../js/engine.js';
import { floorStep, autoSplit, nextAction, projectToGoal, dashboardStats, palierHistory } from '../js/plan.js';

let clock = Date.parse('2026-12-01T10:00:00Z');
const now = () => new Date((clock += 60000)).toISOString();

function world(mode = 'full', plan = {}) {
  const b = { id: 'b', name: 'Noël', goal: 2000, mode, plan: { targetOdds: 1.5, securePct: 50, roundStep: 1, ...plan } };
  const S = { tickets: [], transactions: [makeTx('b', TX.DEPOSIT, 10, { date: now() })] };
  const play = (stake, odds, status, ret) => {
    const t = { id: `t${S.tickets.length}`, bankrollId: 'b', stake, totalOdds: odds, status: 'pending', selections: [], createdAt: now() };
    S.tickets.push(t); S.transactions.push(makeTx('b', TX.STAKE, stake, { ticketId: t.id, date: now() }));
    if (status) {
      const d = now();
      S.transactions.push(...settleTicketTxs(t, status, S.transactions, ret).map((x) => ({ ...x, date: d })));
      t.status = status; t.settledAt = d; t.settledReturn = status === 'won' ? Math.round(stake * odds * 100) / 100 : status === 'lost' ? 0 : stake;
    }
    return t;
  };
  const withdraw = (a) => S.transactions.push(makeTx('b', TX.WITHDRAWAL, a, { date: now() }));
  const next = () => nextAction(b, S.transactions, S.tickets);
  return { b, S, play, withdraw, next };
}

test('arrondi vers le bas au pas', () => {
  assert.equal(floorStep(20.59, 1), 20); assert.equal(floorStep(20.59, 5), 20); assert.equal(floorStep(20.59, 0.5), 20.5); assert.equal(floorStep(20, 1), 20);
});

test('exemple : palier gagné à 25,65 € -> retirer 5,65 €, rejouer 20 €', () => {
  const r = autoSplit(25.65, 15.54, { securePct: 50, roundStep: 1 });
  assert.equal(r.stake, 20); assert.equal(r.withdraw, 5.65);
});

test('Full Auto : départ, gain, retrait à faire, puis prêt à jouer', () => {
  const { play, withdraw, next } = world();
  let a = next();
  assert.equal(a.kind, 'ready'); assert.equal(a.step, 1); assert.equal(a.stake, 10);
  play(10, 1.5, 'won'); // 15 € dispo, gain 5 -> sécuriser 2,50 -> garder 12,50 -> arrondi 12
  a = next();
  assert.equal(a.kind, 'withdraw'); assert.equal(a.step, 2); assert.equal(a.stake, 12); assert.equal(a.withdraw, 3);
  withdraw(3);
  a = next();
  assert.equal(a.kind, 'ready'); assert.equal(a.stake, 12); assert.equal(a.withdraw, 0);
});

test('ticket en cours : on affiche le palier en jeu', () => {
  const { play, next } = world();
  play(10, 1.8);
  const a = next();
  assert.equal(a.kind, 'open'); assert.equal(a.potential, 18);
});

test('perte : montante perdue, rien à rejouer', () => {
  const { play, next } = world();
  play(10, 1.5, 'lost');
  const a = next();
  assert.equal(a.kind, 'lost'); assert.equal(a.step, 1);
});

test('Manuel : utilise la mise écrite pour le palier', () => {
  const { play, next } = world('semi', { manualStakes: [10, 12, 15] });
  assert.equal(next().stake, 10);
  play(10, 1.6, 'won'); // 16 € dispo, palier 2 prévu 12 -> retirer 4
  const a = next();
  assert.equal(a.step, 2); assert.equal(a.stake, 12); assert.equal(a.withdraw, 4);
});

test('Manuel sans mise prévue : demande de compléter le plan', () => {
  const { next } = world('semi', { manualStakes: [] });
  assert.equal(next().kind, 'no_plan');
});

test('projection vers l\'objectif : nombre de paliers et probabilité honnête', () => {
  const { b, S } = world();
  const p = projectToGoal(b, S.transactions, S.tickets, 10);
  assert.ok(p.reachable);
  assert.ok(p.paliers > 5 && p.paliers < 60);
  assert.equal(p.rows[0].stake, 10);
  assert.ok(p.rows.at(-1).secured >= 2000);
  assert.ok(p.probability < 0.05); // tout gagner d'affilée est très improbable
});

test('tableau de bord : seulement les paris de la montante', () => {
  const { b, S, play, withdraw } = world();
  play(10, 1.5, 'won'); withdraw(3); play(12, 1.5, 'lost');
  S.tickets.push({ id: 'autre', bankrollId: null, stake: 50, totalOdds: 3, status: 'won', settledReturn: 150 }); // pari à côté
  const d = dashboardStats(b, S.transactions, S.tickets);
  assert.equal(d.bets, 2); assert.equal(d.won, 1); assert.equal(d.lost, 1);
  assert.equal(d.totalStaked, 22); assert.equal(d.totalReturned, 15);
  assert.equal(d.secured, 3); assert.equal(d.bestPalier, 1); assert.equal(d.runs, 1);
  const h = palierHistory(b, S.transactions, S.tickets);
  assert.equal(h[0].withdrawn, 3); assert.equal(h[1].palier, 2);
});
