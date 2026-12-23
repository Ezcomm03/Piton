// Piton — comptes par bookmaker. Pur, testable.
// Le solde chez un bookmaker = dépôts − retraits + ajustements − mises + retours des tickets réglés.
// Il compte TOUS les tickets de ce bookmaker : ceux des montantes et les paris à côté.
import { TX, round2, isSettled, computeBankroll } from './engine.js';
import { summary } from './stats.js';

export const bmKey = (name) => String(name || '').trim().toLowerCase();
export const UNKNOWN = '';

/**
 * Bookmaker d'une montante : celui indiqué s'il n'y en a qu'un,
 * sinon celui de tous ses tickets s'ils sont tous chez le même.
 */
export function montanteBookmaker(b, tickets = []) {
  if (!b) return UNKNOWN;
  if ((b.bookmakers || []).length === 1) return b.bookmakers[0];
  const names = [...new Set(tickets.filter((t) => t.bankrollId === b.id && t.bookmaker).map((t) => bmKey(t.bookmaker)))];
  if (names.length === 1) return tickets.find((t) => t.bankrollId === b.id && bmKey(t.bookmaker) === names[0]).bookmaker;
  return UNKNOWN;
}

/** Bookmaker d'un mouvement d'argent : celui noté dessus, sinon celui de sa montante. */
export function txBookmaker(tx, bankrolls, tickets = []) {
  if (tx.bookmaker) return tx.bookmaker;
  return montanteBookmaker(bankrolls.find((x) => x.id === tx.bankrollId), tickets);
}

const MONEY_TYPES = [TX.DEPOSIT, TX.WITHDRAWAL, TX.CORRECTION];

/** Liste des bookmakers connus (sans doublon de casse), dans l'ordre d'apparition. */
export function listBookmakers(state) {
  const seen = new Map();
  const add = (n) => { const k = bmKey(n); if (k && !seen.has(k)) seen.set(k, String(n).trim()); };
  Object.values(state.books || {}).forEach((x) => add(x.name));
  (state.bankrolls || []).forEach((b) => (b.bookmakers || []).forEach(add));
  (state.tickets || []).forEach((t) => add(t.bookmaker));
  (state.transactions || []).forEach((t) => add(t.bookmaker));
  return [...seen.entries()].map(([key, name]) => ({ key, name }));
}

/** Compte d'un bookmaker (key = bmKey du nom, '' = non précisé). */
export function bookmakerAccount(key, state) {
  const tickets = (state.tickets || []).filter((t) => bmKey(t.bookmaker) === key);
  const moves = (state.transactions || []).filter((t) => MONEY_TYPES.includes(t.type) && bmKey(txBookmaker(t, state.bankrolls || [], state.tickets || [])) === key);
  const total = (type) => round2(moves.filter((t) => t.type === type).reduce((s, t) => s + t.amount, 0));
  const deposits = total(TX.DEPOSIT); const withdrawals = total(TX.WITHDRAWAL); const adjustments = total(TX.CORRECTION);
  const staked = round2(tickets.reduce((s, t) => s + Number(t.stake || 0), 0));
  const returned = round2(tickets.filter((t) => isSettled(t.status)).reduce((s, t) => s + Number(t.settledReturn || 0), 0));
  const open = tickets.filter((t) => !isSettled(t.status));
  const balance = round2(deposits - withdrawals + adjustments - staked + returned);
  const reported = (state.books || {})[key]?.reported || null;
  // Part de ce solde qui appartient à tes montantes (leur disponible, hors mises en cours).
  const montantes = (state.bankrolls || []).filter((b) => b.status !== 'archived' && bmKey(montanteBookmaker(b, state.tickets || [])) === key)
    .map((b) => { const st = computeBankroll(b, state.transactions || [], state.tickets || []); return { id: b.id, name: b.name, available: round2(st.available), exposed: round2(st.exposed) }; })
    .filter((m) => m.available > 0.004 || m.exposed > 0.004);
  const inMontantes = round2(montantes.reduce((s, m) => s + m.available, 0));
  return {
    key, deposits, withdrawals, adjustments, staked, returned, balance, montantes, inMontantes, outside: round2(balance - inMontantes),
    inPlay: round2(open.reduce((s, t) => s + Number(t.stake || 0), 0)), openCount: open.length,
    reported, diff: reported ? round2(reported.amount - balance) : null,
    tickets, moves, stats: summary(tickets),
    montanteTickets: tickets.filter((t) => t.bankrollId).length, outsideTickets: tickets.filter((t) => !t.bankrollId).length,
  };
}

/** Tous les comptes + le total. Le groupe « non précisé » n'apparaît que s'il contient quelque chose. */
export function allAccounts(state) {
  const list = listBookmakers(state).map((b) => ({ ...b, ...bookmakerAccount(b.key, state) }));
  const unknown = bookmakerAccount(UNKNOWN, state);
  if (unknown.tickets.length || unknown.moves.length) list.push({ name: 'Non précisé', ...unknown });
  const sum = (k) => round2(list.reduce((s, a) => s + a[k], 0));
  return { list, total: { balance: sum('balance'), inPlay: sum('inPlay'), deposits: sum('deposits'), withdrawals: sum('withdrawals'), profit: round2(list.reduce((s, a) => s + a.stats.profit, 0)) } };
}

/** Mouvement qui aligne le solde calculé sur le solde réel (écart tracé, jamais effacé). */
export function adjustmentTx(key, name, account, realAmount, makeTx) {
  const diff = round2(realAmount - account.balance);
  if (!diff) return null;
  return makeTx(null, TX.CORRECTION, diff, { bookmaker: name, note: account.moves.length || account.tickets.length ? 'Ajustement au solde réel' : 'Solde de départ' });
}
