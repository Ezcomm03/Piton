import test from 'node:test';
import assert from 'node:assert/strict';
import { TX, makeTx } from '../js/engine.js';
import { listBookmakers, bookmakerAccount, allAccounts, adjustmentTx, txBookmaker } from '../js/books.js';

const tk = (id, bookmaker, stake, status, ret, bankrollId = 'b') => ({ id, bookmaker, stake, totalOdds: 2, status, settledReturn: ret, bankrollId, selections: [], createdAt: '2026-12-01T10:00:00Z', settledAt: status === 'pending' ? null : '2026-12-01T12:00:00Z' });

function state() {
  return {
    bankrolls: [{ id: 'b', name: 'Noël', bookmakers: ['Winamax'] }, { id: 'c', name: 'Été', bookmakers: ['Winamax', 'Betclic'] }],
    tickets: [
      tk('1', 'Winamax', 10, 'won', 20),            // montante Noël
      tk('2', 'winamax', 5, 'pending', null),        // casse différente : même compte
      tk('3', 'Winamax', 30, 'lost', 0, null),       // pari à côté
      tk('4', 'Betclic', 8, 'won', 12, 'c'),
      tk('5', '', 4, 'lost', 0, null),               // bookmaker oublié
    ],
    transactions: [
      makeTx('b', TX.DEPOSIT, 10),                                  // Noël n'a qu'un bookmaker → Winamax
      makeTx('c', TX.DEPOSIT, 20),                                  // Été en a deux → non précisé
      makeTx('c', TX.DEPOSIT, 15, { bookmaker: 'Betclic' }),
      makeTx(null, TX.DEPOSIT, 50, { bookmaker: 'Winamax' }),        // dépôt hors montante
      makeTx('b', TX.WITHDRAWAL, 6),
      makeTx('b', TX.STAKE, 10, { ticketId: '1' }),                  // mises/règlements : comptés via les tickets
    ],
    books: {},
  };
}

test('liste sans doublon de casse', () => {
  assert.deepEqual(listBookmakers(state()).map((b) => b.name), ['Winamax', 'Betclic']);
});

test('attribution des mouvements', () => {
  const s = state();
  assert.equal(txBookmaker(s.transactions[0], s.bankrolls), 'Winamax');
  assert.equal(txBookmaker(s.transactions[1], s.bankrolls), '');
});

test('solde chez un bookmaker : montantes + paris à côté', () => {
  const a = bookmakerAccount('winamax', state());
  assert.equal(a.deposits, 60); assert.equal(a.withdrawals, 6);
  assert.equal(a.staked, 45); assert.equal(a.returned, 20);
  assert.equal(a.balance, 29);          // 60 − 6 − 45 + 20
  assert.equal(a.inPlay, 5); assert.equal(a.openCount, 1);
  assert.equal(a.montanteTickets, 2); assert.equal(a.outsideTickets, 1);
  assert.equal(a.stats.profit, -20);    // +10 puis −30 (le ticket en cours ne compte pas)
});

test('onglet « Non précisé » et total', () => {
  const { list, total } = allAccounts(state());
  assert.deepEqual(list.map((a) => a.name), ['Winamax', 'Betclic', 'Non précisé']);
  const u = list[2]; assert.equal(u.deposits, 20); assert.equal(u.staked, 4); assert.equal(u.balance, 16);
  assert.equal(total.balance, round(29 + (15 - 8 + 12) + 16));
});
const round = (n) => Math.round(n * 100) / 100;

test('solde réel : écart et ajustement tracé', () => {
  const s = state();
  s.books.winamax = { name: 'Winamax', reported: { amount: 31.5, date: '2026-12-02T00:00:00Z' } };
  const a = bookmakerAccount('winamax', s);
  assert.equal(a.diff, 2.5);
  const adj = adjustmentTx('winamax', 'Winamax', a, 31.5, makeTx);
  assert.equal(adj.type, TX.CORRECTION); assert.equal(adj.amount, 2.5); assert.equal(adj.bankrollId, null); assert.equal(adj.note, 'Ajustement au solde réel');
  s.transactions.push(adj);
  assert.equal(bookmakerAccount('winamax', s).balance, 31.5);
  assert.equal(bookmakerAccount('winamax', s).diff, 0);
  assert.equal(adjustmentTx('winamax', 'Winamax', bookmakerAccount('winamax', s), 31.5, makeTx), null);
});

test('premier relevé = solde de départ', () => {
  const s = { bankrolls: [], tickets: [], transactions: [], books: { unibet: { name: 'Unibet' } } };
  const adj = adjustmentTx('unibet', 'Unibet', bookmakerAccount('unibet', s), 120, makeTx);
  assert.equal(adj.amount, 120); assert.equal(adj.note, 'Solde de départ');
});
