// Piton — moteur de calcul déterministe.
// Aucune dépendance au DOM : testable avec `node --test`.
// Règle d'or : les soldes ne sont JAMAIS stockés, ils sont recalculés depuis le journal de transactions.

export const TX = Object.freeze({
  DEPOSIT: 'deposit',         // dépôt initial ou dépôt additionnel (argent frais)
  STAKE: 'stake',             // mise engagée sur un ticket (montant positif = argent sorti du disponible)
  SETTLEMENT: 'settlement',   // retour d'un ticket réglé (0 si perdu, mise si remboursé, gain si gagné)
  WITHDRAWAL: 'withdrawal',   // retrait réellement effectué -> gains sécurisés
  TRANSFER_IN: 'transfer_in', // transfert reçu d'une autre bankroll
  TRANSFER_OUT: 'transfer_out',
  CORRECTION: 'correction',   // ajustement manuel signé (+/-), toujours tracé
});

export const TICKET_STATUS = Object.freeze({
  PENDING: 'pending',   // en cours
  WON: 'won',
  LOST: 'lost',
  VOID: 'void',         // annulé / remboursé
  CASHOUT: 'cashout',   // encaissé avant la fin (montant saisi)
  REVIEW: 'review',     // à vérifier : jamais compté comme gagné ou perdu
});

export const STATUS_LABEL = {
  pending: 'En cours', won: 'Gagné', lost: 'Perdu', void: 'Remboursé',
  cashout: 'Cash-out', review: 'À vérifier',
};

/** Arrondi monétaire au centime, sans dérive flottante. */
export const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

export const isSettled = (status) =>
  status === TICKET_STATUS.WON || status === TICKET_STATUS.LOST ||
  status === TICKET_STATUS.VOID || status === TICKET_STATUS.CASHOUT;

/** Cote totale d'un ticket (produit des sélections si combiné). */
export function totalOdds(ticket) {
  if (ticket.totalOdds && ticket.totalOdds > 0) return round2(ticket.totalOdds);
  const sels = (ticket.selections || []).filter((s) => Number(s.odds) > 0);
  if (!sels.length) return 0;
  return round2(sels.reduce((acc, s) => acc * Number(s.odds), 1));
}

export function potentialReturn(ticket) {
  if (ticket.potentialReturn && ticket.potentialReturn > 0) return round2(ticket.potentialReturn);
  return round2(Number(ticket.stake || 0) * totalOdds(ticket));
}

/**
 * Montant qui revient dans le disponible quand un ticket est réglé.
 * Retourne null si le statut ne permet pas de régler (en cours / à vérifier).
 */
export function settlementAmount(ticket, status, cashoutAmount) {
  switch (status) {
    case TICKET_STATUS.WON: return potentialReturn(ticket);
    case TICKET_STATUS.LOST: return 0;
    case TICKET_STATUS.VOID: return round2(ticket.stake);
    case TICKET_STATUS.CASHOUT: {
      const v = Number(cashoutAmount);
      if (!(v >= 0)) throw new Error('Montant de cash-out requis');
      return round2(v);
    }
    default: return null;
  }
}

/**
 * Calcule l'état financier d'une bankroll à partir du journal.
 * Tous les montants sont dérivés : rien n'est modifié « à la main ».
 */
export function computeBankroll(bankroll, transactions, tickets) {
  const txs = transactions.filter((t) => t.bankrollId === bankroll.id);
  const tks = tickets.filter((t) => t.bankrollId === bankroll.id);
  const sum = (type) => round2(txs.filter((t) => t.type === type).reduce((a, t) => a + Number(t.amount), 0));

  const deposits = sum(TX.DEPOSIT);
  const transfersIn = sum(TX.TRANSFER_IN);
  const transfersOut = sum(TX.TRANSFER_OUT);
  const stakes = sum(TX.STAKE);
  const settlements = sum(TX.SETTLEMENT);
  const withdrawals = sum(TX.WITHDRAWAL);
  const corrections = sum(TX.CORRECTION);

  // Mises engagées = mises des tickets non réglés (en cours + à vérifier).
  const openTickets = tks.filter((t) => !isSettled(t.status));
  const exposed = round2(openTickets.reduce((a, t) => a + Number(t.stake || 0), 0));
  const potentialReturns = round2(openTickets.reduce((a, t) => a + potentialReturn(t), 0));

  // Capital disponible (estimé) = argent sur le compte bookmaker non engagé.
  const available = round2(deposits + transfersIn - transfersOut - stakes + settlements - withdrawals + corrections);

  // Résultat des tickets réglés : retours - mises de ces tickets.
  const settledTickets = tks.filter((t) => isSettled(t.status));
  const settledStakes = round2(settledTickets.reduce((a, t) => a + Number(t.stake || 0), 0));
  const settledPnl = round2(settlements - settledStakes);

  // Valeur totale côté bookmaker (dispo + engagé). Les retours potentiels n'y sont jamais inclus.
  const bookmakerBalance = round2(available + exposed);

  // Argent propre investi (dépôts + transferts nets reçus).
  const netInvested = round2(deposits + transfersIn - transfersOut);
  const secured = withdrawals;
  // Bénéfice net réel = tout ce qui existe (bookmaker + retiré) - ce qui a été mis.
  const netProfit = round2(bookmakerBalance + secured - netInvested + 0);

  const goal = Number(bankroll.goal || 0);
  const goalBasis = bankroll.goalBasis || 'withdrawn';
  const progressValue = goalBasis === 'withdrawn_profit'
    ? Math.max(0, round2(secured - netInvested))
    : secured;
  const progress = goal > 0 ? Math.min(1, progressValue / goal) : 0;

  return {
    deposits, transfersIn, transfersOut, stakes, settlements, withdrawals, corrections,
    available, exposed, potentialReturns, settledPnl, bookmakerBalance,
    netInvested, secured, netProfit, progressValue, progress, goal,
    openCount: openTickets.length,
    reviewCount: tks.filter((t) => t.status === TICKET_STATUS.REVIEW).length,
    step: currentStep(tks),
  };
}

/**
 * Palier actuel d'une montante : 1 + nombre de tickets gagnés d'affilée
 * depuis le début ou depuis la dernière perte. Les remboursés ne cassent pas la série.
 * Information de suivi uniquement : n'incite à rien.
 */
export function currentStep(tickets) {
  const settled = tickets
    .filter((t) => isSettled(t.status))
    .sort((a, b) => (a.settledAt || '').localeCompare(b.settledAt || ''));
  let step = 1;
  for (const t of settled) {
    if (t.status === TICKET_STATUS.WON || t.status === TICKET_STATUS.CASHOUT) step += 1;
    else if (t.status === TICKET_STATUS.LOST) step = 1;
  }
  return step;
}

/**
 * Niveau de signal pour une mise envisagée, selon les limites de l'utilisateur.
 * VERT ne veut jamais dire « pari sûr ».
 */
export function riskSignal(bankroll, state, stake, { dataComplete = true } = {}) {
  const rules = bankroll.rules || {};
  const maxStakePct = Number(rules.maxStakePct ?? 100);
  const maxExposurePct = Number(rules.maxExposurePct ?? 100);
  const base = state.available + state.exposed; // capital total côté bookmaker
  const s = Number(stake || 0);
  if (!dataComplete || !(s > 0)) {
    return { level: 'blue', label: 'À étudier', reason: 'Données incomplètes ou à vérifier.' };
  }
  if (s > state.available + 0.001) {
    return { level: 'red', label: 'STOP', reason: 'Mise supérieure au capital disponible.' };
  }
  const stakePct = base > 0 ? (s / base) * 100 : 100;
  const exposurePct = base > 0 ? ((state.exposed + s) / base) * 100 : 100;
  if (stakePct > maxStakePct + 0.001 || exposurePct > maxExposurePct + 0.001) {
    return { level: 'red', label: 'STOP', reason: `Limite dépassée (mise ${stakePct.toFixed(0)} % / max ${maxStakePct} %, exposition ${exposurePct.toFixed(0)} % / max ${maxExposurePct} %). Une pause est recommandée.` };
  }
  if (stakePct >= 50 || exposurePct >= 75) {
    return { level: 'orange', label: 'Attention', reason: `Exposition importante : ${exposurePct.toFixed(0)} % du capital serait engagé.` };
  }
  return { level: 'green', label: 'OK', reason: 'Limites personnelles respectées — cela ne signifie pas que le pari est sûr.' };
}

/** Probabilité implicite d'une cote (sans retirer la marge du bookmaker). */
export const impliedProbability = (odds) => (odds > 0 ? 1 / odds : 0);

/** Suggestion de retrait selon les règles (seuil + montant). Ne retire jamais rien. */
export function withdrawalSuggestion(bankroll, state) {
  const r = bankroll.rules || {};
  const threshold = Number(r.withdrawThreshold || 0);
  const amount = Number(r.withdrawAmount || 0);
  const pct = Number(r.withdrawPct || 0);
  if (!(threshold > 0) || state.available < threshold) return null;
  let suggested = amount > 0 ? amount : pct > 0 ? round2((state.available * pct) / 100) : 0;
  suggested = Math.min(round2(suggested), state.available);
  if (!(suggested > 0)) return null;
  return { amount: suggested, ...simulateWithdrawal(bankroll, state, suggested) };
}

/** Simule un retrait : avant/après, sans rien modifier. */
export function simulateWithdrawal(bankroll, state, amount) {
  const a = round2(amount);
  const goal = Number(bankroll.goal || 0);
  const securedAfter = round2(state.secured + a);
  const progressAfter = bankroll.goalBasis === 'withdrawn_profit'
    ? Math.max(0, securedAfter - state.netInvested) : securedAfter;
  return {
    availableBefore: state.available,
    availableAfter: round2(state.available - a),
    securedBefore: state.secured,
    securedAfter,
    exposedAfter: state.exposed,
    progressAfter: goal > 0 ? Math.min(1, progressAfter / goal) : 0,
    valid: a > 0 && a <= state.available + 0.001,
  };
}

// ---------- Doublons ----------

const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]/g, '');

/**
 * Cherche un doublon probable. Ordre : empreinte de l'image, référence, caractéristiques.
 * Retourne { ticket, reason } ou null.
 */
export function findDuplicate(candidate, tickets) {
  for (const t of tickets) {
    if (t.id === candidate.id) continue;
    if (candidate.imageHash && t.imageHash && candidate.imageHash === t.imageHash) {
      return { ticket: t, reason: 'Même capture déjà importée' };
    }
  }
  if (candidate.ref) {
    const r = norm(candidate.ref);
    const hit = tickets.find((t) => t.id !== candidate.id && t.ref && norm(t.ref) === r &&
      norm(t.bookmaker) === norm(candidate.bookmaker));
    if (hit) return { ticket: hit, reason: 'Même référence de ticket' };
  }
  const sig = (t) => [norm(t.bookmaker), round2(t.stake), totalOdds(t),
    (t.selections || []).map((s) => norm(s.event) + norm(s.pick)).sort().join('|')].join('#');
  const cs = sig(candidate);
  if (round2(candidate.stake) > 0 && totalOdds(candidate) > 0) {
    const hit = tickets.find((t) => t.id !== candidate.id && sig(t) === cs);
    if (hit) return { ticket: hit, reason: 'Même bookmaker, mise, cote et sélections' };
  }
  return null;
}

// ---------- Opérations (pures) : renvoient les objets à ajouter ----------

let _idCounter = 0;
export const uid = (prefix = 'id') =>
  `${prefix}_${Date.now().toString(36)}${(++_idCounter).toString(36)}${Math.random().toString(36).slice(2, 7)}`;

export function makeTx(bankrollId, type, amount, extra = {}) {
  if (!Object.values(TX).includes(type)) throw new Error(`Type de transaction inconnu : ${type}`);
  const a = round2(amount);
  if (type !== TX.CORRECTION && !extra.reversal && !(a >= 0)) throw new Error('Montant invalide');
  return { id: uid('tx'), bankrollId, type, amount: a, date: extra.date || new Date().toISOString(), ...extra };
}

/** Transfert entre deux bankrolls : deux écritures liées, jamais un gain ni un dépôt. */
export function makeTransfer(fromId, toId, amount, note = '') {
  const link = uid('trf');
  return [
    makeTx(fromId, TX.TRANSFER_OUT, amount, { link, note, counterpart: toId }),
    makeTx(toId, TX.TRANSFER_IN, amount, { link, note, counterpart: fromId }),
  ];
}

/**
 * Règlement d'un ticket. Si le ticket était déjà réglé, on annule d'abord l'ancien
 * règlement par une écriture inverse (traçabilité, aucune suppression).
 */
export function settleTicketTxs(ticket, newStatus, transactions, cashoutAmount) {
  const out = [];
  const previous = transactions.filter((t) => t.ticketId === ticket.id && t.type === TX.SETTLEMENT);
  const prevTotal = round2(previous.reduce((a, t) => a + t.amount, 0));
  if (prevTotal !== 0) {
    out.push(makeTx(ticket.bankrollId, TX.SETTLEMENT, -prevTotal, {
      ticketId: ticket.id, reversal: true, note: 'Annulation du règlement précédent',
    }));
  }
  const amount = settlementAmount(ticket, newStatus, cashoutAmount);
  if (amount !== null) {
    out.push(makeTx(ticket.bankrollId, TX.SETTLEMENT, amount, { ticketId: ticket.id, status: newStatus }));
  }
  return out;
}

/** Écritures pour annuler tout l'impact d'un ticket (suppression) : inverses, jamais d'effacement. */
export function reverseTicketTxs(ticket, transactions) {
  const out = [];
  for (const type of [TX.STAKE, TX.SETTLEMENT]) {
    const total = round2(transactions.filter((t) => t.ticketId === ticket.id && t.type === type)
      .reduce((a, t) => a + t.amount, 0));
    if (total !== 0) out.push(makeTx(ticket.bankrollId, type, -total, { ticketId: ticket.id, reversal: true, note: 'Ticket supprimé' }));
  }
  return out;
}

/** Écritures pour changer la mise d'un ticket : delta tracé. */
export function restakeTxs(ticket, newStake, transactions) {
  const current = round2(transactions.filter((t) => t.ticketId === ticket.id && t.type === TX.STAKE)
    .reduce((a, t) => a + t.amount, 0));
  const delta = round2(Number(newStake) - current);
  if (delta === 0) return [];
  return [makeTx(ticket.bankrollId, TX.STAKE, delta, { ticketId: ticket.id, reversal: delta < 0, note: 'Mise corrigée' })];
}

export const fmtMoney = (n, cur = '€') => {
  const v = round2(n || 0);
  const s = v.toLocaleString('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return cur === '$' ? `${s} $` : `${s} ${cur}`;
};
