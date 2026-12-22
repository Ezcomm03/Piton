// Piton — plan de la montante et tableau de bord. Pur, déterministe, testable.
// Mode 'semi' = Manuel (l'utilisateur écrit la mise de chaque palier).
// Mode 'full' = Full Auto (Piton calcule : part du gain sécurisée + arrondi de la mise).
import { TX, round2, isSettled, totalOdds, computeBankroll } from './engine.js';

export const DEFAULT_PLAN = { targetOdds: 1.5, securePct: 50, roundStep: 1, manualStakes: [] };
export const planOf = (b) => ({ ...DEFAULT_PLAN, ...(b.plan || {}) });

/** Arrondi vers le bas au pas choisi (1 € par défaut) : la mise rejouée est un montant « propre ». */
export function floorStep(v, step = 1) {
  const s = Number(step) > 0 ? Number(step) : 0.01;
  return round2(Math.floor(round2(v) / s + 1e-9) * s);
}

/** Règle Full Auto pour un palier gagné : combien on rejoue, combien on sécurise. */
export function autoSplit(available, lastStake, plan) {
  const profit = Math.max(0, round2(available - lastStake));
  const keep = round2(available - (profit * plan.securePct) / 100);
  const stake = floorStep(keep, plan.roundStep);
  return { stake, withdraw: round2(available - stake), profit };
}

const byDate = (a, b) => (a.settledAt || a.createdAt || '').localeCompare(b.settledAt || b.createdAt || '');

/**
 * Historique des paliers de la bankroll : un ligne par ticket réglé, numérotée comme la montante
 * (+1 par gain, retour au palier 1 après une perte), avec les retraits faits juste après.
 */
export function palierHistory(bankroll, transactions, tickets) {
  const tks = tickets.filter((t) => t.bankrollId === bankroll.id && isSettled(t.status)).sort(byDate);
  const wds = transactions.filter((t) => t.bankrollId === bankroll.id && t.type === TX.WITHDRAWAL);
  let step = 1; let run = 1;
  return tks.map((t, i) => {
    const next = tks[i + 1];
    const from = t.settledAt || ''; const to = next ? (next.settledAt || '') : '9999';
    const withdrawn = round2(wds.filter((w) => w.date >= from && w.date < to).reduce((a, w) => a + w.amount, 0));
    const row = { palier: step, run, ticket: t, stake: t.stake, odds: totalOdds(t), ret: round2(t.settledReturn || 0), status: t.status, withdrawn };
    if (t.status === 'won' || t.status === 'cashout') step += 1;
    else if (t.status === 'lost') { step = 1; run += 1; }
    return row;
  });
}

/**
 * Où j'en suis maintenant : palier actuel, mise prévue, retrait à faire.
 * Retourne { kind, step, available, stake, withdraw, ... }
 * kind : 'open' (ticket en cours) | 'withdraw' (retirer puis rejouer) | 'ready' (prêt à jouer)
 *      | 'lost' (montante perdue, plus rien à jouer) | 'no_plan' (Manuel sans mise prévue)
 */
export function nextAction(bankroll, transactions, tickets) {
  const st = computeBankroll(bankroll, transactions, tickets);
  const plan = planOf(bankroll);
  const mine = tickets.filter((t) => t.bankrollId === bankroll.id);
  const open = mine.filter((t) => !isSettled(t.status));
  const step = st.step;
  const base = { step, available: st.available, exposed: st.exposed, mode: bankroll.mode };

  if (open.length) {
    const t = open[0];
    return { ...base, kind: 'open', ticket: t, stake: t.stake, potential: round2(t.stake * totalOdds(t)), count: open.length };
  }
  if (!(st.available > 0.004)) return { ...base, kind: 'lost', stake: 0, withdraw: 0 };

  const settled = mine.filter((t) => isSettled(t.status)).sort(byDate);
  const last = settled[settled.length - 1];
  const lastWon = last && (last.status === 'won' || last.status === 'cashout') ? last : null;
  const withdrawnSince = lastWon ? round2(transactions.filter((x) => x.bankrollId === bankroll.id &&
    x.type === TX.WITHDRAWAL && x.date >= (lastWon.settledAt || '')).reduce((a, x) => a + x.amount, 0)) : 0;

  let stake; let note = '';
  if (bankroll.mode === 'semi') {
    const planned = Number((plan.manualStakes || [])[step - 1]);
    if (!(planned > 0)) return { ...base, kind: 'no_plan', stake: 0, withdraw: 0 };
    stake = round2(planned);
    if (stake > st.available) { note = `Ton plan prévoit ${stake} €, mais tu n'as que ${st.available} € : rejoue au maximum ce que tu as.`; stake = st.available; }
  } else if (lastWon && withdrawnSince === 0) {
    stake = autoSplit(st.available, lastWon.stake, plan).stake;
  } else {
    stake = floorStep(st.available, plan.roundStep) || st.available;
  }
  const withdraw = round2(st.available - stake);
  return {
    ...base, kind: withdraw > 0.004 ? 'withdraw' : 'ready', stake, withdraw, note,
    lastWon: lastWon ? { step: step - 1, stake: lastWon.stake, ret: lastWon.settledReturn, available: st.available } : null,
    withdrawnSince,
  };
}

/**
 * Projection : si tous les prochains paliers sont gagnés à la cote visée, combien de paliers
 * avant l'objectif ? Ce n'est jamais une promesse : un seul palier perdu arrête la montante.
 */
export function projectToGoal(bankroll, transactions, tickets, startStake, { max = 60 } = {}) {
  const st = computeBankroll(bankroll, transactions, tickets);
  const plan = planOf(bankroll);
  const odds = Number(plan.targetOdds) > 1 ? Number(plan.targetOdds) : 1.5;
  const goal = Number(bankroll.goal || 0);
  const target = bankroll.goalBasis === 'withdrawn_profit' ? goal + st.netInvested : goal;
  let secured = st.secured; let stake = round2(startStake);
  const rows = [];
  if (!(goal > 0) || !(stake > 0)) return { reachable: false, paliers: 0, rows, odds, probability: 0, reason: !(goal > 0) ? 'no_goal' : 'no_stake' };
  for (let i = 0; i < max && secured < target; i++) {
    const palier = st.step + i;
    const ret = round2(stake * odds);
    let next;
    if (bankroll.mode === 'semi') {
      const planned = Number((plan.manualStakes || [])[palier]);
      next = planned > 0 ? Math.min(round2(planned), ret) : ret;
    } else next = autoSplit(ret, stake, plan).stake;
    const withdraw = round2(ret - next);
    secured = round2(secured + withdraw);
    rows.push({ palier, stake, odds, ret, withdraw, secured });
    if (!(next > 0)) break;
    stake = next;
  }
  const reachable = secured >= target;
  const probability = Math.pow(1 / odds, rows.length);
  return { reachable, paliers: rows.length, rows, odds, probability, target };
}

/** Chiffres du tableau de bord : uniquement les tickets de cette bankroll (pas les autres paris). */
export function dashboardStats(bankroll, transactions, tickets) {
  const st = computeBankroll(bankroll, transactions, tickets);
  const mine = tickets.filter((t) => t.bankrollId === bankroll.id);
  const count = (s) => mine.filter((t) => t.status === s).length;
  const settled = mine.filter((t) => isSettled(t.status));
  const decided = count('won') + count('lost');
  const hist = palierHistory(bankroll, transactions, tickets);
  const oddsList = mine.map(totalOdds).filter((o) => o > 1);
  return {
    ...st,
    bets: mine.length,
    won: count('won') + count('cashout'), lost: count('lost'), voided: count('void'),
    open: count('pending'), review: count('review'),
    totalStaked: round2(mine.reduce((a, t) => a + Number(t.stake || 0), 0)),
    totalReturned: round2(settled.reduce((a, t) => a + Number(t.settledReturn || 0), 0)),
    winRate: decided ? (count('won') + count('cashout')) / (decided + count('cashout')) : null,
    avgOdds: oddsList.length ? round2(oddsList.reduce((a, o) => a + o, 0) / oddsList.length) : 0,
    bestPalier: hist.reduce((m, r) => Math.max(m, r.status === 'won' || r.status === 'cashout' ? r.palier : 0), 0),
    runs: hist.length ? hist[hist.length - 1].run : 1,
    history: hist,
    atRisk: round2(st.available + st.exposed),
  };
}
