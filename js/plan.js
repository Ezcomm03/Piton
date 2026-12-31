// Piton — plan de la montante et tableau de bord. Pur, déterministe, testable.
//
// Mode 'full' = Full Auto : Piton décide seul, avec la stratégie des RELAIS.
//   1. Entre deux relais, on rejoue tout : aucun retrait.
//   2. Relais = la cagnotte a DOUBLÉ depuis le dernier relais (ou depuis le départ).
//   3. Au premier relais, on récupère d'abord l'argent sorti de sa poche.
//      Aux suivants, on met de côté la moitié du gain fait depuis le dernier relais.
//   4. La mise rejouée est arrondie à l'euro inférieur ; les centimes partent avec le retrait.
//   5. Si la cagnotte suffit pour finir l'objectif, Piton propose de retirer ce qu'il manque.
//   6. Bonus : un palier gagné à une cote plus haute que prévu rapporte un surplus ; Piton propose
//      de mettre ce surplus à l'abri tout de suite, même hors relais. La suite repart du plan prévu.
// Mode 'semi' = Manuel : l'utilisateur décide seul de ses mises et de ses retraits ; Piton suit et compte.
import { TX, round2, isSettled, totalOdds, computeBankroll } from './engine.js';

export const DEFAULT_PLAN = { targetOdds: 1.5 };
export const RELAY_FACTOR = 2;     // la cagnotte doit doubler pour déclencher un relais
export const RELAY_SECURE = 0.5;   // part du gain depuis le dernier relais mise de côté
export const ROUND_STEP = 1;       // mise rejouée arrondie à l'euro
export const BONUS_GAP = 0.2;      // cote au moins 0,20 au-dessus de la cote visée pour parler de bonus
export const BONUS_MIN = 1;        // bonus d'au moins 1 € pour proposer un retrait

/** Surplus gagné par rapport à la cote visée (0 si la cote n'est pas nettement plus haute). */
export function bonusOf(stake, odds, target) {
  if (!(stake > 0) || !(odds >= target + BONUS_GAP)) return 0;
  return round2(stake * (odds - target));
}

export const planOf = (b) => ({ ...DEFAULT_PLAN, ...(b.plan || {}) });

/** Arrondi vers le bas au pas choisi : la mise rejouée est un montant « propre ». */
export function floorStep(v, step = ROUND_STEP) {
  const s = Number(step) > 0 ? Number(step) : 0.01;
  return round2(Math.floor(round2(v) / s + 1e-9) * s);
}

/**
 * Décision d'un relais à partir de la situation.
 * @param available cagnotte actuelle (rien en jeu)
 * @param base cagnotte au départ de l'étape (après le dernier relais / au lancement)
 * @param toRecover argent de poche pas encore récupéré
 * @param toGoal ce qu'il reste à sécuriser pour atteindre l'objectif (Infinity si aucun)
 * @returns {{ relay: boolean, stake, withdraw, reason, nextRelayAt }}
 */
export function relayDecision(available, base, toRecover, toGoal = Infinity, bonus = 0) {
  const a = round2(available);
  if (toGoal > 0 && a >= toGoal) {
    const w = round2(toGoal);
    return { relay: true, reason: 'goal', withdraw: w, stake: round2(a - w), nextRelayAt: null };
  }
  const nextRelayAt = round2(base * RELAY_FACTOR);
  if (a + 0.004 < nextRelayAt) {
    if (bonus >= BONUS_MIN && a - bonus > 0) {
      const stake = floorStep(a - bonus) || round2(a - bonus);
      return { relay: true, reason: 'bonus', bonus, stake, withdraw: round2(a - stake), nextRelayAt: round2(stake * RELAY_FACTOR) };
    }
    return { relay: false, stake: a, withdraw: 0, nextRelayAt };
  }
  let keep;
  let reason;
  if (toRecover > 0.004) {
    reason = 'recover';
    keep = a - Math.min(toRecover, a - base); // on ne redescend jamais sous la base de l'étape
  } else {
    reason = 'secure';
    keep = base + (a - base) * (1 - RELAY_SECURE);
  }
  const stake = floorStep(keep) || round2(keep);
  return { relay: true, reason, stake, withdraw: round2(a - stake), nextRelayAt: round2(stake * RELAY_FACTOR) };
}

const SIGN = { deposit: 1, settlement: 1, transfer_in: 1, correction: 1, stake: -1, withdrawal: -1, transfer_out: -1 };
const availableAfter = (txs) => round2(txs.reduce((s, t) => s + (SIGN[t.type] || 0) * t.amount, 0));

/**
 * Base de l'étape en cours : la cagnotte juste après le dernier événement qui ouvre une étape
 * (lancement, dépôt, retrait, perte). Les mises et gains entre deux, eux, font monter la cagnotte.
 */
export function stageBase(bankroll, transactions, tickets) {
  const txs = transactions.filter((t) => t.bankrollId === bankroll.id).sort((a, b) => a.date.localeCompare(b.date));
  const lostIds = new Set(tickets.filter((t) => t.bankrollId === bankroll.id && t.status === 'lost').map((t) => t.id));
  let idx = -1;
  txs.forEach((t, i) => {
    if ([TX.DEPOSIT, TX.WITHDRAWAL, TX.TRANSFER_IN, TX.TRANSFER_OUT, TX.CORRECTION].includes(t.type)) idx = i;
    if (t.type === TX.SETTLEMENT && lostIds.has(t.ticketId)) idx = i;
  });
  return idx < 0 ? 0 : availableAfter(txs.slice(0, idx + 1));
}

const byDate = (a, b) => (a.settledAt || a.createdAt || '').localeCompare(b.settledAt || b.createdAt || '');

/**
 * Historique des paliers : une ligne par ticket réglé, numérotée comme la montante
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

function goalTarget(bankroll, st) {
  const goal = Number(bankroll.goal || 0);
  if (!(goal > 0)) return Infinity;
  return bankroll.goalBasis === 'withdrawn_profit' ? goal + st.netInvested : goal;
}

/**
 * Où j'en suis maintenant.
 * kind : 'open' (ticket en cours) | 'withdraw' (relais : retirer puis rejouer) | 'ready' (prêt à jouer)
 *      | 'lost' (montante perdue) | 'free' (Manuel : l'utilisateur décide)
 */
export function nextAction(bankroll, transactions, tickets) {
  const st = computeBankroll(bankroll, transactions, tickets);
  const mine = tickets.filter((t) => t.bankrollId === bankroll.id);
  const open = mine.filter((t) => !isSettled(t.status));
  const base = { step: st.step, available: st.available, exposed: st.exposed, mode: bankroll.mode };

  if (open.length) {
    // Plusieurs tickets peuvent être en cours en même temps : on les additionne tous.
    const sorted = [...open].sort((x, y) => (x.createdAt || '').localeCompare(y.createdAt || ''));
    return {
      ...base, kind: 'open', ticket: sorted[0], tickets: sorted, count: sorted.length,
      stake: round2(sorted.reduce((s, t) => s + Number(t.stake || 0), 0)),
      potential: round2(sorted.reduce((s, t) => s + Number(t.stake || 0) * (totalOdds(t) || 0), 0)),
    };
  }
  if (!(st.available > 0.004)) return { ...base, kind: 'lost', stake: 0, withdraw: 0 };

  const settled = mine.filter((t) => isSettled(t.status)).sort(byDate);
  const last = settled[settled.length - 1];
  const lastWon = last && (last.status === 'won' || last.status === 'cashout') ? last : null;
  const stage = stageBase(bankroll, transactions, tickets);
  const toRecover = Math.max(0, round2(st.netInvested - st.secured));
  const toGoal = Math.max(0, round2(goalTarget(bankroll, st) - st.secured));
  // Bonus : dernier palier gagné à une cote nettement plus haute que prévu, et pas encore de retrait depuis.
  const target = Number(planOf(bankroll).targetOdds) > 1 ? Number(planOf(bankroll).targetOdds) : 1.5;
  const wdAfter = lastWon && transactions.some((t) => t.bankrollId === bankroll.id && t.type === TX.WITHDRAWAL && t.date >= (lastWon.settledAt || ''));
  const bonus = lastWon && lastWon.status === 'won' && !wdAfter ? bonusOf(Number(lastWon.stake), totalOdds(lastWon), target) : 0;
  const d = relayDecision(st.available, stage, toRecover, toGoal, bonus);
  if (bankroll.mode === 'semi') {
    // Manuel : c'est toi qui décides ; Piton donne seulement sa suggestion.
    return { ...base, kind: 'free', stake: st.available, withdraw: 0, suggest: { relay: d.relay, stake: d.stake, withdraw: d.withdraw, reason: d.reason, nextRelayAt: d.relay ? null : d.nextRelayAt, bonus: d.bonus || 0, lastOdds: lastWon ? totalOdds(lastWon) : 0, target }, stageBase: stage, toRecover };
  }
  return {
    ...base, kind: d.relay ? 'withdraw' : 'ready', stake: d.stake, withdraw: d.withdraw, reason: d.reason, bonus: d.bonus || 0, lastOdds: lastWon ? totalOdds(lastWon) : 0, target,
    nextRelayAt: d.relay ? null : d.nextRelayAt, stageBase: stage, toRecover,
    lastWon: lastWon ? { step: st.step - 1, stake: lastWon.stake, ret: lastWon.settledReturn } : null,
  };
}

/**
 * Projection Full Auto : si tous les prochains paliers sont gagnés à la cote visée, combien
 * de paliers avant l'objectif, et où tombent les relais. Jamais une promesse.
 */
export function projectToGoal(bankroll, transactions, tickets, { max = 80 } = {}) {
  const st = computeBankroll(bankroll, transactions, tickets);
  const target = Number(planOf(bankroll).targetOdds) > 1 ? Number(planOf(bankroll).targetOdds) : 1.5;
  // Cote de la projection : ta cote moyenne réellement jouée dans cette montante (dès 2 paris), sinon la cote visée.
  const played = tickets.filter((t) => t.bankrollId === bankroll.id && t.status !== 'void').map(totalOdds).filter((o) => o > 1);
  const odds = played.length >= 2 ? round2(played.reduce((x, o) => x + o, 0) / played.length) : target;
  const basis = played.length >= 2 ? 'played' : 'target';
  const goalAmt = goalTarget(bankroll, st);
  const rows = [];
  const out = (extra) => ({ reachable: false, paliers: 0, rows, odds, target, basis, probability: 0, ...extra });
  if (!Number.isFinite(goalAmt)) return out({ reason: 'no_goal' });

  let a = nextAction(bankroll, transactions, tickets);
  if (a.kind === 'free') a = { ...a, kind: a.suggest.relay ? 'withdraw' : 'ready', stake: a.suggest.stake, withdraw: a.suggest.withdraw };
  if (a.kind === 'lost') return out({ reason: 'lost' });
  let secured = st.secured; let base; let stake; let firstOdds = odds;
  if (a.kind === 'withdraw') { secured = round2(secured + a.withdraw); base = a.stake; stake = a.stake; }
  else if (a.kind === 'open') { base = stageBase(bankroll, transactions, tickets); stake = a.stake; firstOdds = a.stake > 0 ? a.potential / a.stake : odds; }
  else { base = a.stageBase || a.stake; stake = a.stake; }
  let toRecover = Math.max(0, round2(st.netInvested - secured));
  let palier = st.step;
  let prob = 1;
  for (let i = 0; i < max && secured < goalAmt && stake > 0; i++) {
    const o = i === 0 ? firstOdds : odds;
    const ret = round2(stake * o);
    const d = relayDecision(ret, base, toRecover, round2(goalAmt - secured), bonusOf(stake, o, target));
    secured = round2(secured + d.withdraw);
    toRecover = Math.max(0, round2(toRecover - d.withdraw));
    rows.push({ palier, stake, odds: round2(o), ret, withdraw: d.withdraw, relay: d.relay, reason: d.reason, secured, current: i === 0 && a.kind === 'open' });
    prob *= 1 / o;
    if (d.relay) base = d.stake;
    stake = d.stake; palier += 1;
  }
  const reachable = secured >= goalAmt;
  return { reachable, paliers: rows.length, rows, odds, target, basis, probability: prob, goal: goalAmt };
}

/** Chiffres du tableau de bord : uniquement les tickets de cette bankroll (pas les autres paris). */
export function dashboardStats(bankroll, transactions, tickets) {
  const st = computeBankroll(bankroll, transactions, tickets);
  const mine = tickets.filter((t) => t.bankrollId === bankroll.id);
  const count = (s) => mine.filter((t) => t.status === s).length;
  const settled = mine.filter((t) => isSettled(t.status));
  const wins = count('won') + count('cashout');
  const decided = wins + count('lost');
  const hist = palierHistory(bankroll, transactions, tickets);
  const oddsList = mine.map(totalOdds).filter((o) => o > 1);
  return {
    ...st,
    bets: mine.length,
    won: wins, lost: count('lost'), voided: count('void'),
    open: count('pending'), review: count('review'),
    totalStaked: round2(mine.reduce((a, t) => a + Number(t.stake || 0), 0)),
    totalReturned: round2(settled.reduce((a, t) => a + Number(t.settledReturn || 0), 0)),
    winRate: decided ? wins / decided : null,
    avgOdds: oddsList.length ? round2(oddsList.reduce((a, o) => a + o, 0) / oddsList.length) : 0,
    bestPalier: hist.reduce((m, r) => Math.max(m, r.status === 'won' || r.status === 'cashout' ? r.palier : 0), 0),
    runs: hist.length ? hist[hist.length - 1].run : 1,
    history: hist,
  };
}
