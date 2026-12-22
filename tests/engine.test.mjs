// Tests du moteur comptable : node --test tests/
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TX, computeBankroll, makeTx, makeTransfer, settleTicketTxs, reverseTicketTxs, restakeTxs,
  findDuplicate, riskSignal, withdrawalSuggestion, simulateWithdrawal, currentStep, totalOdds, potentialReturn,
} from '../js/engine.js';

function world() {
  const noel = { id: 'noel', name: 'Bankroll Noël', goal: 2000, mode: 'full', rules: { maxStakePct: 100, maxExposurePct: 100 } };
  const fev = { id: 'fev', name: 'Bankroll Février', goal: 500, mode: 'semi', rules: { maxStakePct: 20, maxExposurePct: 40, withdrawThreshold: 100, withdrawAmount: 50 } };
  const S = { bankrolls: [noel, fev], tickets: [], transactions: [] };
  S.transactions.push(makeTx('noel', TX.DEPOSIT, 10), makeTx('fev', TX.DEPOSIT, 100));
  const add = (bankrollId, stake, odds, extra = {}) => {
    const t = { id: `t${S.tickets.length}`, bankrollId, stake, totalOdds: odds, status: 'pending', selections: [], ...extra };
    S.tickets.push(t); S.transactions.push(makeTx(bankrollId, TX.STAKE, stake, { ticketId: t.id }));
    return t;
  };
  const settle = (t, status, cash) => {
    S.transactions.push(...settleTicketTxs(t, status, S.transactions, cash));
    t.status = status; t.settledAt = new Date(Date.now() + S.transactions.length).toISOString();
  };
  const st = (b) => computeBankroll(b, S.transactions, S.tickets);
  return { S, noel, fev, add, settle, st };
}

test('deux bankrolls ne se mélangent pas', () => {
  const { noel, fev, add, st } = world();
  add('noel', 10, 1.5);
  assert.equal(st(noel).available, 0);
  assert.equal(st(noel).exposed, 10);
  assert.equal(st(fev).available, 100);
  assert.equal(st(fev).exposed, 0);
});

test('gagné : retour ajouté, retours potentiels jamais comptés avant', () => {
  const { noel, add, settle, st } = world();
  const t = add('noel', 10, 1.5);
  assert.equal(st(noel).potentialReturns, 15);
  assert.equal(st(noel).bookmakerBalance, 10); // pas 15
  settle(t, 'won');
  const s = st(noel);
  assert.equal(s.available, 15); assert.equal(s.exposed, 0); assert.equal(s.settledPnl, 5); assert.equal(s.netProfit, 5);
});

test('perdu : mise perdue, capital recalculé', () => {
  const { fev, add, settle, st } = world();
  const t = add('fev', 22.5, 1.5);
  settle(t, 'lost');
  const s = st(fev);
  assert.equal(s.available, 77.5); assert.equal(s.settledPnl, -22.5); assert.equal(s.netProfit, -22.5);
});

test('remboursé : mise rendue, résultat nul', () => {
  const { fev, add, settle, st } = world();
  const t = add('fev', 20, 2);
  settle(t, 'void');
  assert.equal(st(fev).available, 100); assert.equal(st(fev).settledPnl, 0);
});

test('à vérifier : rien n\'est compté, la mise reste engagée', () => {
  const { fev, add, settle, st } = world();
  const t = add('fev', 20, 2);
  settle(t, 'review');
  const s = st(fev);
  assert.equal(s.available, 80); assert.equal(s.exposed, 20); assert.equal(s.settlements, 0); assert.equal(s.reviewCount, 1);
});

test('changer un résultat annule proprement le règlement précédent', () => {
  const { fev, add, settle, st } = world();
  const t = add('fev', 20, 2);
  settle(t, 'won'); assert.equal(st(fev).available, 120);
  settle(t, 'lost'); assert.equal(st(fev).available, 80); assert.equal(st(fev).settledPnl, -20);
  settle(t, 'pending'); assert.equal(st(fev).available, 80); assert.equal(st(fev).exposed, 20);
});

test('cash-out : montant saisi', () => {
  const { fev, add, settle, st } = world();
  const t = add('fev', 20, 3);
  settle(t, 'cashout', 35);
  assert.equal(st(fev).available, 115); assert.equal(st(fev).settledPnl, 15);
});

test('un retrait ne crée aucun gain', () => {
  const { S, fev, add, settle, st } = world();
  const t = add('fev', 50, 3); settle(t, 'won'); // 50 + 150 = 200 dispo
  const before = st(fev);
  S.transactions.push(makeTx('fev', TX.WITHDRAWAL, 80));
  const after = st(fev);
  assert.equal(after.available, before.available - 80);
  assert.equal(after.secured, 80);
  assert.equal(after.netProfit, before.netProfit); // inchangé
  assert.equal(after.settledPnl, before.settledPnl);
});

test('un transfert n\'est ni un gain ni un dépôt, et n\'est compté qu\'une fois', () => {
  const { S, noel, fev, st } = world();
  S.transactions.push(...makeTransfer('fev', 'noel', 30));
  assert.equal(st(fev).available, 70); assert.equal(st(noel).available, 40);
  assert.equal(st(fev).deposits, 100); assert.equal(st(noel).deposits, 10);
  assert.equal(st(fev).netProfit, 0); assert.equal(st(noel).netProfit, 0);
  assert.equal(st(fev).available + st(noel).available, 110); // total conservé
});

test('progression objectif calculée sur les sommes retirées', () => {
  const { S, noel, st } = world();
  S.transactions.push(makeTx('noel', TX.CORRECTION, 990, { note: 'test' }));
  S.transactions.push(makeTx('noel', TX.WITHDRAWAL, 500));
  assert.equal(st(noel).progress, 0.25);
  noel.goalBasis = 'withdrawn_profit';
  assert.equal(st(noel).progressValue, 490);
});

test('combiné : cote = produit des sélections', () => {
  const t = { stake: 10, selections: [{ odds: 1.5 }, { odds: 2 }, { odds: 1.2 }] };
  assert.equal(totalOdds(t), 3.6); assert.equal(potentialReturn(t), 36);
});

test('palier : +1 par gain, retour à 1 après une perte, remboursé neutre', () => {
  const mk = (status, i) => ({ status, settledAt: `2026-01-0${i}` });
  assert.equal(currentStep([mk('won', 1), mk('won', 2)]), 3);
  assert.equal(currentStep([mk('won', 1), mk('lost', 2)]), 1);
  assert.equal(currentStep([mk('won', 1), mk('void', 2)]), 2);
});

test('doublons : image, référence, puis caractéristiques', () => {
  const existing = [{ id: 'a', imageHash: 'h1', ref: 'WX-123456', bookmaker: 'Winamax', stake: 10, totalOdds: 1.8, selections: [{ event: 'PSG - OM', pick: 'PSG' }] }];
  assert.match(findDuplicate({ id: 'b', imageHash: 'h1' }, existing).reason, /capture/);
  assert.match(findDuplicate({ id: 'b', ref: 'wx-123456', bookmaker: 'winamax' }, existing).reason, /référence/);
  assert.match(findDuplicate({ id: 'b', bookmaker: 'Winamax', stake: 10, totalOdds: 1.8, selections: [{ event: 'PSG - OM', pick: 'PSG' }] }, existing).reason, /mise/);
  assert.equal(findDuplicate({ id: 'b', bookmaker: 'Winamax', stake: 12, totalOdds: 1.8, selections: [] }, existing), null);
});

test('suppression d\'un ticket : écritures inverses, soldes revenus à l\'état initial', () => {
  const { S, fev, add, settle, st } = world();
  const t = add('fev', 20, 2); settle(t, 'won');
  S.transactions.push(...reverseTicketTxs(t, S.transactions));
  S.tickets = S.tickets.filter((x) => x.id !== t.id);
  assert.equal(st(fev).available, 100); assert.equal(st(fev).netProfit, 0);
});

test('correction de mise : delta tracé', () => {
  const { S, fev, add, st } = world();
  const t = add('fev', 20, 2);
  S.transactions.push(...restakeTxs(t, 25, S.transactions)); t.stake = 25;
  assert.equal(st(fev).available, 75); assert.equal(st(fev).exposed, 25);
});

test('signaux de risque selon les limites de l\'utilisateur', () => {
  const { fev, st } = world();
  assert.equal(riskSignal(fev, st(fev), 10).level, 'green');
  assert.equal(riskSignal(fev, st(fev), 30).level, 'red'); // > 20 %
  assert.equal(riskSignal(fev, st(fev), 10, { dataComplete: false }).level, 'blue');
  assert.equal(riskSignal(fev, st(fev), 150).level, 'red'); // > disponible
});

test('suggestion de retrait et simulation, sans rien modifier', () => {
  const { S, fev, st } = world();
  assert.equal(withdrawalSuggestion(fev, st(fev)).amount, 50);
  const n = S.transactions.length;
  const sim = simulateWithdrawal(fev, st(fev), 50);
  assert.equal(sim.availableAfter, 50); assert.equal(sim.securedAfter, 50); assert.equal(S.transactions.length, n);
  assert.equal(simulateWithdrawal(fev, st(fev), 500).valid, false);
});

test('arrondis : pas de dérive flottante', () => {
  const { S, fev, st } = world();
  for (let i = 0; i < 10; i++) S.transactions.push(makeTx('fev', TX.CORRECTION, 0.1));
  assert.equal(st(fev).available, 101);
});
