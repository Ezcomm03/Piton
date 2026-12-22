import test from 'node:test';
import assert from 'node:assert/strict';
import { filterTickets, summary, streaks, profitCurve, computeStats, ticketsCSV, transactionsCSV, periodRange, localDay } from '../js/stats.js';
import { TX, makeTx } from '../js/engine.js';
import { nextAction } from '../js/plan.js';

// Dates locales à midi : pas d'effet de fuseau horaire.
const at = (day) => new Date(`${day}T12:00:00`).toISOString();
const T = (id, stake, odds, status, placed, settled, extra = {}) => ({
  id, stake, totalOdds: odds, status, createdAt: at(placed), settledAt: settled ? at(settled) : null,
  settledReturn: status === 'won' ? Math.round(stake * odds * 100) / 100 : status === 'void' ? stake : status === 'lost' ? 0 : extra.ret ?? null,
  selections: [], bookmaker: 'Winamax', sport: 'Football', bankrollId: 'b', ...extra,
});
const tickets = [
  T('a', 10, 2, 'won', '2026-11-01', '2026-11-02'),            // +10
  T('b', 10, 1.5, 'lost', '2026-11-03', '2026-11-03'),         // -10
  T('c', 20, 1.5, 'lost', '2026-11-04', '2026-11-05'),         // -20
  T('d', 10, 3, 'won', '2026-11-28', '2026-12-02', { bookmaker: 'Betclic' }), // +20 (pari de novembre réglé en décembre)
  T('e', 5, 2, 'void', '2026-12-03', '2026-12-03'),            // 0
  T('f', 10, 1.8, 'pending', '2026-12-04', null),
  T('g', 50, 2, 'won', '2026-12-05', '2026-12-05', { bankrollId: null, sport: 'Tennis' }), // pari à côté : +50
];

test('résumé : bénéfice, ROI, réussite ; les tickets en cours ne comptent pas', () => {
  const s = summary(tickets.filter((t) => t.bankrollId));
  assert.equal(s.count, 5); assert.equal(s.pending, 1);
  assert.equal(s.staked, 55); assert.equal(s.returned, 55); assert.equal(s.profit, 0); assert.equal(s.roi, 0);
  assert.equal(s.wins, 2); assert.equal(s.losses, 2); assert.equal(s.voids, 1); assert.equal(s.winRate, 0.5);
});

test('séries : le remboursé ne coupe pas la série', () => {
  const s = streaks([...tickets, T('h', 10, 2, 'won', '2026-12-06', '2026-12-06')]);
  assert.equal(s.longestLoss, 2);
  assert.equal(s.longestWin, 3); // d, (e remboursé), g, h
  assert.deepEqual(s.current, { type: 'W', n: 3 });
});

test('drawdown : plus forte baisse depuis le plus haut', () => {
  const c = profitCurve(tickets.filter((t) => t.bankrollId));
  assert.deepEqual(c.points.map((p) => p.value), [0, 10, 0, -20, 0, 0]);
  assert.equal(c.maxDrawdown.amount, 30);
  assert.equal(localDay(c.maxDrawdown.from), '2026-11-02'); assert.equal(localDay(c.maxDrawdown.to), '2026-11-05');
});

test('filtres : date de règlement par défaut, date du pari en option', () => {
  const f = { period: 'custom', from: '2026-12-01', to: '2026-12-31' };
  assert.deepEqual(filterTickets(tickets, f).map((t) => t.id), ['d', 'e', 'g']);
  assert.deepEqual(filterTickets(tickets, { ...f, dateOn: 'placed' }).map((t) => t.id), ['e', 'f', 'g']);
  assert.deepEqual(filterTickets(tickets, { b: 'none' }).map((t) => t.id), ['g']);
  assert.equal(filterTickets(tickets, { b: 'montantes' }).length, 6);
  assert.deepEqual(filterTickets(tickets, { bm: 'Betclic' }).map((t) => t.id), ['d']);
});

test('périodes rapides', () => {
  const now = new Date('2026-12-22T12:00:00');
  assert.deepEqual(periodRange('7', now), ['2026-12-16', '2026-12-22']);
  assert.deepEqual(periodRange('month', now), ['2026-12-01', '2026-12-22']);
  assert.deepEqual(periodRange('year', now), ['2026-01-01', '2026-12-22']);
  assert.deepEqual(filterTickets(tickets, { period: '30' }, now).map((t) => t.id), ['d', 'e', 'g']); // depuis le 23/11
});

test('stats détaillées : par mois (règlement), bookmaker, sport, extrêmes', () => {
  const s = computeStats(tickets);
  assert.deepEqual(s.byMonth.map((g) => [g.key, g.profit]), [['2026-12', 70], ['2026-11', -20]]);
  assert.equal(s.byBookmaker.find((g) => g.key === 'Betclic').profit, 20);
  assert.equal(s.bySport.find((g) => g.key === 'Tennis').roi, 1);
  assert.equal(s.best.t.id, 'g'); assert.equal(s.worst.t.id, 'c');
});

test('CSV pour Excel : point-virgule, virgule décimale, guillemets', () => {
  const csv = ticketsCSV([T('x', 12.5, 1.85, 'won', '2026-12-01', '2026-12-01', { selections: [{ event: 'PSG - OM', market: '1N2', pick: 'PSG; victoire' }] })], () => 'Noël');
  assert.ok(csv.startsWith('\uFEFFDate du pari;'));
  const row = csv.split('\r\n')[1];
  assert.ok(row.includes(';Noël;Winamax;Football;'));
  assert.ok(row.includes(';Simple;12,5;1,85;Gagné;23,13;10,63;'));
  assert.ok(csv.includes('"PSG - OM - 1N2 - PSG; victoire"'));
  const tx = transactionsCSV([makeTx('b', TX.WITHDRAWAL, 10.5)], () => 'Noël');
  assert.ok(tx.split('\r\n')[1].includes(';Noël;Retrait;-10,5;'));
});

test('montante avec plusieurs tickets en cours : tout est additionné', () => {
  const b = { id: 'b', mode: 'full', goal: 2000 };
  const txs = [makeTx('b', TX.DEPOSIT, 30), makeTx('b', TX.STAKE, 10, { ticketId: 'p1' }), makeTx('b', TX.STAKE, 5, { ticketId: 'p2' })];
  const tks = [
    { id: 'p1', bankrollId: 'b', stake: 10, totalOdds: 2, status: 'pending', createdAt: at('2026-12-01'), selections: [] },
    { id: 'p2', bankrollId: 'b', stake: 5, totalOdds: 3, status: 'pending', createdAt: at('2026-12-02'), selections: [] },
  ];
  const a = nextAction(b, txs, tks);
  assert.equal(a.kind, 'open'); assert.equal(a.count, 2); assert.equal(a.stake, 15); assert.equal(a.potential, 35);
  assert.deepEqual(a.tickets.map((t) => t.id), ['p1', 'p2']);
});
