// Piton — filtres de l'historique, statistiques et export CSV. Pur, testable.
import { round2, isSettled, totalOdds } from './engine.js';

const pad2 = (n) => String(n).padStart(2, '0');
/** Jour local (AAAA-MM-JJ) d'une date ISO : les filtres suivent le calendrier du téléphone. */
export const localDay = (iso) => { if (!iso) return ''; const d = new Date(iso); return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`; };
export const settledDate = (t) => (isSettled(t.status) ? t.settledAt || t.createdAt || '' : '');

/** Bornes [from, to] (jours locaux, inclus) d'une période rapide. */
export function periodRange(period, now = new Date()) {
  const d = (x) => localDay(x.toISOString());
  const back = (days) => { const x = new Date(now); x.setDate(x.getDate() - days + 1); return x; };
  switch (period) {
    case '7': return [d(back(7)), d(now)];
    case '30': return [d(back(30)), d(now)];
    case 'month': return [`${now.getFullYear()}-${pad2(now.getMonth() + 1)}-01`, d(now)];
    case 'year': return [`${now.getFullYear()}-01-01`, d(now)];
    default: return ['', ''];
  }
}

/**
 * Filtre de l'historique.
 * f.b : '' (tout) | 'montantes' | 'none' (hors montante) | id de bankroll
 * f.dateOn : 'settled' (date de règlement, par défaut) | 'placed' (date du pari)
 * f.period : '' | '7' | '30' | 'month' | 'year' | 'custom' (alors f.from / f.to)
 */
export function filterTickets(tickets, f = {}, now = new Date()) {
  const [from, to] = f.period && f.period !== 'custom' ? periodRange(f.period, now) : [f.from || '', f.to || ''];
  return tickets.filter((t) => {
    if (f.b === 'none' ? t.bankrollId : f.b === 'montantes' ? !t.bankrollId : f.b && t.bankrollId !== f.b) return false;
    if (f.bm && t.bookmaker !== f.bm) return false;
    if (f.sport && t.sport !== f.sport) return false;
    if (f.status && t.status !== f.status) return false;
    if (from || to) {
      const day = localDay(f.dateOn === 'placed' ? t.createdAt : settledDate(t));
      if (!day || (from && day < from) || (to && day > to)) return false;
    }
    return true;
  });
}

export const ticketProfit = (t) => (isSettled(t.status) ? round2(Number(t.settledReturn || 0) - Number(t.stake || 0)) : 0);
/** Issue d'un ticket réglé pour les taux et les séries : W, L, ou null (remboursé / cash-out à l'équilibre). */
export function outcome(t) {
  if (t.status === 'won') return 'W';
  if (t.status === 'lost') return 'L';
  if (t.status === 'cashout') { const p = ticketProfit(t); return p > 0 ? 'W' : p < 0 ? 'L' : null; }
  return null;
}
const bySettle = (a, b) => settledDate(a).localeCompare(settledDate(b));
const sum = (l, f) => round2(l.reduce((a, x) => a + f(x), 0));

/** Résumé d'une liste de tickets : seuls les tickets réglés comptent dans l'argent. */
export function summary(list) {
  const settled = list.filter((t) => isSettled(t.status));
  const staked = sum(settled, (t) => Number(t.stake || 0));
  const returned = sum(settled, (t) => Number(t.settledReturn || 0));
  const wins = settled.filter((t) => outcome(t) === 'W').length;
  const losses = settled.filter((t) => outcome(t) === 'L').length;
  const odds = settled.map(totalOdds).filter((o) => o > 1);
  return {
    count: settled.length, pending: list.length - settled.length, staked, returned,
    profit: round2(returned - staked), roi: staked > 0 ? (returned - staked) / staked : null,
    wins, losses, voids: settled.length - wins - losses,
    winRate: wins + losses ? wins / (wins + losses) : null,
    avgOdds: odds.length ? round2(odds.reduce((a, o) => a + o, 0) / odds.length) : 0,
  };
}

/** Séries de victoires / défaites, dans l'ordre de règlement (les remboursés ne coupent pas une série). */
export function streaks(list) {
  const seq = list.filter((t) => isSettled(t.status)).sort(bySettle).map(outcome).filter(Boolean);
  let bestW = 0; let bestL = 0; let n = 0; let last = null;
  for (const o of seq) {
    n = o === last ? n + 1 : 1; last = o;
    if (o === 'W') bestW = Math.max(bestW, n); else bestL = Math.max(bestL, n);
  }
  return { longestWin: bestW, longestLoss: bestL, current: last ? { type: last, n } : null };
}

/** Courbe du bénéfice cumulé et plus forte baisse depuis un sommet (drawdown max). */
export function profitCurve(list) {
  const settled = list.filter((t) => isSettled(t.status)).sort(bySettle);
  let cum = 0; let peak = 0; let peakDate = ''; let dd = { amount: 0, from: '', to: '' };
  const points = [{ date: settled[0] ? settledDate(settled[0]) : '', value: 0 }];
  for (const t of settled) {
    cum = round2(cum + ticketProfit(t));
    const date = settledDate(t);
    points.push({ date, value: cum });
    if (cum > peak) { peak = cum; peakDate = date; }
    if (round2(peak - cum) > dd.amount) dd = { amount: round2(peak - cum), from: peakDate, to: date };
  }
  return { points, maxDrawdown: dd, peak };
}

function groupBy(list, keyFn) {
  const m = new Map();
  for (const t of list) { const k = keyFn(t) || 'Non renseigné'; if (!m.has(k)) m.set(k, []); m.get(k).push(t); }
  return [...m.entries()].map(([key, l]) => ({ key, ...summary(l) })).filter((g) => g.count > 0);
}
export const oddsBand = (o) => (!(o > 1) ? '—' : o < 1.5 ? 'moins de 1,50' : o < 2 ? '1,50 à 1,99' : o < 3 ? '2,00 à 2,99' : '3,00 et plus');

/** Toutes les statistiques d'une liste de tickets (déjà filtrée). */
export function computeStats(list) {
  const settled = list.filter((t) => isSettled(t.status));
  const sorted = (g) => g.sort((a, b) => b.staked - a.staked);
  const profits = settled.map((t) => ({ t, p: ticketProfit(t) })).sort((a, b) => b.p - a.p);
  return {
    ...summary(list),
    streaks: streaks(list),
    curve: profitCurve(list),
    byMonth: groupBy(settled, (t) => settledDate(t) && localDay(settledDate(t)).slice(0, 7)).sort((a, b) => b.key.localeCompare(a.key)),
    byBookmaker: sorted(groupBy(settled, (t) => t.bookmaker)),
    bySport: sorted(groupBy(settled, (t) => t.sport)),
    byType: sorted(groupBy(settled, (t) => ((t.selections || []).length > 1 || t.type === 'combo' ? 'Combiné' : 'Simple'))),
    byOdds: groupBy(settled, (t) => oddsBand(totalOdds(t))).sort((a, b) => a.key.localeCompare(b.key, 'fr', { numeric: true })),
    best: profits[0] && profits[0].p > 0 ? profits[0] : null,
    worst: profits.length && profits[profits.length - 1].p < 0 ? profits[profits.length - 1] : null,
  };
}

// ---------------- CSV (Excel français : « ; » et virgule décimale) ----------------
const cell = (v) => {
  const s = v == null ? '' : typeof v === 'number' ? String(round2(v)).replace('.', ',') : String(v);
  return /[;"\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
export function toCSV(header, rows) {
  return `\uFEFF${[header, ...rows].map((r) => r.map(cell).join(';')).join('\r\n')}\r\n`;
}
const STATUS_FR = { pending: 'En cours', won: 'Gagné', lost: 'Perdu', void: 'Remboursé', cashout: 'Cash-out', review: 'À vérifier' };
const dt = (iso) => (iso ? `${localDay(iso)} ${new Date(iso).toTimeString().slice(0, 5)}` : '');

export function ticketsCSV(tickets, bankrollName = () => '') {
  const rows = [...tickets].sort((a, b) => (a.createdAt || '').localeCompare(b.createdAt || '')).map((t) => [
    dt(t.createdAt), dt(settledDate(t)), bankrollName(t.bankrollId) || 'Hors montante', t.bookmaker || '', t.sport || '', t.competition || '',
    (t.selections || []).map((s) => [s.event, s.market, s.pick].filter(Boolean).join(' - ')).join(' | '),
    (t.selections || []).length > 1 ? 'Combiné' : 'Simple', Number(t.stake || 0), totalOdds(t) || '', STATUS_FR[t.status] || t.status,
    isSettled(t.status) ? Number(t.settledReturn || 0) : '', isSettled(t.status) ? ticketProfit(t) : '', t.ref || '',
  ]);
  return toCSV(['Date du pari', 'Date de règlement', 'Bankroll', 'Bookmaker', 'Sport', 'Compétition', 'Sélections', 'Type', 'Mise', 'Cote', 'Statut', 'Retour', 'Bénéfice', 'Référence'], rows);
}

const TX_FR = { deposit: 'Dépôt', stake: 'Mise', settlement: 'Règlement', withdrawal: 'Retrait', transfer_in: 'Transfert reçu', transfer_out: 'Transfert envoyé', correction: 'Correction' };
const OUT = ['stake', 'withdrawal', 'transfer_out'];
export function transactionsCSV(txs, bankrollName = () => '') {
  const rows = [...txs].sort((a, b) => a.date.localeCompare(b.date)).map((t) => [
    dt(t.date), bankrollName(t.bankrollId), TX_FR[t.type] || t.type, OUT.includes(t.type) ? -t.amount : t.amount, t.reversal ? 'Annulation' : '', t.note || '', t.ticketId || '',
  ]);
  return toCSV(['Date', 'Bankroll', 'Mouvement', 'Montant', 'Annulation', 'Note', 'Ticket'], rows);
}
