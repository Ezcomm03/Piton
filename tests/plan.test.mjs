import test from 'node:test';
import assert from 'node:assert/strict';
import { TX, makeTx, settleTicketTxs } from '../js/engine.js';
import { floorStep, relayDecision, nextAction, projectToGoal, dashboardStats, palierHistory } from '../js/plan.js';

let clock = Date.parse('2026-12-01T10:00:00Z');
const now = () => new Date((clock += 60000)).toISOString();

function world(mode = 'full', capital = 10, goal = 2000) {
  const b = { id: 'b', name: 'Noël', goal, mode, plan: { targetOdds: 1.5 } };
  const S = { tickets: [], transactions: [makeTx('b', TX.DEPOSIT, capital, { date: now() })] };
  const play = (stake, odds, status) => {
    const t = { id: `t${S.tickets.length}`, bankrollId: 'b', stake, totalOdds: odds, status: 'pending', selections: [], createdAt: now() };
    S.tickets.push(t); S.transactions.push(makeTx('b', TX.STAKE, stake, { ticketId: t.id, date: now() }));
    if (status) {
      const d = now();
      S.transactions.push(...settleTicketTxs(t, status, S.transactions).map((x) => ({ ...x, date: d })));
      t.status = status; t.settledAt = d; t.settledReturn = status === 'won' ? Math.round(stake * odds * 100) / 100 : status === 'lost' ? 0 : stake;
    }
    return t;
  };
  const withdraw = (a) => S.transactions.push(makeTx('b', TX.WITHDRAWAL, a, { date: now() }));
  const deposit = (a) => S.transactions.push(makeTx('b', TX.DEPOSIT, a, { date: now() }));
  const next = () => nextAction(b, S.transactions, S.tickets);
  return { b, S, play, withdraw, deposit, next };
}

test('arrondi vers le bas à l\'euro', () => {
  assert.equal(floorStep(20.59), 20); assert.equal(floorStep(20), 20); assert.equal(floorStep(12.5), 12);
});

test('pas de relais tant que la cagnotte n\'a pas doublé : on rejoue tout', () => {
  const d = relayDecision(15, 10, 10);
  assert.equal(d.relay, false); assert.equal(d.stake, 15); assert.equal(d.withdraw, 0); assert.equal(d.nextRelayAt, 20);
});

test('premier relais : on récupère d\'abord son argent de départ', () => {
  const d = relayDecision(22.5, 10, 10);
  assert.equal(d.relay, true); assert.equal(d.reason, 'recover');
  assert.equal(d.withdraw, 10.5); assert.equal(d.stake, 12); // 10 € récupérés + centimes
});

test('relais suivants : la moitié du gain depuis le dernier relais', () => {
  const d = relayDecision(27, 12, 0); // gain 15 depuis le relais -> 7,50 de côté
  assert.equal(d.reason, 'secure'); assert.equal(d.stake, 19); assert.equal(d.withdraw, 8);
});

test('fin d\'objectif : retirer exactement ce qui manque', () => {
  const d = relayDecision(300, 200, 0, 120);
  assert.equal(d.reason, 'goal'); assert.equal(d.withdraw, 120); assert.equal(d.stake, 180);
});

test('parcours Full Auto : rien à retirer aux paliers 1-2, relais au palier 3', () => {
  const { play, withdraw, next } = world();
  let a = next(); assert.equal(a.kind, 'ready'); assert.equal(a.stake, 10); assert.equal(a.nextRelayAt, 20);
  play(10, 1.5, 'won');                      // 15 €
  a = next(); assert.equal(a.kind, 'ready'); assert.equal(a.stake, 15); assert.equal(a.step, 2);
  play(15, 1.5, 'won');                      // 22,50 € -> relais
  a = next(); assert.equal(a.kind, 'withdraw'); assert.equal(a.reason, 'recover');
  assert.equal(a.withdraw, 10.5); assert.equal(a.stake, 12); assert.equal(a.step, 3);
  withdraw(10.5);
  a = next(); assert.equal(a.kind, 'ready'); assert.equal(a.stake, 12); assert.equal(a.nextRelayAt, 24);
});

test('ticket en cours et montante perdue', () => {
  const { play, next } = world();
  play(10, 1.8);
  assert.equal(next().kind, 'open');
  const w = world(); w.play(10, 1.5, 'lost');
  assert.equal(w.next().kind, 'lost');
});

test('relance après une perte : on doit récupérer tout l\'argent mis', () => {
  const { play, deposit, next } = world();
  play(10, 1.5, 'lost'); deposit(10);       // 20 € sortis de la poche au total
  play(10, 2, 'won');                         // 20 € : relais, base 10, à récupérer 20 -> limité au gain
  const a = next();
  assert.equal(a.kind, 'withdraw'); assert.equal(a.reason, 'recover'); assert.equal(a.withdraw, 10); assert.equal(a.stake, 10);
});

test('Manuel : Piton ne donne aucune consigne de retrait', () => {
  const { play, next } = world('semi');
  play(10, 3, 'won');
  const a = next();
  assert.equal(a.kind, 'free'); assert.equal(a.withdraw, 0); assert.equal(a.available, 30);
});

test('projection vers 2 000 € : nombre de paliers, relais espacés, probabilité honnête', () => {
  const { b, S } = world();
  const p = projectToGoal(b, S.transactions, S.tickets);
  assert.ok(p.reachable);
  assert.ok(p.paliers > 5 && p.paliers < 80);
  const relays = p.rows.filter((r) => r.relay).length;
  assert.ok(relays < p.paliers / 1.5, 'les relais ne tombent pas à chaque palier');
  assert.ok(p.rows.at(-1).secured >= 2000);
  assert.ok(p.probability < 0.01);
});

test('tableau de bord : seulement les paris de la montante', () => {
  const { b, S, play, withdraw } = world();
  play(10, 1.5, 'won'); play(15, 1.5, 'won'); withdraw(10.5); play(12, 1.5, 'lost');
  S.tickets.push({ id: 'autre', bankrollId: null, stake: 50, totalOdds: 3, status: 'won', settledReturn: 150 });
  const d = dashboardStats(b, S.transactions, S.tickets);
  assert.equal(d.bets, 3); assert.equal(d.won, 2); assert.equal(d.lost, 1);
  assert.equal(d.totalStaked, 37); assert.equal(d.totalReturned, 37.5);
  assert.equal(d.secured, 10.5); assert.equal(d.bestPalier, 2);
  assert.equal(d.netProfit, 0.5); // 10,50 retirés - 10 mis
  const h = palierHistory(b, S.transactions, S.tickets);
  assert.equal(h[1].withdrawn, 10.5); assert.equal(h[2].palier, 3);
});

test('Manuel : Piton suggère le retrait et la projection va jusqu\'à l\'objectif', () => {
  const b = { id: 'm', mode: 'semi', goal: 100, initial: 10, plan: { targetOdds: 2 } };
  const txs = [{ id: 'd', bankrollId: 'm', type: 'deposit', amount: 10, date: '2026-01-01T00:00:00Z' }];
  const a = nextAction(b, txs, []);
  assert.equal(a.kind, 'free'); assert.equal(a.stake, 10);
  assert.equal(a.suggest.relay, false); assert.equal(a.suggest.nextRelayAt, 20);
  const p = projectToGoal(b, txs, []);
  assert.ok(p.rows.length > 0); assert.equal(p.reachable, true);
  const won = [...txs, { id: 's', bankrollId: 'm', type: 'stake', amount: 10, ticketId: 't', date: '2026-01-02T00:00:00Z' }, { id: 'r', bankrollId: 'm', type: 'settlement', amount: 20, ticketId: 't', date: '2026-01-03T00:00:00Z' }];
  const tks = [{ id: 't', bankrollId: 'm', status: 'won', stake: 10, totalOdds: 2, settledReturn: 20, createdAt: '2026-01-02T00:00:00Z', settledAt: '2026-01-03T00:00:00Z' }];
  const a2 = nextAction(b, won, tks);
  assert.equal(a2.kind, 'free'); assert.equal(a2.suggest.relay, true); assert.equal(a2.suggest.withdraw, 10);
});
