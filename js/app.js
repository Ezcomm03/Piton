// Piton — application (UI). Toute la logique financière passe par engine.js.
import {
  TX, TICKET_STATUS, STATUS_LABEL, round2, isSettled, totalOdds, potentialReturn,
  computeBankroll, riskSignal, impliedProbability, withdrawalSuggestion, simulateWithdrawal,
  findDuplicate, uid, makeTx, makeTransfer, settleTicketTxs, settlementAmount,
  reverseTicketTxs, restakeTxs, fmtMoney,
} from './engine.js';
import { parseTicketText } from './parser.js';
import { planOf, nextAction, projectToGoal, dashboardStats, DEFAULT_PLAN, stageBase, RELAY_FACTOR, palierHistory } from './plan.js';
import { filterTickets, computeStats, summary, settledDate, ticketsCSV, transactionsCSV, ticketProfit } from './stats.js';
import { listBookmakers, allAccounts, bmKey, adjustmentTx } from './books.js';
import { checkTicket, splitEvent, wentLong } from './scores.js';
import { newCode, normCode, deriveKeys, seal, open as openBackup, backupPayload } from './backup.js';
import * as db from './db.js';

// ---------------- État ----------------
let S = db.emptyState();
let scanQueue = [];        // [{blob, hash}]
let draft = null;          // ticket en cours de validation
const imgUrls = new Map(); // cache d'URL d'images

const $ = (sel, root = document) => root.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const today = () => new Date().toISOString().slice(0, 10);
const fmtDate = (iso) => (iso ? new Date(iso).toLocaleDateString('fr-FR', { day: '2-digit', month: 'short', year: '2-digit' }) : '');
const fmtDateTime = (iso) => (iso ? new Date(iso).toLocaleString('fr-FR', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : '');
const num = (v) => { const n = Number(String(v ?? '').replace(',', '.').replace(/\s/g, '')); return Number.isFinite(n) ? n : 0; };
const bk = (id) => S.bankrolls.find((b) => b.id === id);
const tk = (id) => S.tickets.find((t) => t.id === id);
const cur = (b) => b?.currency || S.settings.currency || '€';
const money = (n, b) => fmtMoney(n, cur(b));
const activeBankrolls = () => S.bankrolls.filter((b) => b.status === 'active');

async function persist() { await db.saveState(S); scheduleWatch(); scheduleBackup(); }

function log(action, details = {}) {
  S.audit.push({ id: uid('log'), date: new Date().toISOString(), action, ...details });
}

async function commit(txs, action, details) {
  for (const t of txs) S.transactions.push(t);
  if (action) log(action, details);
  const closed = closeFinished();
  if (closed) setTimeout(() => toast(closed > 1 ? `${closed} montantes terminées, rangées dans « Terminées ».` : 'Montante terminée : rangée dans « Terminées ».', 4500), 3800);
  await persist();
}

// ---------------- Toasts & feuilles ----------------
function toast(msg, ms = 3500) {
  const el = $('#toast');
  el.textContent = msg; el.hidden = false; el.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { el.classList.remove('show'); setTimeout(() => (el.hidden = true), 250); }, ms);
}

let sheetTimer;
function openSheet(html, onMount) {
  clearTimeout(sheetTimer); // une fermeture en cours ne doit pas effacer la nouvelle feuille
  const root = $('#sheet');
  root.innerHTML = `<div class="sheet-backdrop" data-act="close-sheet"></div><div class="sheet" role="dialog" aria-modal="true"><div class="grab"></div>${html}</div>`;
  root.hidden = false;
  requestAnimationFrame(() => root.classList.add('open'));
  onMount?.(root.querySelector('.sheet'));
}
function closeSheet() {
  const root = $('#sheet');
  if (root.hidden) return;
  root.classList.remove('open');
  clearTimeout(sheetTimer);
  sheetTimer = setTimeout(() => { root.hidden = true; root.innerHTML = ''; }, 200);
}

function confirmSheet({ title, body, ok = 'Confirmer', cancel = 'Annuler', danger = false }) {
  return new Promise((resolve) => {
    openSheet(`<h2>${esc(title)}</h2><div class="sheet-body">${body}</div>
      <div class="row gap"><button class="btn ghost grow" data-x="no">${esc(cancel)}</button>
      <button class="btn ${danger ? 'danger' : 'primary'} grow" data-x="yes">${esc(ok)}</button></div>`, (el) => {
      el.addEventListener('click', (e) => {
        const x = e.target.closest('[data-x]')?.dataset.x;
        if (x) { closeSheet(); resolve(x === 'yes'); }
      });
    });
    $('#sheet .sheet-backdrop').addEventListener('click', () => resolve(false), { once: true });
  });
}

/** Feuille à plusieurs choix : renvoie la valeur choisie, ou '' si annulé. */
function choiceSheet({ title, body, options }) {
  return new Promise((resolve) => {
    openSheet(`<h2>${esc(title)}</h2><div class="sheet-body">${body}</div><div class="choices">${options.map(([v, l, cls]) => `<button class="btn ${cls}" data-choice="${v}">${esc(l)}</button>`).join('')}</div>`, (el) => {
      el.addEventListener('click', (ev) => {
        const x = ev.target.closest('[data-choice]');
        if (x) { closeSheet(); resolve(x.dataset.choice); }
      });
    });
    $('#sheet .sheet-backdrop').addEventListener('click', () => resolve(''), { once: true });
  });
}

async function imgURL(id) {
  if (!id) return '';
  if (imgUrls.has(id)) return imgUrls.get(id);
  const b = await db.getImage(id);
  if (!b) return '';
  const u = URL.createObjectURL(b); imgUrls.set(id, u); return u;
}
async function hydrateImages(root = document) {
  for (const img of root.querySelectorAll('img[data-img]')) {
    const u = await imgURL(img.dataset.img);
    if (u) img.src = u; else img.closest('.shot')?.remove();
  }
}

// ---------------- Rendu commun (nouvelle interface) ----------------
const signalChip = (sig) => `<span class="sig sig-${sig.level}" title="${esc(sig.reason)}">${esc(sig.label)}</span>`;
const statusChip = (s) => `<span class="st st-${s}">${esc(STATUS_LABEL[s] || s)}</span>`;
const modeName = (b) => (b.mode === 'full' ? 'Full Auto' : 'Manuel');
const modeChip = (b) => `<span class="chip">${modeName(b)}</span>`;
const oddsTxt = (o) => (o > 1 ? String(o).replace('.', ',') : '—');
const pct = (p) => (p * 100 < 0.01 ? 'moins de 0,01 %' : `${(p * 100).toLocaleString('fr-FR', { maximumFractionDigits: p * 100 < 1 ? 2 : 0 })} %`);
const plural = (n, w) => `${n} ${w}${n > 1 ? 's' : ''}`;
const signedMoney = (n, b) => `<span class="${n > 0.004 ? 'pos' : n < -0.004 ? 'neg' : ''}">${n > 0.004 ? '+' : ''}${money(n, b)}</span>`;

let ringSeq = 0;
/** Anneau de progression (dégradé violet → pistache). */
function ring(p, { size = 60, stroke = 6, label = '', sub = '' } = {}) {
  const r = (size - stroke) / 2; const c = 2 * Math.PI * r; const v = Math.max(0, Math.min(1, Number(p) || 0));
  const m = size / 2; const gid = `rg${++ringSeq}`;
  return `<svg class="ring" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" aria-hidden="true">
    <defs><linearGradient id="${gid}" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#a78bfa"/><stop offset="1" stop-color="#b8e86a"/></linearGradient></defs>
    <circle class="track" cx="${m}" cy="${m}" r="${r}" fill="none" stroke-width="${stroke}"/>
    ${v > 0 ? `<circle class="val" cx="${m}" cy="${m}" r="${r}" fill="none" stroke="url(#${gid})" stroke-width="${stroke}" stroke-dasharray="${c.toFixed(2)}" stroke-dashoffset="${(c * (1 - v)).toFixed(2)}" transform="rotate(-90 ${m} ${m})"/>` : ''}
    ${label ? `<text x="50%" y="${sub ? '45%' : '52%'}" text-anchor="middle" dominant-baseline="middle"${size >= 90 ? ' style="font-size:26px"' : ''}>${label}</text>` : ''}
    ${sub ? `<text class="s" x="50%" y="${size >= 90 ? '68%' : '70%'}" text-anchor="middle" dominant-baseline="middle"${size >= 90 ? ' style="font-size:10px"' : ''}>${sub}</text>` : ''}</svg>`;
}

function progressBar(p) {
  return `<div class="bar"><div style="width:${Math.max(0, Math.min(100, Math.round(p * 100)))}%"></div></div>`;
}

/** Avancée vers le prochain relais (Full Auto) ou vers l'objectif (Manuel). */
function relayProgress(b, a = nextAction(b, S.transactions, S.tickets)) {
  const st = computeBankroll(b, S.transactions, S.tickets);
  if (b.mode === 'semi') return st.progress || 0;
  if (a.kind === 'withdraw') return 1;
  if (a.kind === 'lost') return 0;
  if (a.kind === 'ready' && a.nextRelayAt) return a.available / a.nextRelayAt;
  const base = stageBase(b, S.transactions, S.tickets);
  return base > 0 ? (st.available + st.exposed) / (RELAY_FACTOR * base) : 0;
}
/** Cagnotte de la montante : disponible + en jeu. */
const pot = (st) => round2(st.available + st.exposed);

const SPORT_ICO = { Football: '⚽', Basketball: '🏀', Hockey: '🏒', Tennis: '🎾', Rugby: '🏉', 'Football US': '🏈', Baseball: '⚾', 'MMA / Boxe': '🥊' };
function ticketIco(t) {
  const sym = { won: '✓', lost: '✕', void: '↺', cashout: '€', review: '!' };
  const cls = ['won', 'lost', 'review', 'pending'].includes(t.status) ? t.status : '';
  return `<div class="ico ${cls}">${t.status === 'pending' ? (SPORT_ICO[t.sport] || '🎟️') : (sym[t.status] || '•')}</div>`;
}

function ticketTitle(t) {
  const sels = t.selections || [];
  if (!sels.length) return t.bookmaker ? `Ticket ${t.bookmaker}` : 'Ticket';
  if (sels.length === 1) return sels[0].event || sels[0].pick || 'Ticket';
  return `Combiné · ${sels.length} sélections`;
}

function ticketRow(t, opts) {
  const showMontante = !(opts && opts.showMontante === false);
  const b = bk(t.bankrollId);
  const settled = isSettled(t.status);
  const odds = oddsTxt(totalOdds(t));
  const when = settled && t.settledAt ? fmtDate(t.settledAt) : fmtDate(t.eventDate || t.createdAt);
  const sub = [showMontante ? (b ? b.name : 'Hors montante') : '', t.bookmaker, when].filter(Boolean).map(esc).join(' · ');
  const p = ticketProfit(t);
  const right = settled
    ? `<div class="amt">${t.status === 'void' ? '<span class="muted">Remboursé</span>' : signedMoney(p, b)}</div><div class="tiny muted">${money(t.stake, b)} @ ${odds}</div>`
    : `<div class="amt">${money(t.stake, b)}</div><div class="tiny muted">@ ${odds} → ${money(potentialReturn(t), b)}</div>`;
  return `<a class="item" href="#/t/${t.id}">${ticketIco(t)}
    <div class="grow"><div class="item-title">${esc(ticketTitle(t))}</div><div class="muted small">${sub}</div>${liveBadge(t)}${t.status === 'review' ? statusChip('review') : ''}</div>
    <div class="right">${right}</div></a>`;
}
const ticketRowNoMontante = (t) => ticketRow(t, { showMontante: false });

/** Ce qui demande une action, du plus important au moins important. */
function alertsFor() {
  const out = [];
  const now = Date.now();
  for (const b of activeBankrolls()) {
    const a = nextAction(b, S.transactions, S.tickets);
    if (a.kind === 'withdraw') out.push({ level: '', icon: '€', href: `#/b/${b.id}`, t: `Retire ${money(a.withdraw, b)}`, d: `${esc(b.name)} · relais avant le palier ${a.step}` });
  }
  for (const t of S.tickets) {
    const p = liveScores.get(t.id)?.proposal;
    if (p?.status && t.status === TICKET_STATUS.PENDING) out.push({ level: p.status === 'won' ? '' : 'v', icon: p.status === 'won' ? '✓' : '?', href: `#/t/${t.id}`, t: `Résultat trouvé : ${OUT_LABEL[p.status]} ?`, d: `${esc(ticketTitle(t))} · touche pour confirmer` });
  }
  for (const t of S.tickets) {
    if (t.status === TICKET_STATUS.REVIEW) out.push({ level: 'o', icon: '!', href: `#/t/${t.id}`, t: 'Résultat à vérifier', d: esc(ticketTitle(t)) });
    else if (t.status === TICKET_STATUS.PENDING && t.eventDate && !liveScores.get(t.id)?.proposal?.status && !liveScores.get(t.id)?.results.some((x) => x.game)) {
      const ev = new Date(t.eventDate).getTime();
      if (ev && now - ev > 3 * 3600e3) out.push({ level: 'v', icon: '⏱', href: `#/t/${t.id}`, t: 'Match sans doute terminé', d: `${esc(ticketTitle(t))} · indique le résultat de ${esc(t.bookmaker || 'ton bookmaker')}` });
    }
  }
  for (const b of activeBankrolls()) {
    if (b.dueDate && new Date(b.dueDate) < new Date()) out.push({ level: 'm', icon: '⌛', href: `#/b/${b.id}`, t: `${esc(b.name)} : échéance dépassée`, d: fmtDate(b.dueDate) });
  }
  return out;
}
const todoCard = (a) => `<a class="todo ${a.level}" href="${a.href}"><div class="ico">${a.icon}</div><div class="grow"><div class="t">${a.t}</div><div class="d">${a.d}</div></div><span class="go">›</span></a>`;

/** Carte « prochaine étape » d'une montante : une seule chose à faire, bien visible. */
/** Une montante est finie quand le dernier palier est perdu (cagnotte vide) ou que l'objectif est à l'abri. */
function finishReason(b) {
  const mine = S.tickets.filter((t) => t.bankrollId === b.id);
  if (!mine.length || mine.some((t) => !isSettled(t.status))) return '';
  const st = computeBankroll(b, S.transactions, S.tickets);
  if (st.goal && st.progress >= 1) return 'goal';
  if (!(st.available > 0.004) && mine.some((t) => t.status === 'lost')) return 'lost';
  return '';
}
/** Range d'office dans « Terminées » les montantes finies. */
function closeFinished() {
  let n = 0;
  for (const b of S.bankrolls) {
    if (b.status !== 'active' || b.reopened) continue;
    const why = finishReason(b);
    if (!why) continue;
    b.status = 'done'; b.finishedAt = new Date().toISOString(); b.finishReason = why; n += 1;
    log('montante_terminée', { bankrollId: b.id, summary: why === 'goal' ? 'objectif atteint' : 'dernier palier perdu' });
  }
  return n;
}
function doneCard(b) {
  const st = computeBankroll(b, S.transactions, S.tickets);
  const won = b.finishReason === 'goal' || (st.goal && st.progress >= 1);
  const net = round2(st.secured + st.available - st.netInvested);
  return `<section class="card next-card">
    <div class="kicker">Montante terminée${b.finishedAt ? ` · ${fmtDate(b.finishedAt)}` : ''}</div>
    <div class="title">${won ? 'Objectif atteint 🎉' : 'Le dernier palier est perdu'}</div>
    <div class="why">Mis à l'abri : <b class="pos">${money(st.secured, b)}</b> · bilan : <b class="${net >= 0 ? 'pos' : 'neg'}">${signedMoney(net, b)}</b>${st.available > 0.004 ? `<br>Il reste ${money(st.available, b)} sur ton compte ${esc(b.bookmakers?.[0] || '')} : retire-le ou garde-le pour la prochaine.` : ''}</div>
    <div class="row gap mt"><button class="btn primary grow" data-act="new-bankroll">Nouvelle montante</button>${st.available > 0.004 ? `<button class="btn grow" data-act="withdraw" data-id="${b.id}" data-amount="${st.available}">Retirer</button>` : ''}</div>
    <div class="note"><button class="linkish" data-act="unarchive" data-id="${b.id}">Ce n'est pas fini ? Remettre en cours</button></div></section>`;
}

function nextCard(b) {
  if (b.status === 'done') return doneCard(b);
  const a = nextAction(b, S.transactions, S.tickets);
  const st = computeBankroll(b, S.transactions, S.tickets);
  const odds = planOf(b).targetOdds;
  const card = (kicker, title, why, extra = '', btn = '', note = '') => `<section class="card next-card">
    <div class="kicker">${kicker}</div><div class="title">${title}</div>${why ? `<div class="why">${why}</div>` : ''}${extra}${btn}${note ? `<div class="note">${note}</div>` : ''}</section>`;
  switch (a.kind) {
    case 'open':
      return card(`Palier ${a.step} · en cours`, `${money(a.stake, b)} en jeu`,
        `Si c'est gagné : <b class="pos">${money(a.potential, b)}</b>${a.count > 1 ? ` · ${a.count} tickets` : ''}`,
        a.count > 1 ? `<p class="small warn">Plusieurs tickets dans la même montante : Piton calculera la suite quand tous seront réglés.</p><div class="list">${a.tickets.map(ticketRowNoMontante).join('')}</div>` : '',
        a.count > 1 ? '' : `<a class="btn violet" href="#/t/${a.ticket.id}">Indiquer le résultat</a>`);
    case 'withdraw': {
      const why = { recover: 'Ta cagnotte a doublé : tu récupères l\'argent sorti de ta poche.', secure: 'Ta cagnotte a doublé depuis le dernier relais : la moitié du gain passe à l\'abri.', goal: 'Tu as de quoi finir ton objectif : retire ce qu\'il manque.', bonus: `Ta cote ${oddsTxt(a.lastOdds)} a rapporté ${money(a.bonus, b)} de plus qu'à ${oddsTxt(a.target)} : on en profite, ce bonus passe à l'abri.` }[a.reason] || '';
      return card(`${a.lastWon ? `Palier ${a.lastWon.step} gagné ✓ · ` : ''}Relais`, `Retire ${money(a.withdraw, b)}`, why,
        `<div class="flow"><div><span class="lbl">Tu as</span><b>${money(a.available, b)}</b></div><span class="arr">→</span>
          <div class="out"><span class="lbl">Tu retires</span><b>${money(a.withdraw, b)}</b></div><span class="arr">→</span>
          <div><span class="lbl">Palier ${a.step}</span><b>${money(a.stake, b)}</b></div></div>`,
        `<div class="row gap"><button class="btn primary grow" data-act="plan-withdraw" data-id="${b.id}" data-amount="${a.withdraw}">J'ai retiré…</button><a class="btn grow" href="#/scan?b=${b.id}">Je ne retire rien</a></div>`,
        `Ce n'est qu'un conseil : retire plus ou moins (5 € au lieu de ${money(a.withdraw, b)}, ou 15 €…), Piton recalcule la suite. Le retrait se fait chez ton bookmaker.`);
    }
    case 'ready': {
      const n = a.nextRelayAt && a.stake > 0 && odds > 1 ? Math.max(1, Math.ceil(Math.log(a.nextRelayAt / a.stake) / Math.log(odds) - 1e-9)) : 0;
      return card(`Palier ${a.step}`, `Rejoue ${money(a.stake, b)}`,
        a.nextRelayAt ? `Prochain retrait quand ta cagnotte atteint <b>${money(a.nextRelayAt, b)}</b>${n ? ` · environ ${plural(n, 'palier')} à cote ${oddsTxt(odds)}` : ''}.` : '',
        '', `<a class="btn primary" href="#/scan?b=${b.id}">Ajouter mon ticket</a>`,
        'Joue seulement si un pari te plaît. Une journée sans pari, c\'est normal.');
    }
    case 'free': {
      const s = a.suggest || {};
      const sg = s.relay
        ? `<div class="suggest"><b>Suggestion de Piton :</b> retire <b class="pos">${money(s.withdraw, b)}</b>, rejoue ${money(s.stake, b)}. ${{ recover: 'Ta cagnotte a doublé : récupère ce que tu as sorti de ta poche.', secure: 'Ta cagnotte a doublé : mets la moitié du gain à l\'abri.', goal: 'Ça suffit pour finir ton objectif.', bonus: `Ta cote ${oddsTxt(s.lastOdds)} a rapporté ${money(s.bonus, b)} de plus que prévu : profites-en.` }[s.reason] || ''}</div>`
        : s.nextRelayAt ? `<div class="suggest"><b>Suggestion de Piton :</b> rejoue tout. Retrait conseillé quand ta cagnotte atteint <b>${money(s.nextRelayAt, b)}</b>.</div>` : '';
      return card(`Palier ${a.step} · Manuel`, `Cagnotte ${money(a.available, b)}`, 'Tu choisis ta mise et quand retirer.', sg,
        `<div class="row gap mt"><a class="btn primary grow" href="#/scan?b=${b.id}">Ajouter mon ticket</a><button class="btn grow" data-act="withdraw" data-id="${b.id}" ${s.relay ? `data-amount="${s.withdraw}"` : ''}>Retirer</button></div>`);
    }
    case 'lost':
      return card('Montante terminée', 'Le dernier palier est perdu', `Ce que tu as retiré reste à l'abri : <b class="pos">${money(st.secured, b)}</b>.`, '',
        `<button class="btn primary" data-act="new-bankroll">Nouvelle montante</button>`);
    default: return '';
  }
}

/** L'échelle : on monte, du premier palier (en bas) vers l'objectif (en haut). */
function ladder(b) {
  const d = dashboardStats(b, S.transactions, S.tickets);
  const a = nextAction(b, S.transactions, S.tickets);
  const proj = projectToGoal(b, S.transactions, S.tickets);
  const items = [];
  const past = d.history;
  const shown = past.slice(-4);
  const stLbl = { won: 'Gagné', lost: 'Perdu', void: 'Remboursé', cashout: 'Cash-out', pending: 'En cours', review: 'À vérifier' };
  for (const r of shown) {
    const cls = r.status === 'won' || r.status === 'cashout' ? 'won' : r.status === 'lost' ? 'lost' : '';
    if (r.status === 'pending' || r.status === 'review') continue;
    items.push(`<li class="${cls}"><div class="dot">${cls === 'won' ? '✓' : cls === 'lost' ? '✕' : r.palier}</div>
      <div class="info"><div class="l1">${money(r.stake, b)} → ${money(r.ret, b)}</div><div class="l2">Palier ${r.palier} · cote ${oddsTxt(r.odds)} · ${stLbl[r.status] || ''}</div></div>
      ${r.withdrawn ? `<span class="tag">Retiré ${money(r.withdrawn, b)}</span>` : ''}</li>`);
  }
  if (a.kind !== 'lost') {
    const l1 = { open: `${money(a.stake, b)} en jeu`, withdraw: `Rejoue ${money(a.stake, b)}`, ready: `Rejoue ${money(a.stake, b)}`, free: `Cagnotte ${money(a.available, b)}` }[a.kind] || '';
    const tag = { open: 'En cours', withdraw: 'Après le retrait', ready: 'À jouer', free: 'À jouer' }[a.kind];
    items.push(`<li class="now"><div class="dot">${a.step}</div><div class="info"><div class="l1">${l1}</div><div class="l2">Palier ${a.step} · maintenant</div></div><span class="tag v">${tag}</span></li>`);
  }
  const future = proj.rows.slice(1, 5);
  for (const r of future) {
    items.push(`<li class="plan"><div class="dot">${r.palier}</div><div class="info"><div class="l1">${money(r.stake, b)} → ${money(r.ret, b)}</div><div class="l2">Palier ${r.palier} · si gagné</div></div>
      ${r.relay ? `<span class="tag">${r.reason === 'bonus' ? 'Bonus' : 'Retrait'} ${money(r.withdraw, b)}</span>` : ''}</li>`);
  }
  const top = [];
  if (proj.rows.length > 5) top.push(`<li class="more">… encore ${plural(proj.rows.length - 5, 'palier')} jusqu'à l'objectif</li>`);
  if (b.goal) top.push(`<li class="plan goal"><div class="dot">🏁</div><div class="info"><div class="l1">Objectif ${money(b.goal, b)}</div><div class="l2">${proj.reachable ? `${plural(proj.paliers, 'palier')} gagnés d'affilée à ${proj.basis === 'played' ? `ta cote moyenne ${oddsTxt(proj.odds)}` : `cote ${oddsTxt(proj.odds)}`}` : 'Ce que tu veux mettre à l\'abri'}</div></div></li>`);
  const bottom = past.length > shown.length ? `<div class="more">${plural(past.length - shown.length, 'palier')} plus tôt</div>` : '';
  if (!items.length) return '';
  return `<ol class="ladder">${top.reverse().join('')}${items.reverse().join('')}</ol>${bottom}`;
}

/** Objectif : où j'en suis, en une barre et une phrase. */
function goalBlock(b) {
  const st = computeBankroll(b, S.transactions, S.tickets);
  if (!st.goal) return '';
  const proj = projectToGoal(b, S.transactions, S.tickets);
  let hint = '';
  if (st.progress >= 1) hint = '<span class="pos">Objectif atteint 🎉</span>';
  else if (proj.reachable) hint = `Encore <b>${plural(proj.paliers, 'palier')}</b> gagnés d'affilée à ${proj.basis === 'played' ? `ta cote moyenne ${oddsTxt(proj.odds)}` : `cote ${oddsTxt(proj.odds)}`}${proj.basis === 'played' && Math.abs(proj.odds - proj.target) >= 0.05 ? ` (au lieu de ${oddsTxt(proj.target)} prévue)` : ''} (chance : ${pct(proj.probability)}). Recalculé à chaque pari. Un palier perdu arrête tout : d'où les retraits à chaque relais.${b.mode === 'semi' ? ' En Manuel, ce ne sont que des suggestions.' : ''}`;
  else if (proj.reason !== 'lost') hint = 'Objectif trop loin pour être estimé (plus de 80 paliers).';
  return `<section class="card goal"><div class="line"><span class="muted">Objectif</span><span><b class="pos">${money(st.progressValue, b)}</b> <span class="muted">/ ${money(st.goal, b)} à l'abri</span></span></div>
    ${progressBar(st.progress)}<div class="hint">${hint}</div></section>`;
}

/** Tous les chiffres d'une montante, repliés par défaut. */
function montanteNumbers(b) {
  const d = dashboardStats(b, S.transactions, S.tickets);
  const cell = (label, value, cls = '') => `<div><span class="lbl">${label}</span><b class="${cls}">${value}</b></div>`;
  return `<details class="fold"><summary>Tous les chiffres <small>· ${plural(d.bets, 'pari')}</small></summary><div class="fold-body">
      <div class="dash-title">Paris</div>
      <div class="kv three">
        ${cell('Palier actuel', d.step)}${cell('Meilleur palier', d.bestPalier || '—')}${cell('Paris joués', d.bets)}
        ${cell('Gagnés', d.won, 'pos')}${cell('Perdus', d.lost, d.lost ? 'neg' : '')}${cell('En cours', d.open + d.review)}
        ${cell('Réussite', d.winRate === null ? '—' : `${Math.round(d.winRate * 100)} %`)}${cell('Cote moyenne', d.avgOdds ? oddsTxt(d.avgOdds) : '—')}${cell('Montantes lancées', d.runs)}
      </div>
      <div class="dash-title" style="margin-top:20px">Argent</div>
      <div class="kv">
        ${cell('Sorti de ta poche', money(d.netInvested, b))}${cell('À l\'abri (retiré)', money(d.secured, b), 'pos')}
        ${cell('Total misé', money(d.totalStaked, b))}${cell('Total gagné', money(d.totalReturned, b))}
        ${cell('En jeu', money(d.exposed, b))}${cell('Disponible', money(d.available, b))}
      </div>
      ${chartSVG(b)}
      <p class="tiny faint">Bilan réel = disponible + en jeu + à l'abri − sorti de ta poche. Les gains possibles des paris en cours ne sont jamais comptés.</p>
    </div></details>`;
}

// ---------------- Scores en direct (ESPN) ----------------
const liveScores = new Map(); // ticketId -> { results, proposal, at }
let lastScoreRun = 0; let scoreRunning = false;
const scoresOn = () => S.settings.autoScores !== false;

/** Cherche les scores des tickets en cours. Ne règle rien : propose seulement. */
async function refreshScores({ force = false } = {}) {
  if (!scoresOn() || scoreRunning || !navigator.onLine) return;
  if (!force && Date.now() - lastScoreRun < 60e3) return;
  scoreRunning = true; lastScoreRun = Date.now();
  try {
    const limit = Date.now() - 10 * 864e5;
    const list = S.tickets.filter((t) => t.status === TICKET_STATUS.PENDING && (t.selections || []).length
      && new Date(t.eventDate || t.createdAt || 0).getTime() > limit);
    let linked = false;
    for (const t of list) {
      const r = await checkTicket(t);
      r.results.forEach((x, i) => { const s = t.selections[i]; if (x.link && !s.espn) { s.espn = x.link; linked = true; } });
      liveScores.set(t.id, { ...r, at: Date.now() });
    }
    if (await aiAvailable() && aiSearch()) {
      for (const t of list) {
        if (!t.aiFind && !liveScores.get(t.id)?.results.some((x) => x.game) && !(t.aiFindErr > Date.now() - 6 * 3600e3)) {
          try { await aiFind(t); linked = true; } catch (e) { t.aiFindErr = Date.now(); aiLastError = e.message; linked = true; if (aiSearchRefused(e) || /Limite/.test(e.message)) break; }
        }
      }
      for (const t of list) {
        if (liveScores.get(t.id)?.proposal?.status || !aiDue(t)) continue;
        try { await aiCheck(t); linked = true; } catch (e) { if (aiSearchRefused(e)) { linked = true; break; } if (/Limite/.test(e.message)) break; }
      }
    }
    list.forEach(mergeAi);
    if (linked) await persist();
    // On ne redessine pas sous les doigts de l'utilisateur (formulaire ou feuille ouverte).
    if (!draft && $('#sheet').hidden && !document.activeElement?.matches?.('input, textarea, select')) render();
  } finally { scoreRunning = false; }
}

const OUT_LABEL = { won: 'gagné', lost: 'perdu', void: 'remboursé', review: 'à vérifier' };
function scoreText(x) {
  const g = x.game; if (!g) return '';
  const [na, nb] = splitEvent(x.sel.event) || [g.home.names[0], g.away.names[0]];
  const A = x.flip ? g.away : g.home; const B = x.flip ? g.home : g.away;
  const sc = g.sport === 'tennis'
    ? A.sets.map((v, i) => `${v}-${B.sets[i] ?? ''}`).join(' ')
    : A.score != null ? `${A.score} - ${B.score}` : '';
  return `${esc(na)} ${sc ? `<b>${sc}</b>` : 'vs'} ${esc(nb)}`;
}
function stateText(g) {
  if (!g) return '';
  if (/POSTPONED|CANCEL|ABANDON|SUSPEND/i.test(g.statusName)) return '<span class="warn">Reporté / annulé</span>';
  if (g.state === 'in') return `<span class="live">● ${esc(g.detail || 'En cours')}</span>`;
  if (g.completed) return `Terminé${wentLong(g) ? ` (${esc(g.detail)})` : ''}`;
  return `À venir · ${fmtDateTime(g.date)}`;
}
/** Petit badge sur les lignes de tickets. */
function liveBadge(t) {
  const L = liveScores.get(t.id); if (!L || isSettled(t.status)) return '';
  if (L.proposal.status) return `<div class="small pos">Résultat trouvé : ${OUT_LABEL[L.proposal.status]} ?</div>`;
  const r = L.results.find((x) => x.game);
  if (!r) return '';
  if (r.game.state === 'in') return `<div class="small live">● ${scoreText(r)} · ${esc(r.game.detail)}</div>`;
  return '';
}
/** Section « Score » de la page d'un ticket. */
/** Sélections : un seul bloc par match, les choix en dessous (MyCombi = plusieurs choix sur un match). */
function selectionsList(sels) {
  const groups = [];
  for (const s of sels) {
    const k = (s.event || '—').trim().toLowerCase();
    const g = groups.find((x) => x.k === k);
    if (g) g.items.push(s); else groups.push({ k, event: s.event || '—', items: [s] });
  }
  return `<div class="list">${groups.map((g) => `<div class="item"><div class="grow"><div class="item-title">${esc(g.event)}</div>
    <div class="picks">${g.items.map((s) => `<div class="pick"><div class="grow"><b>${esc(s.pick || '—')}</b>${s.market ? `<span class="muted small">${esc(s.market)}</span>` : ''}</div>${s.odds ? `<span class="amt">${oddsTxt(s.odds)}</span>` : ''}</div>`).join('')}</div></div></div>`).join('')}</div>`;
}
/** Résultat trouvé automatiquement (ESPN ou IA) : à confirmer, affiché en haut. */
function proposalBox(t) {
  if (!scoreVisible(t)) return '';
  const p = liveScores.get(t.id)?.proposal;
  if (!p?.status) return '';
  return `<section class="card proposal">
      <div><b>Résultat trouvé : ${OUT_LABEL[p.status]}</b>${p.why ? `<div class="small muted">${esc(p.why)}</div>` : ''}${p.by === 'ai' ? '<div class="tiny faint">Trouvé par l\'IA avec une recherche Google</div>' : ''}</div>
      <p class="small muted">Vérifie que c'est bien ce qu'affiche ${esc(t.bookmaker || 'ton bookmaker')}, puis confirme. Rien n'est enregistré sans toi.</p>
      <button class="btn primary" data-act="settle" data-id="${t.id}" data-s="${p.status}">Confirmer : ${OUT_LABEL[p.status]}</button></section>`;
}
function scoreSection(t) {
  if (!scoreVisible(t)) return '';
  const L = liveScores.get(t.id);
  if (!L) return '<details class="fold score-fold"><summary>Score en direct <small>· recherche…</small></summary></details>';
  const rows = L.results.map((x, i) => `<div class="item"><div class="grow"><div>${x.game ? scoreText(x) : esc(x.sel.event || '—')}</div>
      <div class="small muted">${x.game ? `${stateText(x.game)} · ${esc(x.game.leagueName || '')}` : esc(x.why || '')}${x.game && x.game.completed ? ` · ta sélection : <b>${x.outcome ? OUT_LABEL[x.outcome] : `à vérifier (${esc(x.why || '')})`}</b>` : ''}</div></div>
      ${x.game ? `<button class="btn small ghost" data-act="score-reject" data-id="${t.id}" data-i="${i}" title="Ce n'est pas le bon match">✕</button>` : (x.sel.espnReject || []).length ? `<button class="btn small ghost" data-act="score-unreject" data-id="${t.id}" data-i="${i}">Remettre</button>` : ''}</div>`).join('');
  const found = L.results.some((x) => x.game);
  const ai = t.ai;
  const f = t.aiFind;
  const stLbl = { live: ' · en cours', finished: ' · terminé', postponed: ' · reporté' };
  const hintBox = `<div class="hint-box"><label class="small">Aide l'IA <span class="muted">(facultatif)</span>
      <textarea id="ai-hint" rows="2" placeholder="Ex. : Euroligue, match à Dubaï ce soir. Francisco joue au Panathinaïkos.">${esc(t.aiHint || '')}</textarea></label>
      <button class="btn small" data-act="ai-find" data-id="${t.id}">🔎 ${f ? 'Relancer la recherche' : 'Chercher le match'}</button></div>`;
  const matchBlock = !aiSearch() ? '' : `<div class="sec">Le match</div><section class="card">
    ${!f && t.aiFindErr ? `<div class="match-ai ko"><div class="mi">!</div><div class="grow"><b>Recherche impossible pour l'instant</b><div class="small muted">${esc(aiLastError || 'L\'IA n\'a pas répondu.')}</div></div></div>`
      : !f ? '<div class="match-ai"><div class="mi">…</div><div class="grow"><b>L\'IA va chercher le match</b><div class="small muted">Dans quelques secondes, ou touche le bouton.</div></div></div>'
      : f.found ? `<div class="match-ai ok"><div class="mi">✓</div><div class="grow"><b>Match trouvé</b>
          <div class="small">${esc([f.home && f.away ? `${f.home} - ${f.away}` : '', f.competition].filter(Boolean).join(' · '))}</div>
          <div class="small muted">${f.date ? esc(fmtDateTime(f.date)) : ''}${stLbl[f.status] || ''}</div>${f.note ? `<div class="tiny faint">${esc(f.note)}</div>` : ''}</div></div>`
      : `<div class="match-ai ko"><div class="mi">?</div><div class="grow"><b>L'IA n'est pas sûre du match</b><div class="small muted">${esc(f.note || 'Précise-lui la compétition, la date ou les équipes.')}</div></div></div>`}
    ${f && f.found ? `<details class="more-filters"><summary>Préciser à l'IA</summary>${hintBox}</details>` : hintBox}
  </section>`;
  const aiRows = ai ? ai.results.map((x, i) => `<div class="item"><div class="grow"><div>${esc(t.selections[i]?.event || '—')}${x.score ? ` · <b>${esc(x.score)}</b>` : ''}</div>
      <div class="small muted">${esc(t.selections[i]?.pick || '')} : <b>${x.outcome ? OUT_LABEL[x.outcome] : 'pas encore trouvé'}</b>${x.why ? ` — ${esc(x.why)}` : ''}</div></div></div>`).join('') : '';
  const aiBlock = aiSearch() ? `<div class="sec">Résultat par l'IA <button data-act="ai-check" data-id="${t.id}">Chercher maintenant</button></div>
    ${ai ? `<div class="list">${aiRows}</div><p class="tiny faint">Dernière recherche : ${fmtDateTime(new Date(ai.at).toISOString())}${ai.sources.length ? ` · sources : ${ai.sources.map((x) => `<a href="${esc(x.uri)}" target="_blank" rel="noopener">${esc(x.title)}</a>`).join(', ')}` : ''}</p>`
      : '<p class="small muted">L\'IA cherchera le résultat sur Google environ 2 h 30 après le début du match.</p>'}` : '';
  return `${matchBlock}
    ${found || !aiSearch() ? `<details class="fold score-fold" ${found ? 'open' : ''}><summary>Score en direct <small>· ${found ? 'ESPN' : 'pas trouvé sur ESPN'}</small></summary><div class="fold-body"><div class="list">${rows}</div>
      <div class="row between mt"><p class="tiny faint" style="margin:0">ESPN (source publique non officielle). Mauvais match ? Touche ✕.</p><button class="btn small ghost" data-act="score-refresh" data-id="${t.id}">Actualiser</button></div></div></details>` : ''}
    ${aiBlock}`;
}
/** Numéro du palier de ce pari dans sa montante (réglé : son rang ; en cours : le palier actuel). */
function palierOfTicket(b, t) {
  if (isSettled(t.status)) { const r = palierHistory(b, S.transactions, S.tickets).find((x) => x.ticket.id === t.id); return r ? String(r.palier) : "—"; }
  const step = nextAction(b, S.transactions, S.tickets).step;
  return step ? String(step) : "—";
}
const scoreVisible = (t) => scoresOn() && !isSettled(t.status) && (t.selections || []).length > 0;

// ---------------- Notifications (serveur Cloudflare) ----------------
const PUSH_DEFAULT = ''; // adresse du serveur, remplie après la mise en ligne
const pushServer = () => (S.settings.pushServer || PUSH_DEFAULT).replace(/\/+$/, '');
const b64uBytes = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4)), (c) => c.charCodeAt(0));
function pushToken() {
  if (!S.settings.pushToken) {
    let s = ''; for (const b of crypto.getRandomValues(new Uint8Array(24))) s += String.fromCharCode(b);
    S.settings.pushToken = btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  return S.settings.pushToken;
}
async function pushApi(path, body) {
  const res = await fetch(pushServer() + path, {
    method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json', 'x-piton-token': pushToken(), ...(S.settings.backupId ? { 'x-piton-backup': S.settings.backupId } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Erreur ${res.status}`);
  return data;
}
// ---------------- IA (Gemini gratuit, via ton serveur) ----------------
let aiLastError = '';
let aiState = null; // null = pas encore demandé au serveur
const aiOn = () => S.settings.aiOff !== true;
/** Recherche Google par l'IA : coupée d'office si Google la refuse (offre gratuite). */
const aiSearch = () => !!aiState && S.settings.aiSearchOff !== true;
function aiSearchRefused(e) { if (/pas gratuite/.test(e.message)) { S.settings.aiSearchOff = true; return true; } return false; }
async function aiAvailable() {
  if (!aiOn() || !pushServer() || !navigator.onLine) return false;
  if (!S.settings.pushToken) { pushToken(); await persist(); } // jeton de ce téléphone, gardé pour la suite
  if (aiState !== null) return aiState;
  try { const d = await (await fetch(`${pushServer()}/`)).json(); aiState = !!d.ai; } catch { return false; }
  return aiState;
}
/** Capture réduite (texte toujours lisible) et convertie en JPEG base64 pour l'IA. */
async function imageForAi(blob) {
  const bmp = await createImageBitmap(blob);
  const k = Math.min(1, 2000 / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas'); c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
  c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
  const jpg = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.85));
  const buf = new Uint8Array(await jpg.arrayBuffer());
  let s = ''; for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return { image: btoa(s), mime: 'image/jpeg' };
}
/** L'IA cherche le résultat environ 2 h 30 après le début, puis réessaie (40 min, puis 4 h), pendant 4 jours. */
function aiDue(t, now = Date.now()) {
  const start = new Date(t.eventDate || t.createdAt || 0).getTime();
  if (!start || now < start + (t.eventDate ? 2.5 : 3) * 3600e3 || now > start + 4 * 864e5) return false;
  const x = t.ai; if (!x) return true;
  if (x.proposal?.status) return false;
  return now - x.at > (x.tries < 6 ? 40 * 60e3 : 4 * 3600e3);
}
const aiTicket = (t) => ({
  sport: t.sport, competition: t.competition || t.aiFind?.competition || '', bookmaker: t.bookmaker, eventDate: t.eventDate || t.aiFind?.date || '',
  createdAt: t.createdAt, hint: t.aiHint || '', selections: t.selections.map(({ event, market, pick }) => ({ event, market, pick })),
});
/** Avant le match : l'IA cherche le match sur Google et dit si elle l'a trouvé. */
async function aiFind(t) {
  const r = await pushApi('/ai/find', { ticket: aiTicket(t) });
  t.aiFind = { at: Date.now(), found: r.found, competition: r.competition, home: r.home, away: r.away, date: r.date, status: r.status, note: r.note, sources: r.sources || [] };
  if (r.found && r.date && !t.eventDate) t.eventDate = r.date;       // l'heure du match sert à savoir quand chercher le résultat
  if (r.found && r.competition && !t.competition) t.competition = r.competition;
}
async function aiCheck(t) {
  const r = await pushApi('/ai/check', { ticket: aiTicket(t) });
  t.ai = { at: Date.now(), tries: (t.ai?.tries || 0) + 1, results: r.results, proposal: r.proposal, sources: r.sources || [] };
}
/** Ajoute la proposition de l'IA quand ESPN n'a rien trouvé. */
function mergeAi(t) {
  const L = liveScores.get(t.id) || { results: [], proposal: { status: null } };
  if (!L.proposal.status && t.ai?.proposal?.status) L.proposal = { ...t.ai.proposal, by: 'ai' };
  liveScores.set(t.id, L);
}

const isInstalled = () => window.matchMedia?.('(display-mode: standalone)').matches || navigator.standalone === true;

async function enablePush() {
  if (!pushServer()) { toast('Indique d\'abord l\'adresse du serveur.'); return; }
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
    toast(isInstalled() ? 'Ce téléphone ne gère pas les notifications web (iOS 16.4 minimum).' : 'Sur iPhone, ouvre Piton depuis son icône sur l\'écran d\'accueil, puis réessaie.', 6000);
    return;
  }
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') { toast('Notifications refusées. Tu peux les autoriser dans Réglages iPhone → Notifications → Piton.', 6000); return; }
  try {
    const reg = await navigator.serviceWorker.ready;
    const { publicKey } = await pushApi('/vapid');
    const sub = (await reg.pushManager.getSubscription()) || await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64uBytes(publicKey) });
    await pushApi('/register', { subscription: sub.toJSON() });
    S.settings.pushServer = pushServer(); S.settings.pushOn = true; await persist();
    await syncWatch(true);
    toast('Notifications activées ✓'); render();
  } catch (e) { toast(`Échec : ${e.message}`, 6000); }
}
async function disablePush() {
  try { const reg = await navigator.serviceWorker.ready; await (await reg.pushManager.getSubscription())?.unsubscribe(); } catch { /* déjà désinscrit */ }
  S.settings.pushOn = false; await persist(); toast('Notifications désactivées.'); render();
}

/** Envoie au serveur la liste des tickets en cours déjà reliés à un match (rien d'autre). */
let lastWatch = ''; let watchTimer = null;
async function syncWatch(force = false) {
  if (!S.settings.pushOn || !pushServer() || !navigator.onLine) return;
  const tickets = S.tickets.filter((t) => t.status === TICKET_STATUS.PENDING && (t.selections || []).some((s) => s.espn))
    .map((t) => ({ id: t.id, title: ticketTitle(t), selections: (t.selections || []).map((s) => ({ event: s.event, market: s.market, pick: s.pick, espn: s.espn || null })) }));
  const body = JSON.stringify(tickets);
  if (!force && body === lastWatch) return;
  try { await pushApi('/watch', { tickets }); lastWatch = body; } catch { /* hors ligne : on réessaiera */ }
}
const scheduleWatch = () => { clearTimeout(watchTimer); watchTimer = setTimeout(() => syncWatch(), 1500); };

function pushSettings() {
  const on = S.settings.pushOn;
  return `<section class="card"><h3>Notifications</h3>
    <p class="small">Même quand Piton est fermé, ton serveur regarde les scores de tes tickets toutes les 5 minutes et te prévient quand un résultat est connu. Tu confirmes ensuite dans Piton.</p>
    ${!isInstalled() ? '<p class="small warn">Sur iPhone, les notifications ne marchent que si Piton est ouvert depuis son icône sur l\'écran d\'accueil.</p>' : ''}
    <div class="row gap wrap">
      ${on ? '<button class="btn" data-act="push-test">Envoyer un test</button><button class="btn ghost" data-act="push-off">Désactiver</button>'
        : '<button class="btn primary" data-act="push-on">Activer les notifications</button>'}
    </div>
    <p class="small muted">${on ? 'Activées sur ce téléphone.' : 'Désactivées.'} Pour le suivi, le serveur ne reçoit que les matchs de tes tickets en cours et ton choix.</p></section>`;
}

// ---------------- Sauvegarde en ligne (chiffrée) ----------------
const okServer = (u) => /^https:\/\//.test(u) || /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(u); // http : tests sur ce PC uniquement
const backupOn = () => !!S.settings.backupCode;
const backupAt = () => Number(localStorage.getItem('piton-backup-at') || 0);
let backupTimer = null; let lastBackupHash = ''; let backupBusy = false;

async function backupNow({ quiet = true } = {}) {
  if (!backupOn() || !pushServer() || !navigator.onLine || backupBusy) return false;
  backupBusy = true;
  try {
    const keys = await deriveKeys(S.settings.backupCode);
    const payload = backupPayload(S);
    const hash = await db.sha256(new Blob([JSON.stringify(payload.state)]));
    if (quiet && hash === lastBackupHash) return true;
    const res = await fetch(`${pushServer()}/backup`, {
      method: 'PUT', headers: { 'content-type': 'application/json', 'x-piton-backup': keys.id },
      body: JSON.stringify(await seal(payload, keys)),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Erreur ${res.status}`);
    lastBackupHash = hash; localStorage.setItem('piton-backup-at', String(Date.now()));
    if (!quiet) toast('Sauvegarde envoyée ✓');
    return true;
  } catch (e) {
    if (!quiet) toast(`Échec de la sauvegarde : ${e.message}`, 6000);
    return false;
  } finally { backupBusy = false; }
}
const scheduleBackup = () => { if (!backupOn()) return; clearTimeout(backupTimer); backupTimer = setTimeout(() => backupNow(), 15e3); };

const codeBox = (code) => `<div class="code-box"><code>${esc(code)}</code><button class="btn small" data-x="copy">Copier</button></div>`;
function bindCopy(el, code) {
  el.addEventListener('click', async (e) => {
    if (e.target.closest('[data-x="copy"]')) {
      try { await navigator.clipboard.writeText(code); toast('Code copié. Colle-le dans tes notes.'); } catch { toast('Copie impossible : recopie le code à la main.'); }
    }
  });
}

/** Affiche le nouveau code ; l'utilisateur doit confirmer l'avoir noté. */
function newCodeSheet(code) {
  return new Promise((resolve) => {
    openSheet(`<h2>Ton code de récupération</h2>
      <div class="sheet-body"><p>Note-le maintenant (Notes, capture d'écran…). C'est la <b>seule</b> façon de récupérer tes données sur une nouvelle installation.</p>
      ${codeBox(code)}
      <p class="small warn">Si tu perds ce code, personne ne pourra récupérer ta sauvegarde : elle est chiffrée avec lui.</p>
      <label class="check small"><input type="checkbox" data-x="noted"> J'ai noté mon code</label></div>
      <div class="row gap"><button class="btn ghost grow" data-x="no">Annuler</button><button class="btn primary grow" data-x="yes" disabled>Activer</button></div>`, (el) => {
      bindCopy(el, code);
      el.querySelector('[data-x="noted"]').addEventListener('change', (e) => { el.querySelector('[data-x="yes"]').disabled = !e.target.checked; });
      el.addEventListener('click', (e) => {
        const x = e.target.closest('button[data-x]')?.dataset.x;
        if (x === 'yes' || x === 'no') { closeSheet(); resolve(x === 'yes'); }
      });
    });
    $('#sheet .sheet-backdrop').addEventListener('click', () => resolve(false), { once: true });
  });
}

async function enableBackup() {
  if (!pushServer()) { toast('Indique d\'abord l\'adresse de ton serveur.'); return; }
  const code = newCode();
  if (!(await newCodeSheet(code))) return;
  toast('Préparation de la sauvegarde…');
  const keys = await deriveKeys(code);
  S.settings.backupCode = code; S.settings.backupId = keys.id;
  if (!(await backupNow({ quiet: false }))) { delete S.settings.backupCode; delete S.settings.backupId; await db.saveState(S); render(); return; }
  S.settings.pushToken = keys.token; // les notifications suivent désormais le code
  await persist();
  if (S.settings.pushOn) await reRegisterPush();
  render();
}

async function reRegisterPush() {
  try {
    const sub = await (await navigator.serviceWorker.ready).pushManager.getSubscription();
    if (sub) { await pushApi('/register', { subscription: sub.toJSON() }); await syncWatch(true); }
  } catch { /* on réessaiera à la prochaine activation */ }
}

function showCodeSheet() {
  const code = S.settings.backupCode;
  openSheet(`<h2>Code de récupération</h2><div class="sheet-body"><p>Garde-le en lieu sûr : il donne accès à toutes tes données.</p>${codeBox(code)}</div>
    <button class="btn grow" data-act="close-sheet">Fermer</button>`, (el) => bindCopy(el, code));
}

function restoreSheet() {
  openSheet(`<h2>Restaurer avec mon code</h2>
    <form id="restore-form" class="form sheet-body">
      <label>Adresse du serveur<input name="server" value="${esc(pushServer())}" placeholder="https://piton-notifs.….workers.dev" autocomplete="off" required></label>
      <label>Code de récupération<input name="code" placeholder="XXXX-XXXX-XXXX-XXXX-XXXX" autocomplete="off" autocapitalize="characters" spellcheck="false" required></label>
      <p class="small muted">Les captures de tickets ne font pas partie de la sauvegarde en ligne ; tout le reste revient.</p>
      <div class="row gap"><button type="button" class="btn ghost grow" data-act="close-sheet">Annuler</button><button class="btn primary grow">Restaurer</button></div>
    </form>`, (el) => {
    el.querySelector('#restore-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const f = new FormData(e.target);
      const server = String(f.get('server') || '').trim().replace(/\/+$/, '');
      const code = normCode(f.get('code'));
      if (!okServer(server)) { toast('L\'adresse doit commencer par https://'); return; }
      if (!code) { toast('Code invalide : 20 caractères, ex. 7KQ2-M9XA-…'); return; }
      const btn = e.target.querySelector('button.primary'); btn.disabled = true; btn.textContent = 'Recherche…';
      try {
        const keys = await deriveKeys(code);
        const res = await fetch(`${server}/backup`, { headers: { 'x-piton-backup': keys.id } });
        if (res.status === 404) throw new Error('Aucune sauvegarde pour ce code. Vérifie-le.');
        if (!res.ok) throw new Error(`Serveur injoignable (${res.status})`);
        const data = await openBackup(await res.json(), keys);
        if (data.app !== 'Piton' || !data.state) throw new Error('Sauvegarde invalide');
        closeSheet();
        if (S.bankrolls.length || S.tickets.length) {
          const ok = await confirmSheet({ title: 'Remplacer les données ?', body: `<p>Les données actuelles de ce téléphone seront remplacées par la sauvegarde du ${esc(fmtDateTime(data.savedAt))}.</p>`, ok: 'Remplacer', danger: true });
          if (!ok) return;
        }
        S = { ...db.emptyState(), ...data.state, settings: { ...data.state.settings, pushServer: server, backupCode: code, backupId: keys.id, pushToken: keys.token, pushOn: false } };
        await persist();
        lastBackupHash = await db.sha256(new Blob([JSON.stringify(backupPayload(S).state)]));
        localStorage.setItem('piton-backup-at', String(Date.parse(data.savedAt) || Date.now()));
        toast('Données restaurées ✓ Réactive les notifications dans Réglages.', 6000);
        location.hash = '#/'; render();
      } catch (err) {
        toast(err.message, 6000); btn.disabled = false; btn.textContent = 'Restaurer';
      }
    });
  });
}

function backupSettings() {
  const at = backupAt();
  return `<section class="card"><h3>Sauvegarde en ligne</h3>
    <p class="small">Une copie de tes données part sur ton serveur à chaque changement, <b>chiffrée sur ce téléphone</b> avec ton code de récupération : personne d'autre ne peut la lire. Avec le code, tu récupères tout sur une nouvelle installation.</p>
    ${backupOn() ? `<p class="small">Active · dernière sauvegarde : <b>${at ? esc(fmtDateTime(new Date(at).toISOString())) : 'en attente'}</b></p>
      <div class="row gap wrap"><button class="btn" data-act="backup-now">Sauvegarder maintenant</button><button class="btn" data-act="backup-code">Voir mon code</button><button class="btn ghost" data-act="backup-off">Désactiver</button></div>`
      : `<div class="row gap wrap"><button class="btn primary" data-act="backup-on">Activer la sauvegarde en ligne</button><button class="btn" data-act="backup-restore">Restaurer avec mon code</button></div>`}
    <p class="small muted">Les captures de tickets restent sur le téléphone (trop lourdes) ; tous les chiffres sont sauvegardés.</p></section>`;
}

const serverSettings = () => `<section class="card"><h3>Ton serveur Piton</h3>
    <p class="small muted">Sert aux notifications, à la sauvegarde en ligne et à l'IA.</p>
    <label class="small">Adresse du serveur<input data-input="push-server" value="${esc(pushServer())}" placeholder="https://piton-notifs.….workers.dev"></label></section>
  <section class="card"><h3>IA (Google Gemini, gratuit)</h3>
    <p class="small">${!aiOn() ? 'Désactivée.' : aiState ? (aiSearch() ? '<span class="pos">Active ✓</span> : elle lit tes captures et cherche les résultats sur Google.' : '<span class="pos">Active ✓</span> pour lire tes captures. Résultats : ESPN, ou à la main.') : aiState === false ? 'Pas encore configurée sur ton serveur (clé Gemini manquante).' : 'Vérification…'}</p>
    <p class="tiny faint">Avec l'IA, tes captures de tickets et tes paris sont envoyés à Google. Offre gratuite : Google peut s'en servir pour améliorer ses produits. Piton propose toujours, c'est toi qui confirmes.</p>
    ${aiState && S.settings.aiSearchOff ? '<p class="tiny faint">Recherche des résultats sur Google coupée : Google ne l\'offre plus gratuitement aux nouveaux comptes. Si tu actives un jour la facturation sur Google AI Studio (5 000 recherches offertes par mois, Piton se limite à 150 par jour), touche « Réessayer ».</p><button class="btn small ghost" data-act="ai-search-retry">Réessayer la recherche Google</button> ' : ''}
    <button class="btn small" data-act="toggle-ai">${aiOn() ? 'Désactiver l\'IA' : 'Activer l\'IA'}</button></section>`;

// ---------------- Écrans ----------------
const views = {};

/** Une ligne « prochaine étape » pour les cartes de montante. */
function nextLine(b, a = nextAction(b, S.transactions, S.tickets)) {
  return {
    open: () => `Palier ${a.step} en cours · <b>${money(a.stake, b)}</b> en jeu`,
    withdraw: () => `<span class="pos">Retire ${money(a.withdraw, b)}</span> puis rejoue <b>${money(a.stake, b)}</b>`,
    ready: () => `Rejoue <b>${money(a.stake, b)}</b>${a.nextRelayAt ? ` · retrait à ${money(a.nextRelayAt, b)}` : ''}`,
    free: () => `Manuel · tu décides`,
    lost: () => 'Montante terminée',
  }[a.kind]();
}

function montanteCard(b) {
  const a = nextAction(b, S.transactions, S.tickets);
  const st = computeBankroll(b, S.transactions, S.tickets);
  const archived = b.status === 'archived';
  return `<div class="swipe">
    <div class="swipe-actions">
      <button class="sa-edit" data-act="edit-bankroll" data-id="${b.id}"><i>✎</i>Modifier</button>
      ${archived ? `<button class="sa-back" data-act="unarchive" data-id="${b.id}"><i>↺</i>Remettre</button>` : `<button class="sa-del" data-act="archive" data-id="${b.id}"><i>🗑</i>Archiver</button>`}
    </div>
    <a class="mcard ${a.kind === 'withdraw' ? 'action' : ''} ${b.status !== 'active' ? 'off' : ''}" href="#/b/${b.id}">
    ${ring(relayProgress(b, a), { size: 58, stroke: 6, label: a.kind === 'lost' ? '✕' : String(st.step), sub: 'PALIER' })}
    <div class="grow"><div class="name">${esc(b.name)}</div><div class="next">${nextLine(b, a)}</div></div>
    <div class="amt"><b>${money(pot(st), b)}</b><span>cagnotte</span></div></a></div>`;
}

const settingsBtn = '<a class="icon-btn push" href="#/settings" aria-label="Réglages"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg></a>';

views.home = () => {
  const act = activeBankrolls();
  let secured = 0; let exposed = 0; let net = 0;
  for (const b of act) {
    const d = dashboardStats(b, S.transactions, S.tickets);
    secured += d.secured; exposed += d.exposed; net += d.netProfit;
  }
  const open = S.tickets.filter((t) => !isSettled(t.status)).sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
  const todos = alertsFor();
  const c = S.settings.currency;
  const bank = listBookmakers(S).length ? allAccounts(S).total.balance : null;
  const head = `<header class="top"><h1 class="brand"><img src="icons/logo-mark-128.png?v=4" alt="" width="40" height="40"><img class="wordmark" src="icons/wordmark.png?v=1" alt="Piton" width="102" height="26"></h1>${settingsBtn}</header>`;
  if (!S.bankrolls.length) {
    return `${head}<section class="card hero"><div class="eyebrow">Bienvenue</div><div class="big" style="margin:6px 0">Lance ta première montante</div>
      <p style="position:relative;z-index:1;color:rgba(243,239,254,.8)">Piton calcule tes paliers et te dit quand mettre de l'argent à l'abri. C'est toi qui joues et qui retires.</p>
      <div class="row gap mt" style="position:relative;z-index:1"><button class="btn primary grow" data-act="new-bankroll">Créer une montante</button></div></section>
      <button class="btn ghost block" data-act="backup-restore">J'ai un code de récupération</button>`;
  }
  return `${head}
    <section class="card hero">
      <div class="eyebrow">Bilan de tes montantes</div>
      <div class="huge">${signedMoney(net, null).replace('class="pos"', 'style="color:var(--pista)"')}</div>
      <div class="hero-stats">
        <div><span class="lbl">À l'abri</span><b>${fmtMoney(secured, c)}</b></div>
        <div><span class="lbl">En jeu</span><b>${fmtMoney(exposed, c)}</b></div>
        ${bank != null ? `<a href="#/books" style="flex:1;display:block;background:rgba(12,9,22,.32);border:1px solid rgba(255,255,255,.08);border-radius:14px;padding:10px 12px"><span class="lbl">Bankroll ›</span><b>${fmtMoney(bank, c)}</b></a>` : ''}
      </div>
    </section>
    ${todos.length ? `<div class="sec">À faire <span class="count">${todos.length}</span></div>${todos.map(todoCard).join('')}` : ''}
    ${act.length ? `<div class="sec">Mes montantes <a href="#/bankrolls">Tout voir</a></div>${act.map(montanteCard).join('')}` : `<div class="sec">Mes montantes</div><button class="btn block" data-act="new-bankroll">＋ Nouvelle montante</button>`}
    ${open.length ? `<div class="sec">Paris en cours <span class="count">${open.length}</span></div><div class="list">${open.map(ticketRow).join('')}</div>` : ''}`;
};

views.bankrolls = () => {
  const groups = ['active', 'paused', 'done', 'archived'];
  const label = { active: 'En cours', paused: 'En pause', done: 'Terminées', archived: 'Archivées' };
  return `<header class="top"><h1>Montantes</h1><button class="btn small primary push" data-act="new-bankroll">＋ Nouvelle</button></header>
    ${groups.map((g) => {
      const list = S.bankrolls.filter((b) => b.status === g);
      if (!list.length) return '';
      if (g === 'archived') return `<details class="fold"><summary>Archivées <small>· ${list.length}</small></summary><div class="fold-body"><p class="tiny faint" style="margin:0 2px 10px">Glisse une montante vers la gauche pour la remettre en cours.</p>${list.map((b) => montanteCard(b)).join('')}</div></details>`;
      return `<div class="sec">${label[g]} <span class="count">${list.length}</span></div>${list.map(montanteCard).join('')}`;
    }).join('') || '<section class="card empty"><p class="muted">Aucune montante pour l\'instant.</p><button class="btn primary" data-act="new-bankroll">Créer une montante</button></section>'}
    <p class="tiny faint center mt">Seuls les paris rattachés à une montante y sont comptés. Tes autres paris restent « hors montante ».</p>`;
};

function chartSVG(b) {
  const txs = S.transactions.filter((t) => t.bankrollId === b.id).sort((x, y) => x.date.localeCompare(y.date));
  if (txs.length < 2) return '';
  let avail = 0; let secured = 0; const open = {};
  const pts = [];
  for (const t of txs) {
    switch (t.type) {
      case TX.STAKE: avail -= t.amount; open[t.ticketId] = (open[t.ticketId] || 0) + t.amount; break;
      case TX.SETTLEMENT:
        avail += t.amount;
        if (t.reversal) open[t.ticketId] = tk(t.ticketId)?.stake || 0; else open[t.ticketId] = 0;
        break;
      case TX.WITHDRAWAL: avail -= t.amount; secured += t.amount; break;
      case TX.TRANSFER_OUT: avail -= t.amount; break;
      default: avail += t.amount;
    }
    const value = avail + Object.values(open).reduce((a, v) => a + v, 0);
    pts.push({ value: round2(value), secured: round2(secured) });
  }
  const W = 320; const H = 120; const pad = 6;
  const max = Math.max(1, ...pts.map((p) => Math.max(p.value, p.secured)));
  const x = (i) => pad + (i * (W - 2 * pad)) / (pts.length - 1);
  const y = (v) => H - pad - (v / max) * (H - 2 * pad);
  const line = (k) => pts.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p[k]).toFixed(1)}`).join(' ');
  const area = `${line('value')} L${x(pts.length - 1).toFixed(1)},${H} L${x(0).toFixed(1)},${H} Z`;
  return `<div class="dash-title" style="margin-top:20px">Évolution</div>
    <div class="row gap small"><span><i class="dot d1"></i>Cagnotte</span><span><i class="dot d2"></i>À l'abri</span><span class="push muted">max ${money(max, b)}</span></div>
    <svg viewBox="0 0 ${W} ${H}" class="chart" preserveAspectRatio="none">
      <defs><linearGradient id="ga" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#8b5cf6" stop-opacity=".45"/><stop offset="1" stop-color="#8b5cf6" stop-opacity="0"/></linearGradient></defs>
      <path d="${area}" class="area" fill="url(#ga)"/><path d="${line('value')}" class="l1"/><path d="${line('secured')}" class="l2"/></svg>`;
}

views.bankroll = (id) => {
  const b = bk(id);
  if (!b) return '<p>Montante introuvable.</p>';
  const d = dashboardStats(b, S.transactions, S.tickets);
  const a = nextAction(b, S.transactions, S.tickets);
  const tickets = S.tickets.filter((t) => t.bankrollId === id).sort((x, c) => (c.createdAt || '').localeCompare(x.createdAt || ''));
  const txs = S.transactions.filter((t) => t.bankrollId === id).sort((x, c) => c.date.localeCompare(x.date));
  const txLabel = { deposit: 'Dépôt', stake: 'Mise', settlement: 'Gain encaissé', withdrawal: 'Retrait', transfer_in: 'Transfert reçu', transfer_out: 'Transfert envoyé', correction: 'Correction' };
  const sign = (t) => ([TX.STAKE, TX.WITHDRAWAL, TX.TRANSFER_OUT].includes(t.type) ? -t.amount : t.amount);
  const status = { active: '', paused: 'En pause', done: 'Terminée', archived: 'Archivée' }[b.status];
  const subtitle = [modeName(b), ...(b.bookmakers || []), status].filter(Boolean).map(esc).join(' · ');
  return `<header class="top"><a class="icon-btn" href="#/bankrolls">‹</a><h1 class="grow">${esc(b.name)}<span class="sub">${subtitle}</span></h1><button class="icon-btn" data-act="edit-bankroll" data-id="${id}" aria-label="Modifier">✎</button></header>
    <section class="card hero">
      <div class="hero-row">
        <div class="grow"><div class="eyebrow">Cagnotte</div><div class="huge">${money(pot(d), b)}</div>
          <div class="small" style="color:rgba(243,239,254,.75)">${a.kind === 'lost' ? 'Montante terminée' : `Palier ${d.step}${d.exposed > 0 ? ` · ${money(d.exposed, b)} en jeu` : ''}`}</div></div>
        ${ring(relayProgress(b, a), { size: 96, stroke: 9, label: a.kind === 'lost' ? '✕' : String(d.step), sub: b.mode === 'semi' ? 'OBJECTIF' : 'RELAIS' })}
      </div>
      <div class="hero-stats">
        <div><span class="lbl">De ta poche</span><b>${money(d.netInvested, b)}</b></div>
        <div><span class="lbl">À l'abri</span><b style="color:var(--pista)">${money(d.secured, b)}</b></div>
        <div><span class="lbl">Bilan</span><b style="color:${d.netProfit >= 0 ? 'var(--pista)' : 'var(--neg)'}">${d.netProfit >= 0 ? '+' : ''}${money(d.netProfit, b)}</b></div>
      </div>
    </section>
    ${b.status === 'archived' ? `<section class="card row between"><span class="muted">Montante archivée</span><button class="btn small primary" data-act="unarchive" data-id="${id}">Remettre en cours</button></section>` : nextCard(b)}
    <div class="quick">
      <a class="main" href="#/scan?b=${id}"><i>＋</i>Ticket</a>
      <button data-act="withdraw" data-id="${id}"><i>↑</i>Retrait</button>
      <button data-act="deposit" data-id="${id}"><i>↓</i>Dépôt</button>
      <button data-act="more-actions" data-id="${id}"><i>⋯</i>Plus</button>
    </div>
    ${goalBlock(b)}
    ${ladder(b) ? `<div class="sec">L'échelle des paliers</div><section class="card">${ladder(b)}</section>` : ''}
    <div class="sec">Paris <span class="count">${tickets.length}</span></div>
    <div class="list">${tickets.map(ticketRowNoMontante).join('') || '<p class="muted">Aucun pari pour l\'instant.</p>'}</div>
    ${montanteNumbers(b)}
    <details class="fold"><summary>Mouvements d'argent <small>· ${txs.length}</small></summary><div class="fold-body"><div class="list">${txs.map((t) => `<div class="item small"><div class="grow">${esc(txLabel[t.type])}${t.reversal ? ' (annulation)' : ''}${t.note ? ` — <span class="muted">${esc(t.note)}</span>` : ''}<div class="muted tiny">${fmtDateTime(t.date)}</div></div><div class="amt">${signedMoney(sign(t), b)}</div></div>`).join('') || '<p class="muted">Vide.</p>'}</div></div></details>`;
};

views.scan = (params) => {
  if (draft) return reviewView();
  return `<header class="top"><h1>Scanner un ticket</h1></header>
    <p class="muted">Fais une capture d'écran de ton ticket dans l'appli du bookmaker, puis importe-la ici. La lecture se fait sur ton téléphone : l'image n'est envoyée nulle part.</p>
    <div class="scan-grid">
      <label class="btn primary big-btn"><input type="file" accept="image/*" multiple hidden data-input="pick">🖼️ Importer des captures</label>
      <button class="btn big-btn" data-act="paste">📋 Coller une capture</button>
      <label class="btn big-btn"><input type="file" accept="image/*" capture="environment" hidden data-input="pick">📷 Prendre une photo</label>
      <button class="btn big-btn ghost" data-act="manual">✍️ Saisie manuelle</button>
    </div>
    <div id="scan-status" class="muted"></div>
    <details class="card"><summary>Astuce iPhone : le plus rapide</summary>
      <p>Après la capture, touche la vignette en bas à gauche → <b>Partager</b> → <b>Copier</b>, puis ouvre Piton et touche <b>Coller une capture</b>. (iOS ne permet pas encore aux applis web d'apparaître dans la feuille de partage ; sur Android, Piton y apparaît une fois installée.)</p></details>
    ${params.get('b') ? `<p class="small muted">Montante choisie : ${esc(bk(params.get('b'))?.name || '')}</p>` : ''}`;
};

function fieldCls(conf, k) {
  return conf?.[k] === 'low' ? 'uncertain' : conf?.[k] === 'missing' ? 'missing' : '';
}

function reviewView() {
  const d = draft;
  const act = activeBankrolls();
  const c = d.confidence || {};
  const headline = d.fromScan
    ? (d.kind === 'ticket' ? 'Un ticket de pari a été détecté. Veux-tu l\'ajouter à une montante ?' : 'Vérifie les informations avant l\'enregistrement.')
    : 'Nouveau ticket (saisie manuelle)';
  const uncertain = Object.entries(c).filter(([, v]) => v !== 'high').length;
  return `<header class="top"><button class="icon-btn" data-act="cancel-draft">✕</button><h1 class="grow">Confirmer le ticket</h1>${scanQueue.length ? `<span class="chip">+${scanQueue.length} en attente</span>` : ''}</header>
    <p><b>${esc(headline)}</b></p>
    ${d.fromScan && uncertain ? `<p class="small"><span class="legend uncertain">à vérifier</span> <span class="legend missing">non trouvé</span> Les champs surlignés doivent être contrôlés.</p>` : ''}
    ${(d.notes || []).map((n) => `<div class="alert a-orange">${esc(n)}</div>`).join('')}
    ${d.imageId || d.previewUrl ? `<div class="shot small"><img ${d.previewUrl ? `src="${d.previewUrl}"` : `data-img="${d.imageId}"`} alt="Capture du ticket"></div>` : ''}
    <form id="ticket-form" class="form" autocomplete="off">
      <label>Montante
        <select name="bankrollId" required>
          ${act.length > 1 && !d.bankrollId ? '<option value="" selected disabled>— Choisir une montante —</option>' : ''}
          ${act.map((b) => `<option value="${b.id}" ${d.bankrollId === b.id || (act.length === 1 && !d.bankrollId) ? 'selected' : ''}>${esc(b.name)} (${money(computeBankroll(b, S.transactions, S.tickets).available, b)} dispo)</option>`).join('')}
          <option value="none" ${d.bankrollId === 'none' ? 'selected' : ''}>Hors montante — juste garder dans l'historique</option>
        </select></label>
      <div class="grid2">
        <label class="${fieldCls(c, 'bookmaker')}">Bookmaker<input name="bookmaker" value="${esc(d.bookmaker)}" list="bk-list"></label>
        <label class="${fieldCls(c, 'sport')}">Sport<input name="sport" value="${esc(d.sport)}"></label>
        <label class="${fieldCls(c, 'stake')}">Mise<input name="stake" inputmode="decimal" value="${d.stake || ''}" required></label>
        <label class="${fieldCls(c, 'totalOdds')}">Cote totale<input name="totalOdds" inputmode="decimal" value="${d.totalOdds || ''}"></label>
        <label class="${fieldCls(c, 'potentialReturn')}">Retour potentiel<input name="potentialReturn" inputmode="decimal" value="${d.potentialReturn || ''}"></label>
        <input type="hidden" name="ref" value="${esc(d.ref)}">
        <label class="${fieldCls(c, 'eventDate')}">Date de l'événement<input type="datetime-local" name="eventDate" value="${esc((d.eventDate || '').slice(0, 16).length === 10 ? `${d.eventDate}T00:00` : (d.eventDate || '').slice(0, 16))}"></label>
        <label>Compétition<input name="competition" value="${esc(d.competition)}"></label>
      </div>
      <datalist id="bk-list">${[...new Set(listBookmakers(S).map((x) => x.name).concat(['Winamax', 'Betclic', 'Unibet', 'Parions Sport', 'PMU', 'Mise-o-jeu', 'Bet365']))].map((x) => `<option value="${esc(x)}">`).join('')}</datalist>
      <h3>Sélections</h3>
      <div id="sels">${(d.selections.length ? d.selections : [{ event: '', pick: '', market: '', odds: '' }]).map(selRow).join('')}</div>
      <button type="button" class="btn small ghost" data-act="add-sel">＋ Ajouter une sélection</button>
      <div id="risk" class="card"></div>
      <div class="sticky-actions">
        <button type="button" class="btn ghost" data-act="ignore-draft">Ignorer</button>
        <button type="submit" class="btn primary grow">Ajouter le ticket</button>
      </div>
    </form>`;
}

const selRow = (s) => `<div class="sel card">
  <input name="sel_event" placeholder="Événement (Équipe A - Équipe B)" value="${esc(s.event)}">
  <div class="row gap"><input name="sel_market" placeholder="Marché" value="${esc(s.market)}" class="grow"><input name="sel_pick" placeholder="Sélection" value="${esc(s.pick)}" class="grow"><input name="sel_odds" placeholder="Cote" inputmode="decimal" value="${s.odds || ''}" class="w70"></div>
  <button type="button" class="link small" data-act="del-sel">Retirer</button></div>`;

function readTicketForm(form) {
  const f = new FormData(form);
  const ev = f.getAll('sel_event'); const mk = f.getAll('sel_market'); const pk = f.getAll('sel_pick'); const od = f.getAll('sel_odds');
  const selections = ev.map((e, i) => ({ event: e.trim(), market: mk[i].trim(), pick: pk[i].trim(), odds: num(od[i]), status: 'pending' }))
    .filter((s) => s.event || s.pick || s.odds);
  return {
    bankrollId: f.get('bankrollId') || '',
    bookmaker: f.get('bookmaker').trim(), sport: f.get('sport').trim(), competition: f.get('competition').trim(),
    stake: round2(num(f.get('stake'))), totalOdds: round2(num(f.get('totalOdds'))), potentialReturn: round2(num(f.get('potentialReturn'))),
    ref: f.get('ref').trim(), eventDate: f.get('eventDate') || '', selections,
  };
}

function updateRisk() {
  const form = $('#ticket-form'); const box = $('#risk');
  if (!form || !box) return;
  const v = readTicketForm(form);
  const b = bk(v.bankrollId);
  const odds = v.totalOdds || totalOdds(v);
  const ret = v.potentialReturn || round2(v.stake * odds);
  if (!b) { box.innerHTML = '<span class="muted small">Choisis une montante pour voir ce que ce pari change.</span>'; return; }
  const st = computeBankroll(b, S.transactions, S.tickets);
  const complete = v.stake > 0 && odds > 1;
  const sig = riskSignal(b, st, v.stake, { dataComplete: complete });
  const p = impliedProbability(odds);
  const plan = nextAction(b, S.transactions, S.tickets);
  let planLine = '';
  if (!draft?.editId && b.mode === 'full' && (plan.kind === 'ready' || plan.kind === 'withdraw')) {
    const same = Math.abs(plan.stake - v.stake) < 0.005;
    planLine = `<div class="plan-line ${same ? 'ok' : 'diff'}">Palier ${plan.step} · à rejouer <b>${money(plan.stake, b)}</b>${v.stake > 0 ? (same ? ' ✓' : ` — ce ticket : ${money(v.stake, b)}`) : ''}</div>
      ${plan.kind === 'withdraw' ? `<p class="small">Pense d'abord à retirer ${money(plan.withdraw, b)} (relais).</p>` : ''}`;
  }
  box.innerHTML = `${planLine}<div class="row between"><b>Analyse</b>${signalChip(sig)}</div>
    <p class="small">${esc(sig.reason)}</p>
    ${complete ? `<div class="grid2 small">
      <div><span class="lbl">Part du capital</span>${st.available + st.exposed > 0 ? Math.round((v.stake / (st.available + st.exposed)) * 100) : 100} %</div>
      <div><span class="lbl">Probabilité implicite</span>${Math.round(p * 100)} % <span class="muted">(marge incluse)</span></div>
      <div><span class="lbl">Si gagné</span>${money(st.available - v.stake + ret, b)} dispo</div>
      <div><span class="lbl">Si perdu</span>${money(st.available - v.stake, b)} dispo</div>
      <div><span class="lbl">Si remboursé</span>${money(st.available, b)} dispo</div>
    </div><p class="small muted">Une cote basse n'est jamais « sûre ».</p>` : ''}`;
}

async function saveDraft(form) {
  const v = readTicketForm(form);
  if (!v.bankrollId) { toast('Choisis une montante (ou « Sans montante »).'); return; }
  if (!(v.stake > 0)) { toast('Indique la mise.'); return; }
  const bankrollId = v.bankrollId === 'none' ? null : v.bankrollId;
  const b = bk(bankrollId);
  const ticket = {
    id: draft.editId || uid('tk'), bankrollId, bookmaker: v.bookmaker, sport: v.sport, competition: v.competition,
    ref: v.ref, eventDate: v.eventDate, selections: v.selections, stake: v.stake,
    totalOdds: v.totalOdds || totalOdds(v), potentialReturn: v.potentialReturn || 0,
    type: v.selections.length > 1 ? 'combo' : 'single', currency: cur(b),
    imageId: draft.imageId || null, imageHash: draft.imageHash || null,
    ocrText: draft.ocrText || '', confidence: draft.confidence || {},
    status: draft.status || TICKET_STATUS.PENDING, createdAt: draft.createdAt || new Date().toISOString(),
    settledAt: draft.settledAt || null,
  };
  ticket.potentialReturn = potentialReturn(ticket);

  if (draft.editId) {
    const old = tk(draft.editId);
    if (old.bankrollId !== ticket.bankrollId && S.transactions.some((t) => t.ticketId === old.id)) {
      toast('Pour changer de montante, supprime puis réimporte le ticket.'); return;
    }
    const txs = ticket.bankrollId ? restakeTxs(ticket, ticket.stake, S.transactions) : [];
    // Ticket déjà réglé (hors cash-out) : on recalcule son règlement avec les nouvelles valeurs.
    if (isSettled(ticket.status) && ticket.status !== TICKET_STATUS.CASHOUT &&
      settlementAmount(ticket, ticket.status) !== old.settledReturn) {
      if (ticket.bankrollId) txs.push(...settleTicketTxs(ticket, ticket.status, S.transactions));
      ticket.settledReturn = settlementAmount(ticket, ticket.status);
    }
    Object.assign(old, ticket);
    await commit(txs, 'ticket_modifié', { ticketId: ticket.id, bankrollId: ticket.bankrollId, summary: `${ticketTitle(ticket)} — mise ${ticket.stake}, cote ${ticket.totalOdds}` });
    draft = null; toast('Ticket corrigé.'); location.hash = `#/t/${ticket.id}`; return;
  }

  const dup = findDuplicate(ticket, S.tickets);
  if (dup) {
    const go = await confirmSheet({
      title: 'Doublon probable',
      body: `<p>${esc(dup.reason)} : <b>${esc(ticketTitle(dup.ticket))}</b> (${fmtDate(dup.ticket.createdAt)}).</p><p>Créer quand même un second ticket ?</p>`,
      ok: 'Créer quand même', cancel: 'Ne pas créer',
    });
    if (!go) return;
  }

  const openHere = b ? S.tickets.filter((t) => t.bankrollId === b.id && !isSettled(t.status)) : [];
  if (openHere.length) {
    const choice = await choiceSheet({
      title: 'Un ticket est déjà en cours',
      body: `<p>${esc(b.name)} a déjà ${openHere.length > 1 ? `${openHere.length} tickets` : 'un ticket'} en cours (${money(openHere.reduce((s, t) => s + t.stake, 0), b)} joués).</p>
        <p>Une montante, c'est normalement un pari à la fois. Si c'est un pari à côté, garde-le hors montante : il ne touchera pas à ta cagnotte.</p>`,
      options: [['none', 'Le garder hors montante', 'primary'], ['add', 'L\'ajouter quand même à la montante', ''], ['', 'Annuler', 'ghost']],
    });
    if (!choice) return;
    if (choice === 'none') { form.querySelector('[name=bankrollId]').value = 'none'; return saveDraft(form); }
  }

  const extra = [];
  if (b && !openHere.length) {
    const st = computeBankroll(b, S.transactions, S.tickets);
    const rest = round2(st.available - ticket.stake);
    if (rest > 0.009 && ticket.stake > 0) {
      const choice = await choiceSheet({
        title: `Tu mises ${money(ticket.stake, b)}`,
        body: `<p>Ta cagnotte est de <b>${money(st.available, b)}</b>. Il reste <b>${money(rest, b)}</b>.</p><p>Tu les as mis de côté ? Piton les compte comme retirés : la suite se calcule seulement sur ce que tu joues et gagnes.</p>`,
        options: [['aside', `Oui, ${money(rest, b)} mis de côté`, 'primary'], ['keep', 'Non, ils restent dans la cagnotte', ''], ['', 'Annuler', 'ghost']],
      });
      if (!choice) return;
      if (choice === 'aside') extra.push(makeTx(b.id, TX.WITHDRAWAL, rest, { note: 'Mis de côté en misant moins' }));
    }
  }
  if (b && b.mode === 'semi' && !extra.length) {
    const st = computeBankroll(b, S.transactions, S.tickets);
    const ok = await confirmSheet({
      title: 'Valider la mise',
      body: `<p>${esc(b.name)} : mise de <b>${money(ticket.stake, b)}</b>.</p><p>Disponible : ${money(st.available, b)} → <b>${money(st.available - ticket.stake, b)}</b><br>Engagé : ${money(st.exposed, b)} → ${money(st.exposed + ticket.stake, b)}</p>`,
      ok: 'Valider',
    });
    if (!ok) return;
  }

  S.tickets.push(ticket);
  const txs = b ? [...extra, makeTx(b.id, TX.STAKE, ticket.stake, { ticketId: ticket.id })] : [];
  await commit(txs, 'ticket_ajouté', { ticketId: ticket.id, bankrollId: ticket.bankrollId, summary: `${ticketTitle(ticket)} — mise ${ticket.stake}, cote ${ticket.totalOdds}` });
  toast(b ? `Ticket enregistré dans ${b.name}.` : 'Ticket gardé dans l\'historique (sans montante).');
  setTimeout(() => refreshScores({ force: true }), 800);
  draft = null;
  if (scanQueue.length) { render(); nextInQueue(); } else location.hash = `#/t/${ticket.id}`;
}

views.ticket = (id) => {
  const t = tk(id);
  if (!t) return '<p>Pari introuvable.</p>';
  const b = bk(t.bankrollId);
  const logs = S.audit.filter((a) => a.ticketId === id).reverse();
  const st = b ? computeBankroll(b, S.transactions, S.tickets) : null;
  const sig = b && !isSettled(t.status) ? riskSignal(b, { ...st, available: st.available + t.stake, exposed: st.exposed - t.stake }, t.stake, { dataComplete: totalOdds(t) > 1 }) : null;
  const settled = isSettled(t.status);
  const p = ticketProfit(t);
  const resBtn = (s, ic, l) => `<button class="res-btn r-${s} ${t.status === s ? 'on' : ''}" data-act="settle" data-id="${id}" data-s="${s}"><span class="ri">${ic}</span>${l}</button>`;
  const meta = [
    b ? `<span class="pill">Palier ${esc(palierOfTicket(b, t))}</span>` : '',
    !settled && t.eventDate ? `<span class="pill">🕒 ${esc(fmtDateTime(t.eventDate))}</span>` : '',
    settled && t.settledAt ? `<span class="pill">Réglé le ${esc(fmtDateTime(t.settledAt))}</span>` : '',
    t.competition ? `<span class="pill">${esc(t.competition)}</span>` : '',
  ].filter(Boolean).join('');
  const nSel = (t.selections || []).length;
  return `<header class="top"><a class="icon-btn" href="javascript:history.back()">‹</a><h1 class="grow">${esc(b ? b.name : 'Hors montante')}<span class="sub">${esc([t.bookmaker, t.sport].filter(Boolean).join(' · ') || 'Pari')}</span></h1><button class="icon-btn" data-act="edit-ticket" data-id="${id}" aria-label="Modifier">✎</button></header>
    <section class="card hero tk-hero">
      <div style="position:relative;z-index:1">${statusChip(t.status)} ${sig ? signalChip(sig) : ''}</div>
      <div class="calc" style="position:relative;z-index:1;margin-top:14px">
        <b>${money(t.stake, b)}</b><span>×</span><b>${oddsTxt(totalOdds(t))}</b><span>=</span><b class="res">${money(potentialReturn(t), b)}</b></div>
      <div class="small" style="position:relative;z-index:1;color:rgba(243,239,254,.75);margin-top:6px">${settled ? (t.status === 'void' ? 'Mise remboursée' : `Résultat : ${signedMoney(p, b)} · retour ${money(t.settledReturn, b)}`) : 'Mise × cote = gain possible'}</div>
      ${meta ? `<div class="tk-meta">${meta}</div>` : ''}
    </section>
    ${proposalBox(t)}
    ${nSel ? `<div class="sec">${nSel > 1 ? `Combiné <span class="count">${nSel} sélections</span>` : 'Pari simple'}</div>${selectionsList(t.selections)}` : ''}
    <div class="sec">Ton résultat</div>
    <p class="small muted" style="margin-top:-4px">Ce qu'affiche ${esc(t.bookmaker || 'ton bookmaker')}. Pas sûr ? « À vérifier » : rien n'est compté.</p>
    <div class="settle">${resBtn('won', '✓', 'Gagné')}${resBtn('lost', '✕', 'Perdu')}${resBtn('void', '↺', 'Remboursé')}${resBtn('cashout', '€', 'Cash-out')}${resBtn('review', '?', 'À vérifier')}${resBtn('pending', '⏱', 'En cours')}</div>
    ${scoreSection(t)}
    ${t.imageId ? `<details class="fold"><summary>Capture du ticket</summary><div class="fold-body"><div class="shot"><img data-img="${t.imageId}" alt="Capture"></div><button class="btn small ghost mt" data-act="attach-image" data-id="${id}">Remplacer la capture</button></div></details>`
      : `<button class="btn block ghost mt" data-act="attach-image" data-id="${id}">📎 Joindre la capture du ticket</button>`}
    <input type="file" accept="image/*" id="attach-input" data-id="${id}" hidden>
    <details class="fold"><summary>Historique du pari <small>· ${logs.length}</small></summary><div class="fold-body"><div class="list">${logs.map((l) => `<div class="item small"><div class="grow">${esc(l.action.replace(/_/g, ' '))}${l.summary ? ` — <span class="muted">${esc(l.summary)}</span>` : ''}</div><div class="muted tiny">${fmtDateTime(l.date)}</div></div>`).join('') || '<p class="muted">Vide.</p>'}</div></div></details>
    <button class="btn danger ghost block mt" data-act="delete-ticket" data-id="${id}">Supprimer ce pari</button>`;
};

let histFilter = { b: '', bm: '', sport: '', status: '', period: '', dateOn: 'settled', from: '', to: '', tab: 'tickets' };
const pctTxt = (r) => (r == null ? '—' : `${r >= 0 ? '+' : ''}${(r * 100).toFixed(1).replace('.', ',')} %`);
const signed = (n) => signedMoney(n, null);
const monthName = (k) => { const [y, m] = k.split('-'); return new Date(Number(y), Number(m) - 1, 1).toLocaleDateString('fr-FR', { month: 'long', year: 'numeric' }); };

function histFilters(f) {
  const opts = (arr, sel) => arr.map(([v, l]) => `<option value="${esc(v)}" ${sel === v ? 'selected' : ''}>${esc(l)}</option>`).join('');
  const bms = [...new Set(S.tickets.map((t) => t.bookmaker).filter(Boolean))];
  const sports = [...new Set(S.tickets.map((t) => t.sport).filter(Boolean))];
  const extra = [f.bm, f.sport, f.tab === 'tickets' ? f.status : ''].filter(Boolean).length;
  return `<form id="hist-form">
      <div class="filters">
        <select name="b"><option value="">Tous mes paris</option>${opts([['montantes', 'Toutes les montantes'], ...S.bankrolls.map((b) => [b.id, b.name]), ['none', 'Hors montante']], f.b)}</select>
        <select name="period">${opts([['', 'Depuis le début'], ['7', '7 derniers jours'], ['30', '30 derniers jours'], ['month', 'Ce mois-ci'], ['year', 'Cette année'], ['custom', 'Dates précises…']], f.period)}</select>
        ${f.period === 'custom' ? `<input type="date" name="from" value="${f.from}" aria-label="Du"><input type="date" name="to" value="${f.to}" aria-label="Au">` : ''}
      </div>
      <details class="more-filters" ${extra ? 'open' : ''}><summary>Plus de filtres${extra ? ` · ${extra}` : ''}</summary><div class="filters" style="margin-top:8px">
        <select name="bm"><option value="">Tous bookmakers</option>${opts(bms.map((x) => [x, x]), f.bm)}</select>
        <select name="sport"><option value="">Tous sports</option>${opts(sports.map((x) => [x, x]), f.sport)}</select>
        ${f.tab === 'tickets' ? `<select name="status"><option value="">Tous résultats</option>${opts(Object.entries(STATUS_LABEL), f.status)}</select>` : ''}
        ${f.period ? `<select name="dateOn">${opts([['settled', 'Date de règlement'], ['placed', 'Date du pari']], f.dateOn)}</select>` : ''}
      </div></details>
    </form>`;
}

function profitChart(points) {
  if (points.length < 3) return '<p class="small muted">La courbe apparaît à partir de 2 paris réglés.</p>';
  const W = 320; const H = 140; const pad = 8;
  const vals = points.map((p) => p.value); const max = Math.max(0, ...vals); const min = Math.min(0, ...vals); const span = max - min || 1;
  const x = (i) => pad + (i * (W - 2 * pad)) / (points.length - 1);
  const y = (v) => H - pad - ((v - min) / span) * (H - 2 * pad);
  const d = points.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p.value).toFixed(1)}`).join(' ');
  const last = vals[vals.length - 1];
  const col = last >= 0 ? '#b8e86a' : '#ff7a90';
  const area = `${d} L${x(points.length - 1).toFixed(1)},${y(0).toFixed(1)} L${x(0).toFixed(1)},${y(0).toFixed(1)} Z`;
  return `<svg viewBox="0 0 ${W} ${H}" class="chart tall" preserveAspectRatio="none">
      <defs><linearGradient id="gp" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${col}" stop-opacity=".35"/><stop offset="1" stop-color="${col}" stop-opacity="0"/></linearGradient></defs>
      <line x1="0" x2="${W}" y1="${y(0).toFixed(1)}" y2="${y(0).toFixed(1)}" class="zero"/>
      <path d="${area}" class="area" fill="url(#gp)"/><path d="${d}" class="${last >= 0 ? 'l2' : 'l3'}"/></svg>
    <div class="row between tiny muted"><span>${fmtDate(points[1].date)}</span><span>plus haut ${fmtMoney(max, S.settings.currency)} · plus bas ${fmtMoney(min, S.settings.currency)}</span></div>`;
}

function groupTable(title, rows, label = (k) => k) {
  if (!rows.length) return '';
  return `<details class="fold"><summary>${title} <small>· ${rows.length}</small></summary><div class="fold-body" style="overflow-x:auto"><table class="paliers stats">
    <thead><tr><th></th><th>Paris</th><th>Misé</th><th>Bénéfice</th><th>ROI</th><th>Réussite</th></tr></thead><tbody>
    ${rows.map((g) => `<tr><td class="k">${esc(label(g.key))}</td><td>${g.count}</td><td>${fmtMoney(g.staked, S.settings.currency)}</td><td>${signed(g.profit)}</td><td>${pctTxt(g.roi)}</td><td>${g.winRate == null ? '—' : `${Math.round(g.winRate * 100)} %`}</td></tr>`).join('')}
    </tbody></table></div></details>`;
}

function statsView(list) {
  const s = computeStats(list);
  if (!s.count) return `<section class="card empty"><p class="muted">Aucun pari réglé avec ces filtres.${s.pending ? ` ${plural(s.pending, 'pari')} en cours, pas encore compté${s.pending > 1 ? 's' : ''}.` : ''}</p></section>`;
  const st = s.streaks; const dd = s.curve.maxDrawdown;
  const curTxt = st.current ? `${st.current.n} ${st.current.type === 'W' ? 'gagné' : 'perdu'}${st.current.n > 1 ? 's' : ''}` : '—';
  return `<section class="card hero">
      <div class="eyebrow">Bénéfice net</div>
      <div class="huge">${signed(s.profit)}</div>
      <div class="hero-stats">
        <div><span class="lbl">ROI</span><b>${pctTxt(s.roi)}</b></div>
        <div><span class="lbl">Réussite</span><b>${s.winRate == null ? '—' : `${Math.round(s.winRate * 100)} %`}</b></div>
        <div><span class="lbl">Paris réglés</span><b>${s.count}</b></div>
      </div>
    </section>
    <section class="card"><div class="dash-title">Ton bénéfice au fil du temps</div>${profitChart(s.curve.points)}</section>
    <div class="tiles">
      <div class="tile hl"><span class="lbl">Meilleure série</span><b class="pos">${plural(st.longestWin, 'gagné')}</b></div>
      <div class="tile ${st.longestLoss ? 'hl-neg' : ''}"><span class="lbl">Pire série</span><b class="${st.longestLoss ? 'neg' : ''}">${plural(st.longestLoss, 'perdu')}</b></div>
      <div class="tile"><span class="lbl">En ce moment</span><b>${curTxt}</b></div>
    </div>
    <div class="tiles two" style="margin-top:8px">
      <div class="tile"><span class="lbl">Total misé</span><b>${fmtMoney(s.staked, S.settings.currency)}</b></div>
      <div class="tile"><span class="lbl">Cote moyenne</span><b>${s.avgOdds ? oddsTxt(s.avgOdds) : '—'}</b></div>
    </div>
    <section class="card"><div class="row between"><span class="lbl">Pire creux (drawdown)</span><b class="${dd.amount ? 'neg' : 'pos'}">${dd.amount ? `−${fmtMoney(dd.amount, S.settings.currency)}` : 'Aucun'}</b></div>
      <p class="tiny muted" style="margin-bottom:0">${dd.amount ? `${fmtDate(dd.from) === fmtDate(dd.to) ? `Le ${fmtDate(dd.to)}` : `Du ${fmtDate(dd.from)} au ${fmtDate(dd.to)}`} : ce que ton bénéfice a perdu depuis son plus haut.` : 'Ton bénéfice n\'a jamais reculé depuis son plus haut.'}</p></section>
    <div class="sec">Dans le détail</div>
    ${groupTable('Par mois', s.byMonth, monthName)}
    ${groupTable('Par bookmaker', s.byBookmaker)}
    ${groupTable('Par sport', s.bySport)}
    ${groupTable('Simple ou combiné', s.byType)}
    ${groupTable('Par tranche de cote', s.byOdds)}
    ${s.best || s.worst ? `<div class="sec">Records</div><div class="list">
      ${s.best ? `<a class="item" href="#/t/${s.best.t.id}"><div class="ico won">★</div><div class="grow"><div class="tiny muted">Plus gros gain</div><div class="item-title">${esc(ticketTitle(s.best.t))}</div></div><div class="amt">${signed(s.best.p)}</div></a>` : ''}
      ${s.worst && s.worst.p < 0 ? `<a class="item" href="#/t/${s.worst.t.id}"><div class="ico lost">↓</div><div class="grow"><div class="tiny muted">Plus grosse perte</div><div class="item-title">${esc(ticketTitle(s.worst.t))}</div></div><div class="amt">${signed(s.worst.p)}</div></a>` : ''}
    </div>` : ''}
    <p class="tiny faint center mt">Ces chiffres décrivent le passé : ils ne prédisent pas les prochains résultats.</p>`;
}

views.history = () => {
  const f = histFilter;
  const tabs = `<div class="tabs"><button class="${f.tab === 'tickets' ? 'on' : ''}" data-act="hist-tab" data-tab="tickets">Paris</button><button class="${f.tab === 'stats' ? 'on' : ''}" data-act="hist-tab" data-tab="stats">Stats</button><button class="${f.tab === 'audit' ? 'on' : ''}" data-act="hist-tab" data-tab="audit">Journal</button></div>`;
  const head = `<header class="top"><h1>Historique</h1>${f.tab === 'tickets' ? '<button class="btn small push" data-act="export-csv-list">⤓ CSV</button>' : ''}</header>`;
  if (f.tab === 'audit') {
    return `${head}${tabs}<p class="tiny faint" style="margin:-4px 2px 10px">Tout ce qui a été fait dans Piton, dans l'ordre. Rien n'est jamais effacé.</p><div class="list">${S.audit.slice().reverse().map((l) => `<div class="item small"><div class="grow">${esc(l.action.replace(/_/g, ' '))}${l.summary ? ` — <span class="muted">${esc(l.summary)}</span>` : ''}${l.bankrollId ? ` <span class="vio">· ${esc(bk(l.bankrollId)?.name || '')}</span>` : ''}</div><div class="muted tiny">${fmtDateTime(l.date)}</div></div>`).join('') || '<p class="muted">Vide.</p>'}</div>`;
  }
  if (f.tab === 'stats') return `${head}${tabs}${histFilters(f)}${statsView(filterTickets(S.tickets, { ...f, status: '' }))}`;
  const list = filterTickets(S.tickets, f);
  const key = (t) => (f.dateOn === 'placed' ? t.createdAt : settledDate(t) || t.createdAt) || '';
  list.sort((a, b) => key(b).localeCompare(key(a)));
  const s = summary(list);
  return `${head}${tabs}${histFilters(f)}
    <div class="tiles" style="margin-top:12px">
      <div class="tile"><span class="lbl">Paris</span><b>${list.length}</b></div>
      <div class="tile"><span class="lbl">Misé (réglés)</span><b>${fmtMoney(s.staked, S.settings.currency)}</b></div>
      <div class="tile ${s.profit > 0 ? 'hl' : s.profit < 0 ? 'hl-neg' : ''}"><span class="lbl">Bénéfice</span><b>${signed(s.profit)}</b></div>
    </div>
    <div class="list" style="margin-top:12px">${list.map(ticketRow).join('') || '<p class="muted">Aucun pari.</p>'}</div>`;
};

views.settings = () => `<header class="top"><a class="icon-btn" href="#/">‹</a><h1 class="grow">Réglages</h1></header>
  ${serverSettings()}
  ${backupSettings()}
  ${pushSettings()}
  <section class="card"><h3>Sauvegarde dans un fichier</h3>
    <p class="small muted">${backupOn() ? 'En plus de la sauvegarde en ligne, tu peux garder un fichier (avec les captures) dans Fichiers / iCloud Drive.' : 'Sans sauvegarde en ligne, tes données ne sont que sur ce téléphone : exporte régulièrement un fichier (Fichiers / iCloud Drive).'}</p>
    <div class="row gap wrap"><button class="btn primary" data-act="export">Exporter (avec captures)</button><button class="btn" data-act="export-light">Exporter (sans captures)</button>
    <button class="btn" data-act="export-csv">Exporter pour Excel (CSV)</button>
    <label class="btn">Importer une sauvegarde<input type="file" accept="application/json,.json" hidden data-input="import"></label></div>
    <p class="small muted" id="persist-status"></p></section>
  <section class="card"><h3>Suivi automatique des scores</h3>
    <p class="small">Quand Piton est ouvert, il cherche les matchs de tes tickets en cours (foot, basket, hockey, tennis, rugby…) et te propose le résultat. Tu confirmes toujours toi-même.</p>
    <p class="small muted">Source : ESPN (publique, non officielle : elle peut changer sans prévenir). Seuls les noms des matchs sont recherchés ; rien sur toi n'est envoyé.</p>
    <button class="btn" data-act="toggle-scores">${scoresOn() ? 'Désactiver' : 'Activer'} le suivi</button></section>
  <section class="card"><h3>Devise par défaut</h3>
    <select data-input="currency"><option value="€" ${S.settings.currency === '€' ? 'selected' : ''}>Euro (€)</option><option value="$" ${S.settings.currency === '$' ? 'selected' : ''}>Dollar ($)</option></select></section>
  <section class="card"><h3>Installer sur l'écran d'accueil</h3>
    <p class="small">iPhone : dans Safari, touche <b>Partager</b> → <b>Sur l'écran d'accueil</b>. Piton s'ouvre ensuite en plein écran, comme une appli, et fonctionne hors ligne.</p></section>
  <section class="card"><h3>Ce que fait (et ne fait pas) cette version</h3>
    <ul class="small">
      <li>Piton ne place jamais de pari et ne fait jamais de retrait à ta place.</li>
      <li>Lecture des captures sur l'appareil : vérifie toujours les champs surlignés.</li>
      <li>Les scores sont suivis quand Piton est ouvert ; quand il est fermé, ce sont les notifications (si tu les as activées) qui te préviennent.</li>
      <li>Les soldes sont recalculés à partir du journal : rien n'est effacé, chaque correction est tracée.</li>
    </ul></section>
  <section class="card"><h3>Zone sensible</h3><button class="btn danger ghost" data-act="wipe">Tout effacer sur ce téléphone</button></section>
  <p class="small muted center">Piton v1.5 · usage personnel</p>`;

// ---------------- Bookmakers ----------------
/** Champ « chez quel bookmaker » pour un mouvement d'argent d'une montante. */
function bmField(b, selected) {
  const names = listBookmakers(S).map((x) => x.name);
  const own = b?.bookmakers || [];
  const sel = selected ?? (own.length === 1 ? own[0] : '');
  return `<label>Chez quel bookmaker ?<select name="bookmaker">
    <option value="" ${!sel ? 'selected' : ''}>Non précisé</option>
    ${[...new Set([...own, ...names])].map((n) => `<option ${bmKey(n) === bmKey(sel) ? 'selected' : ''}>${esc(n)}</option>`).join('')}
  </select></label>`;
}

const balTxt = (n) => fmtMoney(n, S.settings.currency);
views.books = (key) => {
  const { list, total } = allAccounts(S);
  const head = `<header class="top"><h1>Bankroll<span class="sub">Ton argent chez les bookmakers</span></h1><button class="btn small primary push" data-act="bm-add">＋ Ajouter</button></header>`;
  if (!list.length) {
    return `${head}<section class="card hero"><div class="eyebrow">Ta bankroll</div><div class="big" style="margin:6px 0">Ajoute tes bookmakers</div>
      <p style="position:relative;z-index:1;color:rgba(243,239,254,.8)">Winamax, Betclic… Chacun a son solde, ses paris et ses chiffres. Piton vérifie que ses calculs collent avec ce que tu vois dans l'appli.</p>
      <button class="btn primary block mt" style="position:relative;z-index:1" data-act="bm-add">Ajouter un bookmaker</button></section>`;
  }
  const cur = list.find((a) => a.key === key) || list[0];
  const s = cur.stats; const name = cur.name; const k = encodeURIComponent(cur.key || '_');
  const recent = [...cur.tickets].sort((a, b) => (b.settledAt || b.createdAt || '').localeCompare(a.settledAt || a.createdAt || ''));
  const open = recent.filter((t) => !isSettled(t.status));
  const moveLabel = { deposit: 'Dépôt', withdrawal: 'Retrait', correction: 'Ajustement' };
  const moves = [...cur.moves].sort((a, b) => b.date.localeCompare(a.date)).slice(0, 20);
  const sign = (t) => (t.type === TX.WITHDRAWAL ? -t.amount : t.amount);
  const c = S.settings.currency;
  const check = cur.key === ''
    ? '<div class="check-line bad">⚠️ <span>Paris ou mouvements sans bookmaker : ouvre-les et indique le bookmaker.</span></div>'
    : cur.reported
      ? `<div class="check-line ok">✅ <span>Solde noté le ${fmtDate(cur.reported.date)}, mis à jour depuis avec tes paris de montante.</span></div>`
      : `<div class="check-line">💡 <span>C'est le calcul de Piton. Touche le montant pour mettre ce qu'affiche ${esc(name)}.</span></div>`;
  return `${head}
    <section class="card hero">
      <div class="eyebrow">Bankroll totale</div>
      <div class="huge">${fmtMoney(total.balance, c)}</div>
      <div class="hero-stats">
        <div><span class="lbl">En jeu</span><b>${fmtMoney(total.inPlay, c)}</b></div>
        <div><span class="lbl">Bénéfice</span><b style="color:${total.profit >= 0 ? 'var(--pista)' : 'var(--neg)'}">${total.profit > 0 ? '+' : ''}${fmtMoney(total.profit, c)}</b></div>
        <div><span class="lbl">Bookmakers</span><b>${list.filter((a) => a.key).length}</b></div>
      </div>
    </section>
    <div class="bm-tabs">${list.map((a) => `<a class="${a.key === cur.key ? 'on' : ''}" href="#/books/${encodeURIComponent(a.key || '_')}"><span>${esc(a.name)}</span><small>${balTxt(a.balance)}</small></a>`).join('')}</div>
    <section class="card">
      ${cur.key !== '' ? `<button class="bal-edit" data-act="bm-real" data-k="${k}"><span class="lbl">Sur ton compte ${esc(name)}</span><span class="big">${balTxt(cur.balance)}</span><span class="pen">✎ Corriger</span></button>`
        : `<span class="lbl">${esc(name)}</span><div class="big">${balTxt(cur.balance)}</div>`}
      <div class="split">
        ${cur.montantes.map((m) => `<a href="#/b/${m.id}"><span class="sw v"></span><span class="grow">${esc(m.name)}</span><b>${balTxt(m.available)}</b></a>`).join('')}
        ${cur.inPlay > 0 ? `<div><span class="sw o"></span><span class="grow">En jeu (paris en cours)</span><b>${balTxt(cur.inPlay)}</b></div>` : ''}
        ${cur.key !== '' && (cur.montantes.length || Math.abs(cur.outside) > 0.004) ? `<div><span class="sw g"></span><span class="grow">Hors montante</span><b class="${cur.outside < -0.004 ? 'neg' : ''}">${balTxt(cur.outside)}</b></div>` : ''}
      </div>
      ${check}
      ${cur.outside < -0.004 && cur.key !== '' ? '<p class="small warn">Tes montantes valent plus que ce solde : touche « Corriger » et indique ce que tu as vraiment sur ton compte.</p>' : ''}
      ${cur.key !== '' ? `<div class="row gap mt"><button class="btn small grow" data-act="bm-move" data-k="${k}" data-type="deposit">Dépôt</button><button class="btn small grow" data-act="bm-move" data-k="${k}" data-type="withdrawal">Retrait</button></div>` : ''}
    </section>
    <div class="tiles">
      <div class="tile ${s.profit > 0 ? 'hl' : s.profit < 0 ? 'hl-neg' : ''}"><span class="lbl">Bénéfice</span><b class="${s.profit > 0 ? 'pos' : s.profit < 0 ? 'neg' : ''}">${s.profit > 0 ? '+' : ''}${balTxt(s.profit)}</b></div>
      <div class="tile"><span class="lbl">ROI</span><b>${s.roi == null ? '—' : `${(s.roi * 100).toFixed(1).replace('.', ',')} %`}</b></div>
      <div class="tile"><span class="lbl">Réussite</span><b>${s.winRate == null ? '—' : `${Math.round(s.winRate * 100)} %`}</b></div>
    </div>
    ${open.length ? `<div class="sec">En cours <span class="count">${open.length}</span></div><div class="list">${open.map(ticketRow).join('')}</div>` : ''}
    <div class="sec">Derniers paris ${cur.key !== '' && recent.length > 8 ? `<button data-act="bm-history" data-name="${esc(name)}">Tout voir</button>` : ''}</div>
    <div class="list">${recent.filter((t) => isSettled(t.status)).slice(0, 8).map(ticketRow).join('') || '<p class="muted">Aucun pari réglé.</p>'}</div>
    <details class="fold"><summary>Détails de l'argent</summary><div class="fold-body"><div class="kv three">
      <div><span class="lbl">Déposé</span><b>${balTxt(cur.deposits)}</b></div>
      <div><span class="lbl">Retiré</span><b class="pos">${balTxt(cur.withdrawals)}</b></div>
      <div><span class="lbl">Ajustements</span><b>${balTxt(cur.adjustments)}</b></div>
      <div><span class="lbl">Paris réglés</span><b>${s.count}</b></div>
      <div><span class="lbl">Total misé</span><b>${balTxt(cur.staked)}</b></div>
      <div><span class="lbl">Montante / à côté</span><b>${cur.montanteTickets} / ${cur.outsideTickets}</b></div>
    </div></div></details>
    <details class="fold"><summary>Mouvements d'argent <small>· ${cur.moves.length}</small></summary><div class="fold-body"><div class="list">${moves.map((t) => `<div class="item small"><div class="grow">${moveLabel[t.type]}${t.bankrollId ? ` · ${esc(bk(t.bankrollId)?.name || '')}` : ' · hors montante'}${t.note ? ` — <span class="muted">${esc(t.note)}</span>` : ''}<div class="muted tiny">${fmtDateTime(t.date)}</div></div><div class="amt">${signedMoney(sign(t), null)}</div></div>`).join('') || '<p class="muted">Aucun dépôt ni retrait noté.</p>'}</div></div></details>`;
};

const accountOf = (k) => { const key = k === '_' ? '' : k; return allAccounts(S).list.find((a) => a.key === key); };

function bmAddSheet() {
  openSheet(`<h2>Ajouter un bookmaker</h2><form id="bm-form" class="form">
    <label>Nom<input name="name" required list="bk-list-add" placeholder="Winamax" autofocus></label>
    <datalist id="bk-list-add">${['Winamax', 'Betclic', 'Unibet', 'Parions Sport', 'PMU', 'Mise-o-jeu', 'Bet365', 'Pinnacle'].map((x) => `<option value="${x}">`).join('')}</datalist>
    <div class="row gap"><button type="button" class="btn ghost grow" data-act="close-sheet">Annuler</button><button class="btn primary grow">Ajouter</button></div></form>`, (el) => {
    el.querySelector('#bm-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const name = e.target.name.value.trim(); const key = bmKey(name); if (!key) return;
      S.books[key] = { ...(S.books[key] || {}), name: S.books[key]?.name || name };
      log('bookmaker_ajouté', { summary: name }); await persist(); closeSheet();
      location.hash = `#/books/${encodeURIComponent(key)}`;
    });
  });
}

function bmRealSheet(k) {
  const a = accountOf(k); if (!a) return;
  openSheet(`<h2>Combien as-tu sur ${esc(a.name)} ?</h2><form id="real-form" class="form">
    <p class="small muted">Recopie le solde affiché dans l'appli ${esc(a.name)} (sans les paris en cours). Piton part de ce montant et le tient à jour avec tes montantes.</p>
    <label>Solde ${esc(a.name)}<input name="amount" inputmode="decimal" required autofocus></label>
    <div id="real-prev" class="small muted"></div>
    <div class="row gap"><button type="button" class="btn ghost grow" data-act="close-sheet">Annuler</button><button class="btn primary grow">Enregistrer</button></div></form>`, (el) => {
    const f = el.querySelector('#real-form');
    const upd = () => {
      const v = num(f.amount.value); const diff = round2(v - a.balance);
      el.querySelector('#real-prev').innerHTML = `<div>Calculé par Piton : <b>${balTxt(a.balance)}</b></div>${f.amount.value ? `<div>Écart : <b class="${diff ? 'warn' : 'pos'}">${diff > 0 ? '+' : ''}${balTxt(diff)}</b></div>
        ${diff ? '<div>La différence vient de tes paris hors montante, d\'un bonus ou d\'un mouvement pas noté : elle est gardée dans le journal, tes montantes ne bougent pas.</div>' : '<div class="pos">Tout colle ✓</div>'}` : ''}`;
    };
    f.addEventListener('input', upd); upd();
    f.addEventListener('submit', async (e) => {
      e.preventDefault();
      const v = round2(num(f.amount.value));
      S.books[a.key] = { ...(S.books[a.key] || {}), name: S.books[a.key]?.name || a.name, reported: { amount: v, date: new Date().toISOString() } };
      const adj = adjustmentTx(a.key, a.name, a, v, makeTx);
      await commit(adj ? [adj] : [], 'solde_réel', { summary: `${a.name} : ${v}${adj ? ` (ajustement ${adj.amount})` : ''}` });
      closeSheet(); toast(`Solde ${a.name} : ${balTxt(v)} ✓`); render();
    });
  });
}

function bmMoveSheet(k, type) {
  const a = accountOf(k); if (!a) return;
  const isW = type === 'withdrawal';
  const brs = activeBankrolls();
  const pre = brs.find((b) => (b.bookmakers || []).some((n) => bmKey(n) === a.key));
  moneySheet({
    title: `${isW ? 'Retrait' : 'Dépôt'} — ${a.name}`, b: null, confirmLabel: isW ? 'Enregistrer le retrait' : 'Enregistrer le dépôt',
    fields: `<label>Pour quelle cagnotte ?<select name="bankrollId"><option value="">Hors montante (mes autres paris)</option>${brs.map((b) => `<option value="${b.id}" ${pre?.id === b.id ? 'selected' : ''}>Montante ${esc(b.name)}</option>`).join('')}</select></label>
      <label>Note<input name="note"></label>${isW ? '<label class="check"><input type="checkbox" name="done" required> J\'ai réellement fait ce retrait chez le bookmaker</label>' : ''}`,
    onPreview: (f) => {
      const v = num(f.get('amount')); const b = bk(f.get('bankrollId'));
      const line = `<div>Solde ${esc(a.name)} : ${balTxt(a.balance)} → <b>${balTxt(a.balance + (isW ? -v : v))}</b></div>`;
      if (!b) return `${line}<div class="muted">Hors montante : ça ne touche à aucune cagnotte de montante.</div>`;
      const st = computeBankroll(b, S.transactions, S.tickets);
      return `${line}<div>Disponible ${esc(b.name)} : ${money(st.available, b)} → <b>${money(st.available + (isW ? -v : v), b)}</b></div>${isW && v > st.available ? '<div class="neg">Plus que le disponible de la montante.</div>' : ''}`;
    },
    onSubmit: async (f) => {
      const v = round2(num(f.get('amount'))); if (!(v > 0)) return false;
      const b = bk(f.get('bankrollId'));
      if (b && isW && !simulateWithdrawal(b, computeBankroll(b, S.transactions, S.tickets), v).valid) { toast('Montant supérieur au disponible de la montante.'); return false; }
      await commit([makeTx(b ? b.id : null, isW ? TX.WITHDRAWAL : TX.DEPOSIT, v, { bookmaker: a.name, note: f.get('note') || '' })],
        isW ? 'retrait_confirmé' : 'dépôt', { bankrollId: b?.id || null, summary: `${v} chez ${a.name}${b ? '' : ' (hors montante)'}` });
      toast(`${isW ? 'Retrait' : 'Dépôt'} de ${balTxt(v)} noté chez ${a.name}.`); return true;
    },
  });
}

// ---------------- Joindre une capture à un pari existant ----------------
async function attachImage(t, file) {
  if (!t || !file || !file.type?.startsWith('image/')) return;
  const hash = await db.sha256(file);
  const other = S.tickets.find((x) => x.id !== t.id && x.imageHash === hash);
  if (other) { toast(`Cette capture est déjà jointe à « ${ticketTitle(other)} ».`, 4000); return; }
  const old = t.imageId;
  const imageId = uid('img');
  await db.putImage(imageId, file);
  t.imageId = imageId; t.imageHash = hash;
  if (old) await db.deleteImage(old);
  log(old ? 'capture_remplacée' : 'capture_jointe', { ticketId: t.id, bankrollId: t.bankrollId, summary: ticketTitle(t) });
  await persist(); render();
  toast(old ? 'Capture remplacée ✓' : 'Capture jointe ✓ (rien d\'autre n\'a changé)');
}

// ---------------- Archiver une montante ----------------
async function setMontanteStatus(b, status) {
  if (!b) return;
  b.status = status;
  log(status === 'archived' ? 'montante_archivée' : 'montante_réactivée', { bankrollId: b.id, summary: b.name });
  await persist();
  toast(status === 'archived' ? `« ${b.name} » archivée. Tu la retrouves en bas de l'onglet Montantes.` : `« ${b.name} » est de nouveau en cours.`);
  if (status === 'archived' && location.hash.startsWith('#/b/')) location.hash = '#/bankrolls'; else render();
}
async function archiveMontante(b) {
  if (!b) return;
  const st = computeBankroll(b, S.transactions, S.tickets);
  const open = S.tickets.filter((t) => t.bankrollId === b.id && !isSettled(t.status)).length;
  const ok = await confirmSheet({
    title: `Archiver « ${b.name} » ?`,
    body: `<p>Elle disparaît de l'accueil et de la liste en cours. Rien n'est supprimé : ses paris restent dans l'historique et dans tes stats, et tu peux la remettre en cours quand tu veux.</p>
      ${st.available > 0.004 ? `<p class="small warn">Il reste ${money(st.available, b)} dans sa cagnotte : ils ne comptent plus dans tes montantes en cours (ils restent sur ton compte ${esc((b.bookmakers || [])[0] || 'bookmaker')}, en « hors montante »).</p>` : ''}
      ${open ? `<p class="small warn">${plural(open, 'pari')} encore en cours : pense à indiquer le résultat plus tard depuis l'historique.</p>` : ''}`,
    ok: 'Archiver',
  });
  if (ok) setMontanteStatus(b, 'archived');
}

// ---------------- Formulaires bankroll & mouvements ----------------
function bankrollForm(b) {
  const r = b?.rules || {};
  const p = b ? planOf(b) : { ...DEFAULT_PLAN };
  const isNew = !b;
  openSheet(`<h2>${isNew ? 'Nouvelle montante' : 'Modifier la montante'}</h2>
    <form id="b-form" class="form">
      <label>Nom<input name="name" required value="${esc(b?.name || '')}" placeholder="Montante de Noël"></label>
      <div class="grid2">
        ${isNew ? '<label>Capital initial<input name="initial" inputmode="decimal" required placeholder="10"></label>' : ''}
        <label>Objectif<input name="goal" inputmode="decimal" value="${b?.goal || ''}" placeholder="2000"></label>
        <label>Devise<select name="currency"><option value="€" ${cur(b) === '€' ? 'selected' : ''}>€</option><option value="$" ${cur(b) === '$' ? 'selected' : ''}>$</option></select></label>
        <label>Objectif calculé sur<select name="goalBasis"><option value="withdrawn">Sommes retirées</option><option value="withdrawn_profit" ${b?.goalBasis === 'withdrawn_profit' ? 'selected' : ''}>Retiré − argent investi</option></select></label>
        <label>État<select name="status">${[['active', 'Active'], ['paused', 'En pause'], ['done', 'Terminée'], ['archived', 'Archivée']].map(([v, l]) => `<option value="${v}" ${b?.status === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
        <label>Date de départ<input type="date" name="startDate" value="${b?.startDate || today()}"></label>
        <label>Échéance (facultatif)<input type="date" name="dueDate" value="${b?.dueDate || ''}"></label>
      </div>
      <label>Bookmakers (séparés par des virgules)<input name="bookmakers" value="${esc((b?.bookmakers || []).join(', '))}" placeholder="Winamax, Betclic"></label>
      <div class="plan-box">
        <div class="seg" role="radiogroup" aria-label="Mode">
          <label><input type="radio" name="mode" value="full" ${b?.mode !== 'semi' ? 'checked' : ''}><span>Full Auto<small>Piton calcule, tu joues</small></span></label>
          <label><input type="radio" name="mode" value="semi" ${b?.mode === 'semi' ? 'checked' : ''}><span>Manuel<small>je décide</small></span></label>
        </div>
        <div class="only-full">
          <p class="small">Piton calcule quoi rejouer et quoi retirer. <b>Il ne place aucun pari et ne fait aucun retrait</b> : c'est toi qui le fais chez ton bookmaker, puis tu le confirmes ici.</p>
          <p class="small"><b>Stratégie des relais.</b> Tu rejoues tout, sans retrait, jusqu'à ce que ta cagnotte double. À ce moment-là (un relais), Piton te dit quoi retirer :</p>
          <ul class="small">
            <li>au 1er relais, tu récupères l'argent sorti de ta poche ;</li>
            <li>aux suivants, tu mets de côté la moitié du gain fait depuis le relais d'avant ;</li>
            <li>la mise rejouée est arrondie à l'euro.</li>
          </ul>
          <label>Cote que tu joues d'habitude (sert juste à estimer)<input name="targetOdds" inputmode="decimal" value="${String(p.targetOdds).replace('.', ',')}"></label>
          <p class="small muted" id="plan-example"></p>
        </div>
        <div class="only-semi">
          <p class="small">Tu décides seul de tes mises, du moment où tu retires et de combien. Piton suit tout et tient le tableau de bord. Chaque mouvement d'argent te demande une validation.</p>
        </div>
      </div>
      <details><summary>Limites de risque</summary>
        <div class="grid2">
          <label>Mise max (% du capital)<input name="maxStakePct" inputmode="decimal" value="${r.maxStakePct ?? 100}"></label>
          <label>Exposition max (%)<input name="maxExposurePct" inputmode="decimal" value="${r.maxExposurePct ?? 100}"></label>
        </div>
      </details>
      <div class="row gap"><button type="button" class="btn ghost grow" data-act="close-sheet">Annuler</button><button class="btn primary grow">${isNew ? 'Créer' : 'Enregistrer'}</button></div>
    </form>`, (el) => {
    const form = el.querySelector('#b-form');
    const capital = () => num(form.initial?.value) || (b ? computeBankroll(b, S.transactions, S.tickets).available || b.initialCapital : 10);
    const readPlan = () => ({ targetOdds: num(form.targetOdds.value) > 1 ? num(form.targetOdds.value) : 1.5 });
    const sync = () => {
      form.dataset.mode = form.querySelector('[name=mode]:checked').value;
      const c = capital(); const o = readPlan().targetOdds; const goal = num(form.goal.value) || 2000;
      const fake = { id: '_sim', goal, mode: 'full', plan: { targetOdds: o } };
      const proj = projectToGoal(fake, [makeTx('_sim', TX.DEPOSIT, c)], []);
      const relays = proj.rows.filter((r) => r.relay).slice(0, 3)
        .map((r) => `palier ${r.palier} : retire ${money(r.withdraw, b)}`).join(' · ');
      el.querySelector('#plan-example').innerHTML = c > 0 && proj.rows.length
        ? `Exemple avec ${money(c, b)} à cote ${String(o).replace('.', ',')} : ${relays}… Objectif de ${money(goal, b)} en environ ${proj.paliers} paliers gagnés d'affilée.` : '';
    };
    form.addEventListener('input', sync); form.addEventListener('change', sync); sync();
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const f = new FormData(e.target);
      const data = {
        plan: readPlan(),
        name: f.get('name').trim(), goal: round2(num(f.get('goal'))), currency: f.get('currency'), goalBasis: f.get('goalBasis'),
        mode: f.get('mode'), status: f.get('status'), startDate: f.get('startDate'), dueDate: f.get('dueDate'),
        bookmakers: f.get('bookmakers').split(',').map((s) => s.trim()).filter(Boolean),
        rules: {
          maxStakePct: num(f.get('maxStakePct')) || 100, maxExposurePct: num(f.get('maxExposurePct')) || 100,
        },
      };
      if (isNew) {
        const initial = round2(num(f.get('initial')));
        if (!(initial > 0)) { toast('Capital initial requis.'); return; }
        const nb = { id: uid('br'), initialCapital: initial, createdAt: new Date().toISOString(), ...data };
        S.bankrolls.push(nb);
        await commit([makeTx(nb.id, TX.DEPOSIT, initial, { note: 'Capital initial' })], 'bankroll_créée', { bankrollId: nb.id, summary: `${nb.name} — ${initial} → ${nb.goal}` });
        closeSheet(); location.hash = `#/b/${nb.id}`;
      } else {
        Object.assign(b, data);
        log('bankroll_modifiée', { bankrollId: b.id, summary: b.name });
        await persist(); closeSheet(); render();
      }
    });
  });
}

function moneySheet({ title, b, fields = '', confirmLabel, onPreview, onSubmit, prefill = '' }) {
  openSheet(`<h2>${esc(title)}</h2><form id="m-form" class="form">
    <label>Montant<input name="amount" inputmode="decimal" required value="${prefill}" autofocus></label>${fields}
    <div id="m-prev" class="card small"></div>
    <div class="row gap"><button type="button" class="btn ghost grow" data-act="close-sheet">Annuler</button><button class="btn primary grow">${esc(confirmLabel)}</button></div></form>`, (el) => {
    const form = el.querySelector('#m-form');
    const upd = () => { el.querySelector('#m-prev').innerHTML = onPreview(new FormData(form)); };
    form.addEventListener('input', upd); upd();
    form.addEventListener('submit', async (e) => { e.preventDefault(); if (await onSubmit(new FormData(form))) { closeSheet(); render(); } });
  });
}

function withdrawSheet(b, prefill, fromPlan = false) {
  moneySheet({
    title: fromPlan ? 'Combien as-tu retiré ?' : `Retrait — ${b.name}`, b, prefill, confirmLabel: 'Enregistrer le retrait',
    fields: `${fromPlan ? `<p class="small muted" style="margin:0">Piton proposait ${money(prefill, b)}. Tu as gardé plus ou moins ? Mets le vrai montant : la suite est recalculée.</p>` : ''}${bmField(b)}<label class="check"><input type="checkbox" name="done" required> J'ai réellement effectué ce retrait chez le bookmaker</label>`,
    onPreview: (f) => {
      const st = computeBankroll(b, S.transactions, S.tickets);
      const sim = simulateWithdrawal(b, st, num(f.get('amount')));
      return `${sim.valid && num(f.get('amount')) ? `<div class="big-line">Ensuite tu rejoues <b>${money(sim.availableAfter, b)}</b></div>` : ''}<div>Disponible : ${money(sim.availableBefore, b)} → <b>${money(sim.availableAfter, b)}</b></div>
        <div>Sécurisé : ${money(sim.securedBefore, b)} → <b class="pos">${money(sim.securedAfter, b)}</b></div>
        <div>Toujours engagé : ${money(sim.exposedAfter, b)}</div>
        ${st.goal ? `<div>Objectif : ${Math.round(sim.progressAfter * 100)} %</div>` : ''}
        <div class="muted">Un retrait n'est pas un gain : il déplace l'argent du bookmaker vers tes gains sécurisés.</div>
        ${!sim.valid && num(f.get('amount')) ? '<div class="neg">Montant supérieur au disponible.</div>' : ''}`;
    },
    onSubmit: async (f) => {
      const a = round2(num(f.get('amount')));
      const st = computeBankroll(b, S.transactions, S.tickets);
      if (!simulateWithdrawal(b, st, a).valid) { toast('Montant invalide.'); return false; }
      await commit([makeTx(b.id, TX.WITHDRAWAL, a, f.get('bookmaker') ? { bookmaker: f.get('bookmaker') } : {})], 'retrait_confirmé', { bankrollId: b.id, summary: `${a}` });
      const nx = nextAction(b, S.transactions, S.tickets);
      toast(nx.kind === 'ready' || nx.kind === 'free' ? `Retrait de ${money(a, b)} enregistré. Palier ${nx.step} : ${money(nx.kind === 'free' ? nx.available : nx.stake, b)} à jouer.` : `Retrait de ${money(a, b)} enregistré.`, 5000); return true;
    },
  });
}

function depositSheet(b) {
  moneySheet({
    title: `Dépôt — ${b.name}`, b, confirmLabel: 'Enregistrer le dépôt',
    fields: `${bmField(b)}<label>Note<input name="note" placeholder="Recharge"></label>`,
    onPreview: () => '<span class="muted">Un dépôt est de l\'argent frais : il augmente l\'argent investi, jamais les gains.</span>',
    onSubmit: async (f) => {
      const a = round2(num(f.get('amount'))); if (!(a > 0)) return false;
      await commit([makeTx(b.id, TX.DEPOSIT, a, { note: f.get('note'), ...(f.get('bookmaker') ? { bookmaker: f.get('bookmaker') } : {}) })], 'dépôt', { bankrollId: b.id, summary: `${a}` });
      toast('Dépôt enregistré.'); return true;
    },
  });
}

function transferSheet(b) {
  const others = S.bankrolls.filter((x) => x.id !== b.id && x.status !== 'archived');
  if (!others.length) { toast('Crée une autre montante pour faire un transfert.'); return; }
  moneySheet({
    title: `Transfert depuis ${b.name}`, b, confirmLabel: 'Transférer',
    fields: `<label>Vers<select name="to">${others.map((o) => `<option value="${o.id}">${esc(o.name)}</option>`).join('')}</select></label><label>Note<input name="note"></label>`,
    onPreview: (f) => {
      const st = computeBankroll(b, S.transactions, S.tickets);
      return `<div>Disponible ${esc(b.name)} : ${money(st.available, b)} → ${money(st.available - num(f.get('amount')), b)}</div><div class="muted">Enregistré comme transfert : ni gain, ni dépôt.</div>`;
    },
    onSubmit: async (f) => {
      const a = round2(num(f.get('amount')));
      const st = computeBankroll(b, S.transactions, S.tickets);
      if (!(a > 0) || a > st.available) { toast('Montant invalide.'); return false; }
      await commit(makeTransfer(b.id, f.get('to'), a, f.get('note')), 'transfert', { bankrollId: b.id, summary: `${a} → ${bk(f.get('to')).name}` });
      toast('Transfert enregistré.'); return true;
    },
  });
}

function correctionSheet(b) {
  moneySheet({
    title: `Correction — ${b.name}`, b, confirmLabel: 'Enregistrer la correction',
    fields: `${bmField(b)}<label>Raison (obligatoire)<input name="note" required placeholder="Écart avec le solde bookmaker"></label>`,
    onPreview: (f) => {
      const st = computeBankroll(b, S.transactions, S.tickets);
      return `<div>Montant signé : + ajoute, − retire.</div><div>Disponible : ${money(st.available, b)} → <b>${money(st.available + num(f.get('amount')), b)}</b></div>`;
    },
    onSubmit: async (f) => {
      const a = round2(num(f.get('amount'))); if (!a) return false;
      await commit([makeTx(b.id, TX.CORRECTION, a, { note: f.get('note'), ...(f.get('bookmaker') ? { bookmaker: f.get('bookmaker') } : {}) })], 'correction', { bankrollId: b.id, summary: `${a} — ${f.get('note')}` });
      toast('Correction enregistrée dans le journal.'); return true;
    },
  });
}

function simulateSheet(b) {
  const st = computeBankroll(b, S.transactions, S.tickets);
  openSheet(`<h2>Simuler une mise — ${esc(b.name)}</h2><form class="form" id="sim">
    <div class="grid2"><label>Mise<input name="stake" inputmode="decimal" value="${st.available}"></label><label>Cote<input name="odds" inputmode="decimal" placeholder="1.50"></label></div>
    <div id="sim-out" class="card small"></div><p class="small muted">Simulation uniquement : rien n'est enregistré.</p>
    <button type="button" class="btn ghost" data-act="close-sheet">Fermer</button></form>`, (el) => {
    const f = el.querySelector('#sim');
    const upd = () => {
      const s = num(f.stake.value); const o = num(f.odds.value);
      const sig = riskSignal(b, st, s, { dataComplete: o > 1 });
      el.querySelector('#sim-out').innerHTML = `<div class="row between"><b>Signal</b>${signalChip(sig)}</div><p>${esc(sig.reason)}</p>
        ${o > 1 ? `<div>Si gagné : ${money(st.available - s + s * o, b)} dispo (+${money(s * o - s, b)})</div><div>Si perdu : ${money(st.available - s, b)} dispo</div><div>Probabilité implicite : ${Math.round(100 / o)} % (marge du bookmaker incluse)</div>` : ''}`;
    };
    f.addEventListener('input', upd); upd();
  });
}

async function settle(id, status) {
  const t = tk(id); const b = bk(t.bankrollId);
  if (t.status === status) return;
  let cash;
  if (status === TICKET_STATUS.CASHOUT) {
    const v = prompt('Montant encaissé (cash-out) :', '');
    if (v === null) return; cash = num(v);
    if (!(cash >= 0)) { toast('Montant invalide.'); return; }
  }
  const newReturn = settlementAmount(t, status, cash);
  if (b && b.mode === 'semi') {
    const st = computeBankroll(b, S.transactions, S.tickets);
    const prevRet = isSettled(t.status) ? (t.settledReturn || 0) : 0;
    const delta = (newReturn ?? 0) - prevRet;
    const ok = await confirmSheet({
      title: `Marquer « ${STATUS_LABEL[status]} »`,
      body: `<p>${esc(ticketTitle(t))}</p><p>Disponible : ${money(st.available, b)} → <b>${money(st.available + delta, b)}</b></p>${newReturn === null ? '<p class="muted">Aucun montant ne sera compté tant que le résultat n\'est pas confirmé.</p>' : ''}`,
    });
    if (!ok) return;
  }
  const txs = b ? settleTicketTxs(t, status, S.transactions, cash) : [];
  const prev = t.status;
  t.status = status;
  t.settledReturn = newReturn ?? 0;
  t.settledAt = isSettled(status) ? new Date().toISOString() : null;
  await commit(txs, 'règlement', { ticketId: id, bankrollId: t.bankrollId, summary: `${STATUS_LABEL[prev]} → ${STATUS_LABEL[status]}${newReturn !== null ? ` (retour ${newReturn})` : ''}` });
  const plan = b && (status === 'won' || status === 'cashout') ? nextAction(b, S.transactions, S.tickets) : null;
  if (plan && plan.kind === 'withdraw' && plan.lastWon) {
    toast(`Palier ${plan.lastWon.step} gagné : relais ! Tu as ${money(plan.available, b)}. Retire ${money(plan.withdraw, b)} → palier ${plan.step} : rejoue ${money(plan.stake, b)}.`, 7000);
  } else if (plan && plan.kind === 'ready' && plan.lastWon) {
    toast(`Palier ${plan.lastWon.step} gagné. Pas de retrait : rejoue ${money(plan.stake, b)} (prochain relais à ${money(plan.nextRelayAt, b)}).`, 6000);
  } else if (status === 'won') toast(`Ticket réglé : GAGNÉ. Mise : ${money(t.stake, b)}. Retour : ${money(newReturn, b)}.${b ? ' Montante mise à jour.' : ''}`, 5000);
  else if (status === 'lost') toast(`Ticket réglé : PERDU. Mise perdue : ${money(t.stake, b)}.${b ? ' Capital restant recalculé.' : ''}`, 5000);
  else if (status === 'void') toast('Ticket remboursé : mise rendue.');
  else if (status === 'review') toast('Marqué « À vérifier » : rien n\'est compté.');
  else toast(`Statut : ${STATUS_LABEL[status]}.`);
  render();
}

// ---------------- Scanner ----------------
function setScanStatus(msg) { const el = $('#scan-status'); if (el) el.innerHTML = msg ? `<div class="spinner"></div> ${esc(msg)}` : ''; }

async function enqueue(blobs) {
  for (const blob of blobs) {
    if (!blob || !blob.type?.startsWith('image/')) continue;
    scanQueue.push({ blob, hash: await db.sha256(blob) });
  }
  if (!draft) nextInQueue();
}

async function nextInQueue() {
  const item = scanQueue.shift();
  if (!item) return;
  if (location.hash.split('?')[0] !== '#/scan') {
    // Attendre la fin de la navigation (qui ferme les feuilles) avant d'en ouvrir une.
    await new Promise((resolve) => { window.addEventListener('hashchange', () => setTimeout(resolve, 0), { once: true }); location.hash = '#/scan'; });
  }
  const existing = S.tickets.find((t) => t.imageHash === item.hash);
  if (existing) {
    const open = await confirmSheet({ title: 'Capture déjà importée', body: `<p>Cette capture correspond déjà à <b>${esc(ticketTitle(existing))}</b>. Aucun doublon ne sera créé.</p>`, ok: 'Voir le ticket', cancel: 'Ignorer' });
    if (open) { scanQueue = []; location.hash = `#/t/${existing.id}`; } else nextInQueue();
    return;
  }
  render();
  setScanStatus('Analyse de la capture…');
  let text = ''; let parsed = null;
  if (await aiAvailable()) {
    try {
      setScanStatus('Lecture par l\'IA…');
      ({ ticket: parsed } = await pushApi('/ai/read', await imageForAi(item.blob)));
    } catch (e) { parsed = null; toast(`IA indisponible (${e.message}) : lecture classique.`, 4000); }
  }
  if (!parsed) try {
    const { recognize } = await import('./ocr.js');
    ({ text } = await recognize(item.blob, setScanStatus));
    parsed = parseTicketText(text);
  } catch (e) {
    setScanStatus('');
    toast(`${e.message || 'Lecture impossible'} — saisie manuelle proposée.`, 5000);
    parsed = { kind: 'ticket', fields: {}, selections: [], confidence: {}, notes: ['La lecture automatique a échoué : saisis les informations.'] };
  }
  setScanStatus('');

  if (parsed.kind === 'unrelated' || parsed.kind === 'bookmaker_page') {
    const go = await confirmSheet({
      title: parsed.kind === 'unrelated' ? 'Aucun pari détecté' : 'Page de bookmaker sans ticket',
      body: '<p>Cette image ne ressemble pas à un ticket de pari exploitable. Aucun ticket ne sera créé.</p>',
      ok: 'Saisir quand même', cancel: 'Ignorer',
    });
    if (!go) { nextInQueue(); render(); return; }
  }
  if (parsed.kind === 'result') {
    const ref = parsed.fields.ref;
    const match = ref && S.tickets.find((t) => t.ref && t.ref.toLowerCase() === ref.toLowerCase());
    if (match && parsed.fields.shownStatus && parsed.fields.shownStatus !== 'pending') {
      const go = await confirmSheet({ title: 'Capture de résultat', body: `<p>Elle correspond au ticket <b>${esc(ticketTitle(match))}</b> et affiche « ${esc(STATUS_LABEL[parsed.fields.shownStatus])} ».</p><p>Mettre à jour ce ticket ? (Pas de nouveau ticket créé.)</p>`, ok: 'Mettre à jour', cancel: 'Ignorer' });
      if (go) await settle(match.id, parsed.fields.shownStatus);
      nextInQueue(); render(); return;
    }
    const go = await confirmSheet({ title: 'Capture de résultat', body: '<p>Cette image ressemble à un résultat ou à un historique de pari, pas à un nouveau ticket. Ouvre le ticket concerné pour indiquer le résultat.</p>', ok: 'Créer un ticket quand même', cancel: 'Ignorer' });
    if (!go) { nextInQueue(); render(); return; }
  }

  const imageId = uid('img');
  await db.putImage(imageId, item.blob);
  const pre = new URLSearchParams(location.hash.split('?')[1] || '').get('b');
  const act = activeBankrolls();
  draft = {
    fromScan: true, kind: parsed.kind, imageId, imageHash: item.hash, ocrText: text,
    bankrollId: pre || (act.length === 1 ? act[0].id : ''),
    ...parsed.fields, selections: parsed.selections || [], confidence: parsed.confidence, notes: parsed.notes,
  };
  render();
}

async function pasteImage() {
  try {
    const items = await navigator.clipboard.read();
    const blobs = [];
    for (const it of items) {
      const type = it.types.find((t) => t.startsWith('image/'));
      if (type) blobs.push(await it.getType(type));
    }
    if (!blobs.length) { toast('Aucune image dans le presse-papiers. Copie d\'abord la capture.'); return; }
    enqueue(blobs);
  } catch {
    toast('Collage refusé. Utilise « Importer des captures ».');
  }
}

async function checkSharedFiles() {
  if (!('caches' in window)) return;
  const cache = await caches.open('piton-share');
  const keys = await cache.keys();
  if (!keys.length) return;
  const blobs = [];
  for (const k of keys) { const r = await cache.match(k); blobs.push(await r.blob()); await cache.delete(k); }
  enqueue(blobs);
}

/** Partage (iPhone : « Enregistrer dans Fichiers ») ou téléchargement. */
async function shareFiles(files) {
  if (navigator.canShare?.({ files })) { try { await navigator.share({ files }); } catch { /* annulé */ } return; }
  for (const f of files) { const a = document.createElement('a'); a.href = URL.createObjectURL(f); a.download = f.name; a.click(); }
}

// ---------------- Routeur ----------------
function route() {
  const [path, query] = location.hash.replace(/^#/, '').split('?');
  const params = new URLSearchParams(query || '');
  const parts = (path || '/').split('/').filter(Boolean);
  if (!parts.length) return { name: 'home', html: views.home() };
  switch (parts[0]) {
    case 'bankrolls': return { name: 'bankrolls', html: views.bankrolls() };
    case 'b': return { name: 'bankrolls', html: views.bankroll(parts[1]) };
    case 'books': return { name: 'books', html: views.books(parts[1] ? decodeURIComponent(parts[1]).replace(/^_$/, '') : undefined) };
    case 't': return { name: 'history', html: views.ticket(parts[1]) };
    case 'scan': return { name: 'scan', html: views.scan(params) };
    case 'history': return { name: 'history', html: views.history() };
    case 'settings': return { name: 'settings', html: views.settings() };
    default: return { name: 'home', html: views.home() };
  }
}

function render() {
  const { name, html } = route();
  const main = $('#main');
  main.innerHTML = html;
  document.querySelectorAll('nav.tabbar a').forEach((a) => a.classList.toggle('on', a.dataset.tab === name));
  hydrateImages(main);
  if ($('#ticket-form')) updateRisk();
  if (name === 'settings') {
    navigator.storage?.persisted?.().then((p) => { const el = $('#persist-status'); if (el) el.textContent = p ? 'Stockage protégé contre l\'effacement automatique.' : 'Astuce : installe Piton sur l\'écran d\'accueil pour mieux protéger les données.'; });
  }
}

// ---------------- Événements ----------------
// ---------------- Glisser une montante vers la gauche ----------------
const SWIPE_W = 168;
let swipe = null; // { card, x0, y0, dx, base, locked }
const closeSwipes = (except) => document.querySelectorAll('.swipe.open').forEach((s) => { if (s !== except) { s.classList.remove('open'); s.querySelector('.mcard').style.transform = ''; } });
document.addEventListener('pointerdown', (e) => {
  const card = e.target.closest('.swipe > .mcard');
  if (!card) { if (!e.target.closest('.swipe-actions')) closeSwipes(); return; }
  closeSwipes(card.parentElement);
  swipe = { card, x0: e.clientX, y0: e.clientY, dx: 0, base: card.parentElement.classList.contains('open') ? -SWIPE_W : 0, locked: null };
});
document.addEventListener('pointermove', (e) => {
  if (!swipe) return;
  const dx = e.clientX - swipe.x0; const dy = e.clientY - swipe.y0;
  if (swipe.locked === null && (Math.abs(dx) > 8 || Math.abs(dy) > 8)) swipe.locked = Math.abs(dx) > Math.abs(dy) ? 'x' : 'y';
  if (swipe.locked !== 'x') return;
  swipe.dx = dx;
  const x = Math.max(-SWIPE_W - 30, Math.min(0, swipe.base + dx));
  swipe.card.style.transition = 'none'; swipe.card.parentElement.classList.add('moving');
  swipe.card.style.transform = `translateX(${x}px)`;
});
const endSwipe = () => {
  if (!swipe) return;
  const { card, base, dx, locked } = swipe; swipe = null;
  card.style.transition = ''; card.parentElement.classList.remove('moving');
  if (locked !== 'x') return;
  const open = base + dx < -SWIPE_W / 2.5;
  card.parentElement.classList.toggle('open', open);
  card.style.transform = open ? `translateX(${-SWIPE_W}px)` : '';
  card.dataset.swiped = '1'; setTimeout(() => { delete card.dataset.swiped; }, 350);
};
document.addEventListener('pointerup', endSwipe);
document.addEventListener('pointercancel', endSwipe);
// Un glissement n'ouvre pas la montante ; un toucher sur une carte ouverte la referme.
document.addEventListener('click', (e) => {
  const card = e.target.closest('.swipe > .mcard');
  if (!card) return;
  if (card.dataset.swiped || card.parentElement.classList.contains('open')) {
    e.preventDefault(); e.stopPropagation();
    if (!card.dataset.swiped) closeSwipes();
  }
}, true);

document.addEventListener('click', async (e) => {
  const el = e.target.closest('[data-act]');
  if (!el) return;
  const act = el.dataset.act; const id = el.dataset.id;
  switch (act) {
    case 'close-sheet': closeSheet(); break;
    case 'new-bankroll': bankrollForm(); break;
    case 'edit-bankroll': bankrollForm(bk(id)); break;
    case 'withdraw': withdrawSheet(bk(id), el.dataset.amount || ''); break;
    case 'plan-withdraw': {
      const b = bk(id); const amount = round2(num(el.dataset.amount));
      withdrawSheet(b, amount, true); break;
    }
    case 'deposit': depositSheet(bk(id)); break;
    case 'transfer': transferSheet(bk(id)); break;
    case 'correction': correctionSheet(bk(id)); break;
    case 'simulate': simulateSheet(bk(id)); break;
    case 'settle': settle(id, el.dataset.s); break;
    case 'paste': pasteImage(); break;
    case 'manual': {
      const act2 = activeBankrolls();
      const pre = new URLSearchParams(location.hash.split('?')[1] || '').get('b');
      draft = { fromScan: false, selections: [], bankrollId: pre || (act2.length === 1 ? act2[0].id : '') };
      const pb = bk(draft.bankrollId);
      if (pb && pb.mode === 'full') { const a = nextAction(pb, S.transactions, S.tickets); if (a.kind === 'ready' || a.kind === 'withdraw') draft.stake = a.stake; }
      render(); break;
    }
    case 'add-sel': $('#sels').insertAdjacentHTML('beforeend', selRow({})); break;
    case 'del-sel': el.closest('.sel').remove(); updateRisk(); break;
    case 'cancel-draft': case 'ignore-draft': {
      if (draft?.imageId && !draft.editId) await db.deleteImage(draft.imageId);
      const wasEdit = draft?.editId; draft = null;
      if (wasEdit) location.hash = `#/t/${wasEdit}`;
      else if (scanQueue.length) nextInQueue(); else render();
      break;
    }
    case 'edit-ticket': {
      const t = tk(id);
      draft = { ...JSON.parse(JSON.stringify(t)), editId: id, fromScan: false, bankrollId: t.bankrollId || 'none', confidence: {} };
      location.hash = '#/scan'; break;
    }
    case 'attach-image': $('#attach-input')?.click(); break;
    case 'delete-ticket': {
      const t = tk(id);
      const ok = await confirmSheet({ title: 'Supprimer ce ticket ?', body: '<p>Son impact financier sera annulé par des écritures inverses (tracées dans le journal). La capture sera supprimée.</p>', ok: 'Supprimer', danger: true });
      if (!ok) return;
      const txs = reverseTicketTxs(t, S.transactions);
      S.tickets = S.tickets.filter((x) => x.id !== id);
      if (t.imageId) await db.deleteImage(t.imageId);
      await commit(txs, 'ticket_supprimé', { bankrollId: t.bankrollId, summary: `${ticketTitle(t)} — mise ${t.stake}` });
      toast('Ticket supprimé.'); history.back(); break;
    }
    case 'hist-tab': histFilter.tab = el.dataset.tab; render(); break;
    case 'bm-add': bmAddSheet(); break;
    case 'ai-find': {
      const t = tk(id); if (!t) break;
      t.aiHint = ($('#ai-hint')?.value || '').trim().slice(0, 300);
      toast('L\'IA cherche le match…', 2500);
      try { await aiFind(t); await persist(); render(); toast(t.aiFind.found ? 'Match trouvé ✓' : 'Pas sûr : précise-lui un détail.', 3500); }
      catch (e) { t.aiFindErr = Date.now(); aiLastError = e.message; aiSearchRefused(e); await persist(); render(); toast(e.message, 4000); }
      break;
    }
    case 'ai-check': {
      const t = tk(id); if (!t) break;
      if ($('#ai-hint')) t.aiHint = $('#ai-hint').value.trim().slice(0, 300);
      toast('L\'IA cherche le résultat…', 2500);
      try { await aiCheck(t); liveScores.delete(t.id); await persist(); await refreshScores({ force: true }); mergeAi(t); render(); toast(t.ai.proposal.status ? 'Résultat trouvé ✓' : (t.ai.proposal.why || 'Pas encore de résultat publié.'), 3500); }
      catch (e) { if (aiSearchRefused(e)) { await persist(); render(); } toast(e.message, 4000); }
      break;
    }
    case 'toggle-ai': S.settings.aiOff = aiOn(); await persist(); render(); break;
    case 'ai-search-retry': S.settings.aiSearchOff = false; aiLastError = ''; for (const t of S.tickets) delete t.aiFindErr; await persist(); render(); refreshScores({ force: true }); toast('Recherche Google réactivée : nouvel essai…'); break;
    case 'score-refresh': toast('Recherche des scores…', 1500); await refreshScores({ force: true }); break;
    case 'score-reject': {
      const t = tk(id); const s = t.selections[Number(el.dataset.i)]; const x = liveScores.get(id)?.results[Number(el.dataset.i)];
      if (x?.game) s.espnReject = [...(s.espnReject || []), x.game.id];
      delete s.espn; liveScores.delete(id); await persist();
      toast('Ce match est écarté. Piton cherche un autre match…', 2500); render(); await refreshScores({ force: true }); break;
    }
    case 'score-unreject': { const s = tk(id).selections[Number(el.dataset.i)]; delete s.espnReject; liveScores.delete(id); await persist(); render(); await refreshScores({ force: true }); break; }
    case 'backup-on': enableBackup(); break;
    case 'backup-now': await backupNow({ quiet: false }); render(); break;
    case 'backup-code': showCodeSheet(); break;
    case 'backup-restore': restoreSheet(); break;
    case 'backup-off': {
      const ok = await confirmSheet({ title: 'Désactiver la sauvegarde en ligne ?', body: '<p>Plus rien ne sera envoyé. La dernière copie reste sur ton serveur, chiffrée : garde ton code si tu veux pouvoir la récupérer.</p>', ok: 'Désactiver', danger: true });
      if (!ok) return;
      delete S.settings.backupCode; delete S.settings.backupId; localStorage.removeItem('piton-backup-at'); await persist(); render(); break;
    }
    case 'more-actions': {
      const b = bk(id); if (!b) return;
      const c = await choiceSheet({ title: b.name, body: '<p class="small muted">Autres actions sur cette montante.</p>', options: [['transfer', 'Transférer vers une autre montante', ''], ['simulate', 'Simuler une mise', ''], ['correction', 'Corriger un montant', ''], ['edit', 'Modifier la montante', ''],
        b.status === 'active' ? ['archive', 'Archiver la montante', ''] : ['unarchive', 'Remettre en cours', ''], ['', 'Fermer', 'ghost']] });
      if (c === 'transfer') transferSheet(b); else if (c === 'simulate') simulateSheet(b); else if (c === 'correction') correctionSheet(b); else if (c === 'edit') bankrollForm(b);
      else if (c === 'archive') archiveMontante(b); else if (c === 'unarchive') setMontanteStatus(b, 'active');
      break;
    }
    case 'archive': archiveMontante(bk(id)); break;
    case 'unarchive': { const b = bk(id); if (b.status === 'done') { b.reopened = true; delete b.finishReason; } setMontanteStatus(b, 'active'); break; }
    case 'push-on': enablePush(); break;
    case 'push-off': disablePush(); break;
    case 'push-test': try { const r = await pushApi('/test', {}); toast(r.devices ? 'Test envoyé : la notification arrive dans quelques secondes.' : 'Aucun appareil inscrit : réactive les notifications.', 5000); } catch (e) { toast(`Échec : ${e.message}`, 5000); } break;
    case 'toggle-scores': S.settings.autoScores = !scoresOn(); await persist(); render(); if (scoresOn()) refreshScores({ force: true }); break;
    case 'bm-real': bmRealSheet(el.dataset.k); break;
    case 'bm-move': bmMoveSheet(el.dataset.k, el.dataset.type); break;
    case 'bm-history': histFilter = { ...histFilter, bm: el.dataset.name, tab: 'tickets' }; location.hash = '#/history'; break;
    case 'export-csv-list': {
      const name = (id2) => bk(id2)?.name || '';
      await shareFiles([new File([ticketsCSV(filterTickets(S.tickets, histFilter), name)], `piton-tickets-${today()}.csv`, { type: 'text/csv' })]);
      break;
    }
    case 'export-csv': {
      const name = (id2) => bk(id2)?.name || '';
      await shareFiles([
        new File([ticketsCSV(S.tickets, name)], `piton-tickets-${today()}.csv`, { type: 'text/csv' }),
        new File([transactionsCSV(S.transactions, name)], `piton-mouvements-${today()}.csv`, { type: 'text/csv' }),
      ]);
      break;
    }
    case 'export': case 'export-light': {
      const json = await db.exportAll(S, act === 'export');
      await shareFiles([new File([json], `piton-sauvegarde-${today()}.json`, { type: 'application/json' })]);
      break;
    }
    case 'wipe': {
      const ok = await confirmSheet({ title: 'Tout effacer ?', body: '<p>Toutes les montantes, bankrolls, paris et captures de ce téléphone seront supprimés définitivement. Exporte une sauvegarde avant si besoin.</p>', ok: 'Tout effacer', danger: true });
      if (!ok) return;
      for (const k of await db.allImageKeys()) await db.deleteImage(k);
      S = db.emptyState(); await persist(); location.hash = '#/'; render(); break;
    }
    default: break;
  }
});

document.addEventListener('change', async (e) => {
  if (e.target.id === 'attach-input') { await attachImage(tk(e.target.dataset.id), e.target.files?.[0]); e.target.value = ''; return; }
  const inp = e.target.closest('[data-input]');
  if (inp?.dataset.input === 'pick') { await enqueue([...inp.files]); inp.value = ''; }
  if (inp?.dataset.input === 'import') {
    const file = inp.files[0]; if (!file) return;
    const ok = await confirmSheet({ title: 'Importer la sauvegarde ?', body: '<p>Les données actuelles de ce téléphone seront remplacées par celles du fichier.</p>', ok: 'Remplacer', danger: true });
    if (ok) { try { S = { ...db.emptyState(), ...(await db.importAll(await file.text())) }; toast('Sauvegarde importée.'); render(); } catch (err) { toast(err.message); } }
    inp.value = '';
  }
  if (inp?.dataset.input === 'currency') { S.settings.currency = inp.value; await persist(); }
  if (inp?.dataset.input === 'push-server') { const v = inp.value.trim(); if (v && !okServer(v)) { toast('L\'adresse doit commencer par https://'); return; } S.settings.pushServer = v; await persist(); toast('Adresse enregistrée.'); }
  if (e.target.closest('#hist-form')) {
    const f = new FormData($('#hist-form'));
    histFilter = { ...histFilter, ...Object.fromEntries(f.entries()) }; render();
  }
});

document.addEventListener('input', (e) => { if (e.target.closest('#ticket-form')) updateRisk(); });
document.addEventListener('submit', (e) => { if (e.target.id === 'ticket-form') { e.preventDefault(); saveDraft(e.target); } });
document.addEventListener('paste', (e) => {
  const files = [...(e.clipboardData?.files || [])].filter((f) => f.type.startsWith('image/'));
  if (files.length) { e.preventDefault(); enqueue(files); }
});

window.addEventListener('hashchange', () => { closeSheet(); render(); window.scrollTo(0, 0); });

// ---------------- Démarrage ----------------
(async function init() {
  S = await db.loadState();
  if (closeFinished()) await persist();
  db.requestPersist();
  render();
  aiAvailable().then((ok) => { if (ok && location.hash.startsWith('#/settings')) render(); });
  refreshScores({ force: true });
  setInterval(() => { if (document.visibilityState === 'visible') refreshScores(); }, 60e3);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') refreshScores(); else { clearTimeout(backupTimer); backupNow(); } });
  if (new URLSearchParams(location.hash.split('?')[1] || '').get('shared')) checkSharedFiles();
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
})();
