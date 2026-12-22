// Piton — application (UI). Toute la logique financière passe par engine.js.
import {
  TX, TICKET_STATUS, STATUS_LABEL, round2, isSettled, totalOdds, potentialReturn,
  computeBankroll, riskSignal, impliedProbability, withdrawalSuggestion, simulateWithdrawal,
  findDuplicate, uid, makeTx, makeTransfer, settleTicketTxs, settlementAmount,
  reverseTicketTxs, restakeTxs, fmtMoney,
} from './engine.js';
import { parseTicketText } from './parser.js';
import { planOf, nextAction, projectToGoal, dashboardStats, DEFAULT_PLAN } from './plan.js';
import { filterTickets, computeStats, summary, settledDate, ticketsCSV, transactionsCSV } from './stats.js';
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

// ---------------- Rendu commun ----------------
const signalChip = (sig) => `<span class="sig sig-${sig.level}" title="${esc(sig.reason)}">${esc(sig.label)}</span>`;
const statusChip = (s) => `<span class="st st-${s}">${esc(STATUS_LABEL[s] || s)}</span>`;
const modeName = (b) => (b.mode === 'full' ? 'Full Auto' : 'Manuel');
const modeChip = (b) => `<span class="chip">${modeName(b)}</span>`;

const pct = (p) => (p * 100 < 0.01 ? 'moins de 0,01 %' : `${(p * 100).toLocaleString('fr-FR', { maximumFractionDigits: p * 100 < 1 ? 2 : 0 })} %`);

/** Carte « Où j'en suis » : ce que dit le plan, maintenant. */
function nowCard(b) {
  const a = nextAction(b, S.transactions, S.tickets);
  const st = computeBankroll(b, S.transactions, S.tickets);
  const odds = planOf(b).targetOdds;
  let body = ''; let btn = '';
  switch (a.kind) {
    case 'open':
      body = `<div class="now-title">Palier ${a.step} en cours${a.count > 1 ? ` · ${a.count} tickets` : ''}</div>
        <div><b>${money(a.stake, b)}</b> joués · retour possible <b>${money(a.potential, b)}</b></div>
        ${a.count > 1 ? `<p class="small warn">Plusieurs tickets en cours dans la même montante : Piton calculera le relais quand tous seront réglés.</p>
        <div class="list">${a.tickets.map(ticketRow).join('')}</div>` : ''}`;
      btn = a.count > 1 ? '' : `<a class="btn small" href="#/t/${a.ticket.id}">Indiquer le résultat</a>`;
      break;
    case 'withdraw': {
      const why = {
        recover: 'Relais : ta cagnotte a doublé. Tu récupères d\'abord l\'argent sorti de ta poche.',
        secure: 'Relais : ta cagnotte a doublé depuis le dernier relais. Tu mets la moitié du gain de côté.',
        goal: 'Tu as de quoi finir ton objectif : retire ce qu\'il manque.',
      }[a.reason];
      body = `<div class="now-title">${a.lastWon ? `Palier ${a.lastWon.step} gagné ✓ · ` : ''}Relais</div>
        <p class="small">${why}</p>
        <div class="now-steps">
          <div><span class="lbl">Tu as</span><b>${money(a.available, b)}</b></div>
          <div class="arrow">→</div>
          <div><span class="lbl">Retire</span><b class="pos">${money(a.withdraw, b)}</b></div>
          <div class="arrow">→</div>
          <div><span class="lbl">Palier ${a.step} : rejoue</span><b>${money(a.stake, b)}</b></div>
        </div>`;
      body += '<p class="small muted">À faire toi-même chez ton bookmaker, puis confirme ici.</p>';
      btn = `<button class="btn small primary" data-act="plan-withdraw" data-id="${b.id}" data-amount="${a.withdraw}">J'ai retiré ${money(a.withdraw, b)}</button>`;
      break;
    }
    case 'ready': {
      const n = a.nextRelayAt && a.stake > 0 && odds > 1 ? Math.max(1, Math.ceil(Math.log(a.nextRelayAt / a.stake) / Math.log(odds) - 1e-9)) : 0;
      body = `<div class="now-title">Palier ${a.step} : rejoue ${money(a.stake, b)}</div>
        ${a.nextRelayAt ? `<div class="small">Pas de retrait pour l'instant. Prochain relais quand ta cagnotte atteint <b>${money(a.nextRelayAt, b)}</b>${n ? ` (environ ${n} palier${n > 1 ? 's' : ''} gagné${n > 1 ? 's' : ''} à cote ${String(odds).replace('.', ',')})` : ''}.</div>` : ''}
        <div class="small muted">Joue seulement si un pari te convient. Une journée sans pari est normale.</div>`;
      btn = `<a class="btn small" href="#/scan?b=${b.id}">Scanner le ticket</a>`;
      break;
    }
    case 'free':
      body = `<div class="now-title">Palier ${a.step} · cagnotte ${money(a.available, b)}</div>
        <div class="small muted">Mode Manuel : tu décides de ta mise et du moment où tu retires.</div>`;
      btn = `<a class="btn small" href="#/scan?b=${b.id}">Scanner le ticket</a><button class="btn small" data-act="withdraw" data-id="${b.id}">Retirer</button>`;
      break;
    case 'lost':
      body = `<div class="now-title">Montante terminée</div><div class="small">Le dernier palier a été perdu. Ce que tu as retiré reste sécurisé (${money(st.secured, b)}). Tu peux faire une pause ou relancer une montante avec un dépôt.</div>`;
      btn = `<button class="btn small" data-act="deposit" data-id="${b.id}">Relancer avec un dépôt</button>`;
      break;
    default: break;
  }
  let goalLine = '';
  if (st.goal) {
    const proj = projectToGoal(b, S.transactions, S.tickets);
    let txt = '';
    if (st.progress >= 1) txt = '<p class="small pos">Objectif atteint 🎉</p>';
    else if (b.mode === 'semi') txt = '<p class="small muted">En mode Manuel, c\'est toi qui décides quand sécuriser.</p>';
    else if (proj.reachable) {
      txt = `<p class="small">Encore <b>${proj.paliers} paliers</b> gagnés d'affilée à cote ${String(proj.odds).replace('.', ',')} pour l'atteindre.</p>
        <p class="small muted">Chances de tout gagner d'affilée : ${pct(proj.probability)} au mieux. Un seul palier perdu arrête la montante : c'est pour ça que Piton sécurise à chaque relais.</p>`;
    } else if (proj.reason !== 'lost') txt = '<p class="small muted">Objectif trop loin pour être estimé (plus de 80 paliers).</p>';
    goalLine = `<div class="goal-line">
      <div class="row between small"><span>Objectif ${money(st.goal, b)}</span><span><b>${money(st.progressValue, b)}</b> sécurisé</span></div>${progressBar(st.progress)}${txt}</div>`;
  }
  return `<section class="card now"><div class="lbl">Où j'en suis · ${esc(modeName(b))}${b.mode === 'full' ? ' · Piton calcule, c\'est toi qui joues et retires' : ''}</div>
    ${body}${btn ? `<div class="row gap mt">${btn}</div>` : ''}${goalLine}</section>`;
}

/** Tableau de bord détaillé : uniquement l'argent de cette montante. */
function dashboard(b) {
  const d = dashboardStats(b, S.transactions, S.tickets);
  const a = nextAction(b, S.transactions, S.tickets);
  const proj = projectToGoal(b, S.transactions, S.tickets);
  const cell = (label, value, cls = '') => `<div><span class="lbl">${label}</span><b class="${cls}">${value}</b></div>`;
  const stLabel = { won: '✓', lost: '✗', void: '↺', cashout: '€' };
  const past = d.history.slice(-8).map((r) => `<tr class="r-${r.status}"><td>${r.palier}</td><td>${money(r.stake, b)}</td><td>${r.odds || '—'}</td><td>${stLabel[r.status] || ''} ${money(r.ret, b)}</td><td class="pos">${r.withdrawn ? money(r.withdrawn, b) : '—'}</td></tr>`).join('');
  const future = proj.rows.slice(0, 5).map((r) => `<tr class="r-plan${r.relay ? ' relay' : ''}"><td>${r.palier}</td><td>${money(r.stake, b)}</td><td>${r.odds}</td><td>${money(r.ret, b)}</td><td>${r.relay ? money(r.withdraw, b) : '—'}</td></tr>`).join('');
  return `<h3>Tableau de bord</h3>
    <section class="card dash">
      <div class="dash-title">Ma montante</div>
      <div class="grid3">
        ${cell('Palier actuel', d.step)}
        ${cell('Plus haut palier gagné', d.bestPalier || '—')}
        ${cell('Paris joués', d.bets)}
        ${cell('Gagnés', d.won, 'pos')}
        ${cell('Perdus', d.lost, d.lost ? 'neg' : '')}
        ${cell('En cours', d.open + d.review)}
        ${cell('Réussite', d.winRate === null ? '—' : `${Math.round(d.winRate * 100)} %`)}
        ${cell('Cote moyenne', d.avgOdds ? String(d.avgOdds).replace('.', ',') : '—')}
        ${cell('Montantes lancées', d.runs)}
      </div>
      <div class="dash-title">Argent</div>
      <div class="grid2">
        ${cell('Sorti de ma poche', money(d.netInvested, b))}
        ${cell('Sécurisé (retiré)', money(d.secured, b), 'pos')}
        ${cell('Total misé', money(d.totalStaked, b))}
        ${cell('Total gagné (retours)', money(d.totalReturned, b))}
        ${cell('En cours (engagé)', money(d.exposed, b))}
        ${cell('Disponible à jouer', money(d.available, b))}
      </div>
      <div class="net ${d.netProfit >= 0 ? 'pos' : 'neg'}"><span>Bilan réel</span><b>${d.netProfit >= 0 ? '+' : ''}${money(d.netProfit, b)}</b></div>
      <p class="small muted">Bilan réel = disponible + engagé + sécurisé − sorti de ta poche. Les retours potentiels ne sont jamais comptés.</p>
    </section>
    ${past || future ? `<h3>Paliers</h3><div class="card table-wrap"><table class="paliers">
      <thead><tr><th>Palier</th><th>Mise</th><th>Cote</th><th>Retour</th><th>Retiré</th></tr></thead>
      <tbody>${past}${future ? `<tr class="sep"><td colspan="5">Prévu si tout est gagné (cote ${String(proj.odds).replace('.', ',')})</td></tr>${future}` : ''}</tbody></table></div>` : ''}`;
}

function progressBar(p) {
  return `<div class="bar"><div style="width:${Math.round(p * 100)}%"></div></div>`;
}

function ticketTitle(t) {
  const sels = t.selections || [];
  if (!sels.length) return t.bookmaker ? `Ticket ${t.bookmaker}` : 'Ticket';
  if (sels.length === 1) return sels[0].event || 'Ticket';
  return `Combiné · ${sels.length} sélections`;
}

function ticketRow(t) {
  const b = bk(t.bankrollId);
  return `<a class="item" href="#/t/${t.id}">
    <div class="grow"><div class="item-title">${esc(ticketTitle(t))}</div>
    <div class="muted small">${esc(b ? b.name : 'Hors montante')} · ${esc(t.bookmaker || '—')} · ${isSettled(t.status) && t.settledAt ? `réglé ${fmtDate(t.settledAt)}` : fmtDate(t.eventDate || t.createdAt)}</div>
    ${liveBadge(t)}</div>
    <div class="right"><div>${money(t.stake, b)} <span class="muted small">@ ${totalOdds(t) || '—'}</span></div>${statusChip(t.status)}</div></a>`;
}

function alertsFor() {
  const out = [];
  const now = Date.now();
  for (const t of S.tickets) {
    if (t.status === TICKET_STATUS.REVIEW) out.push({ level: 'blue', html: `<a href="#/t/${t.id}">Résultat à vérifier — ${esc(ticketTitle(t))}</a>` });
    else if (t.status === TICKET_STATUS.PENDING && t.eventDate && !liveScores.get(t.id)?.results.some((x) => x.game)) {
      const ev = new Date(t.eventDate).getTime();
      if (ev && now - ev > 3 * 3600e3) out.push({ level: 'blue', html: `<a href="#/t/${t.id}">Événement probablement terminé — indique le résultat affiché par ${esc(t.bookmaker || 'le bookmaker')} : ${esc(ticketTitle(t))}</a>` });
    }
  }
  for (const t of S.tickets) {
    const p = liveScores.get(t.id)?.proposal;
    if (p?.status && t.status === TICKET_STATUS.PENDING) out.push({ level: p.status === 'won' ? 'green' : 'blue', html: `<a href="#/t/${t.id}">Résultat trouvé — ${esc(ticketTitle(t))} : ${OUT_LABEL[p.status]} ? Touche pour confirmer</a>` });
  }
  for (const b of activeBankrolls()) {
    const a = nextAction(b, S.transactions, S.tickets);
    if (a.kind === 'withdraw') out.push({ level: 'green', html: `<a href="#/b/${b.id}">${esc(b.name)} — relais : retire ${money(a.withdraw, b)} avant le palier ${a.step}</a>` });
    if (b.dueDate && new Date(b.dueDate) < new Date() ) out.push({ level: 'muted', html: `${esc(b.name)} — échéance dépassée (${fmtDate(b.dueDate)}).` });
  }
  return out;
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
    if (linked) await persist();
    // On ne redessine pas sous les doigts de l'utilisateur (formulaire ou feuille ouverte).
    if (!draft && $('#sheet').hidden) render();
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
  const r = L.results.find((x) => x.game);
  if (!r) return '';
  if (L.proposal.status) return `<div class="small pos">Résultat trouvé : ${OUT_LABEL[L.proposal.status]} ?</div>`;
  if (r.game.state === 'in') return `<div class="small live">● ${scoreText(r)} · ${esc(r.game.detail)}</div>`;
  return '';
}
/** Section « Score » de la page d'un ticket. */
function scoreSection(t) {
  if (!scoreVisible(t)) return '';
  const L = liveScores.get(t.id);
  if (!L) return `<h3>Score</h3><p class="small muted">Recherche du match…</p>`;
  const rows = L.results.map((x, i) => `<div class="item"><div class="grow"><div>${x.game ? scoreText(x) : esc(x.sel.event || '—')}</div>
      <div class="small muted">${x.game ? `${stateText(x.game)} · ${esc(x.game.leagueName || '')}` : esc(x.why || '')}${x.game && x.game.completed ? ` · ta sélection : <b>${x.outcome ? OUT_LABEL[x.outcome] : `à vérifier (${esc(x.why || '')})`}</b>` : ''}</div></div>
      ${x.game ? `<button class="btn small ghost" data-act="score-reject" data-id="${t.id}" data-i="${i}" title="Ce n'est pas le bon match">✕</button>` : (x.sel.espnReject || []).length ? `<button class="btn small ghost" data-act="score-unreject" data-id="${t.id}" data-i="${i}">Remettre</button>` : ''}</div>`).join('');
  const p = L.proposal;
  const box = p.status ? `<section class="card proposal">
      <div><b>Résultat trouvé : ${OUT_LABEL[p.status]}</b>${p.why ? `<div class="small muted">${esc(p.why)}</div>` : ''}</div>
      <p class="small muted">Vérifie que c'est bien ce qu'affiche ${esc(t.bookmaker || 'ton bookmaker')}, puis confirme. Rien n'est enregistré sans toi.</p>
      <button class="btn primary" data-act="settle" data-id="${t.id}" data-s="${p.status}">Confirmer : ${OUT_LABEL[p.status]}</button></section>` : '';
  return `<h3>Score <button class="btn small ghost" data-act="score-refresh" data-id="${t.id}">Actualiser</button></h3>${box}<div class="list">${rows}</div>
    <p class="small muted">Scores : ESPN (source publique non officielle). Si un match n'est pas le bon, touche ✕.</p>`;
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
    <p class="small muted">Sert aux notifications et à la sauvegarde en ligne.</p>
    <label class="small">Adresse du serveur<input data-input="push-server" value="${esc(pushServer())}" placeholder="https://piton-notifs.….workers.dev"></label></section>`;

// ---------------- Écrans ----------------
const views = {};

/** Une ligne « prochaine étape » pour les cartes de l'accueil. */
function nextLine(b) {
  const a = nextAction(b, S.transactions, S.tickets);
  const txt = {
    open: () => `Palier ${a.step} en cours : ${money(a.stake, b)} joués`,
    withdraw: () => `Relais : retire <b class="pos">${money(a.withdraw, b)}</b> → palier ${a.step} : rejoue ${money(a.stake, b)}`,
    ready: () => `Palier ${a.step} : rejoue ${money(a.stake, b)}${a.nextRelayAt ? ` · relais à ${money(a.nextRelayAt, b)}` : ''}`,
    free: () => `Palier ${a.step} · cagnotte ${money(a.available, b)}`,
    lost: () => 'Montante terminée',
  }[a.kind]();
  return `<div class="next-line">${txt}</div>`;
}

views.home = () => {
  const act = activeBankrolls();
  let secured = 0; let exposed = 0;
  const cards = act.map((b) => {
    const st = computeBankroll(b, S.transactions, S.tickets);
    secured += st.secured; exposed += st.exposed;
    return `<a class="card bcard" href="#/b/${b.id}">
      <div class="row between"><strong>${esc(b.name)}</strong>${modeChip(b)}</div>
      ${nextLine(b)}
      <div class="kpis">
        <div><span class="lbl">Disponible</span><b>${money(st.available, b)}</b></div>
        <div><span class="lbl">Engagé</span><b>${money(st.exposed, b)}</b></div>
        <div><span class="lbl">Sécurisé</span><b class="pos">${money(st.secured, b)}</b></div>
      </div>
      ${st.goal ? `<div class="row between small muted"><span>Palier ${st.step}</span><span>${money(st.progressValue, b)} / ${money(st.goal, b)}</span></div>${progressBar(st.progress)}` : `<div class="small muted">Palier ${st.step}</div>`}
    </a>`;
  }).join('');
  const open = S.tickets.filter((t) => !isSettled(t.status)).sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
  const alerts = alertsFor();
  return `
    <header class="top"><h1 class="brand"><img src="icons/logo-mark-128.png?v=4" alt="" width="40" height="40"><img class="wordmark" src="icons/wordmark.png?v=1" alt="Piton" width="102" height="26"></h1><a class="icon-btn push" href="#/settings" aria-label="Réglages">⚙︎</a></header>
    ${S.bankrolls.length ? `<section class="hero card">
      <div><span class="lbl">Gains sécurisés (retirés)</span><div class="big pos">${fmtMoney(secured, S.settings.currency)}</div></div>
      <div class="right"><span class="lbl">Engagé</span><div>${fmtMoney(exposed, S.settings.currency)}</div></div>
    </section>${listBookmakers(S).length ? `<a class="card row between bm-link" href="#/books"><span>Chez tes bookmakers</span><b>${fmtMoney(allAccounts(S).total.balance, S.settings.currency)} ›</b></a>` : ''}<p class="small muted">Seuls les paris rattachés à une montante sont comptés ici. Tes autres paris restent à part (« Hors montante »).</p>` : `<section class="card empty">
      <h2>Bienvenue</h2><p>Crée ta première bankroll pour commencer le suivi.</p>
      <button class="btn primary" data-act="new-bankroll">Créer une bankroll</button>
      <button class="btn ghost" data-act="backup-restore">J'ai un code de récupération</button></section>`}
    ${alerts.length ? `<h3>Alertes</h3><div class="list">${alerts.map((a) => `<div class="alert a-${a.level}">${a.html}</div>`).join('')}</div>` : ''}
    ${act.length ? `<h3>Bankrolls actives</h3>${cards}` : ''}
    ${open.length ? `<h3>Tickets en cours</h3><div class="list">${open.map(ticketRow).join('')}</div>` : ''}
  `;
};

views.bankrolls = () => {
  const groups = ['active', 'paused', 'done', 'archived'];
  const label = { active: 'Actives', paused: 'En pause', done: 'Terminées', archived: 'Archivées' };
  return `<header class="top"><h1>Bankrolls</h1><button class="btn small primary push" data-act="new-bankroll">＋ Nouvelle</button></header>${bmTabs()}
    ${groups.map((g) => {
      const list = S.bankrolls.filter((b) => b.status === g);
      if (!list.length) return '';
      return `<h3>${label[g]}</h3><div class="list">${list.map((b) => {
        const st = computeBankroll(b, S.transactions, S.tickets);
        return `<a class="item" href="#/b/${b.id}"><div class="grow"><div class="item-title">${esc(b.name)}</div>
          <div class="muted small">${modeName(b)} · objectif ${money(b.goal, b)}</div>
          ${st.goal ? progressBar(st.progress) : ''}</div>
          <div class="right"><div>${money(st.bookmakerBalance, b)}</div><div class="small pos">${money(st.secured, b)} sécurisé</div></div></a>`;
      }).join('')}</div>`;
    }).join('') || '<p class="muted">Aucune bankroll pour l\'instant.</p>'}`;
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
  return `<div class="card"><div class="row between small"><span><i class="dot d1"></i>Solde bookmaker</span><span><i class="dot d2"></i>Sécurisé</span></div>
    <svg viewBox="0 0 ${W} ${H}" class="chart" preserveAspectRatio="none">
      <path d="${line('value')}" class="l1"/><path d="${line('secured')}" class="l2"/></svg>
    <div class="row between small muted"><span>${fmtDate(txs[0].date)}</span><span>max ${money(max, b)}</span></div></div>`;
}

views.bankroll = (id) => {
  const b = bk(id);
  if (!b) return '<p>Bankroll introuvable.</p>';
  const st = computeBankroll(b, S.transactions, S.tickets);
  const tickets = S.tickets.filter((t) => t.bankrollId === id).sort((a, c) => (c.createdAt || '').localeCompare(a.createdAt || ''));
  const sug = withdrawalSuggestion(b, st);
  const txs = S.transactions.filter((t) => t.bankrollId === id).sort((a, c) => c.date.localeCompare(a.date));
  const txLabel = { deposit: 'Dépôt', stake: 'Mise engagée', settlement: 'Règlement', withdrawal: 'Retrait', transfer_in: 'Transfert reçu', transfer_out: 'Transfert envoyé', correction: 'Correction' };
  const sign = (t) => ([TX.STAKE, TX.WITHDRAWAL, TX.TRANSFER_OUT].includes(t.type) ? -t.amount : t.amount);
  return `<header class="top"><a class="icon-btn" href="#/bankrolls">‹</a><h1 class="grow">${esc(b.name)}</h1><button class="icon-btn" data-act="edit-bankroll" data-id="${id}" aria-label="Modifier">✎</button></header>
    <div class="row gap wrap">${modeChip(b)}<span class="chip">${esc({ active: 'Active', paused: 'En pause', done: 'Terminée', archived: 'Archivée' }[b.status])}</span><span class="chip">Palier ${st.step}</span>${(b.bookmakers || []).map((x) => `<span class="chip">${esc(x)}</span>`).join('')}</div>
    ${nowCard(b)}
    ${dashboard(b)}
    <div class="actions">
      <a class="btn primary" href="#/scan?b=${id}">Scanner un ticket</a>
      <button class="btn" data-act="withdraw" data-id="${id}">Retrait</button>
      <button class="btn" data-act="deposit" data-id="${id}">Dépôt</button>
      <button class="btn" data-act="transfer" data-id="${id}">Transfert</button>
      <button class="btn" data-act="simulate" data-id="${id}">Simuler une mise</button>
      <button class="btn" data-act="correction" data-id="${id}">Correction</button>
    </div>
    ${chartSVG(b)}
    <h3>Tickets</h3><div class="list">${tickets.map(ticketRow).join('') || '<p class="muted">Aucun ticket.</p>'}</div>
    <h3>Journal des transactions</h3><div class="list">${txs.map((t) => `<div class="item small"><div class="grow">${esc(txLabel[t.type])}${t.reversal ? ' (annulation)' : ''}${t.note ? ` — <span class="muted">${esc(t.note)}</span>` : ''}<div class="muted">${fmtDateTime(t.date)}</div></div><div class="${sign(t) >= 0 ? 'pos' : 'neg'}">${sign(t) >= 0 ? '+' : ''}${money(sign(t), b)}</div></div>`).join('') || '<p class="muted">Vide.</p>'}</div>`;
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
    ${params.get('b') ? `<p class="small muted">Bankroll présélectionnée : ${esc(bk(params.get('b'))?.name || '')}</p>` : ''}`;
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
      <label>Bankroll
        <select name="bankrollId" required>
          ${act.length > 1 && !d.bankrollId ? '<option value="" selected disabled>— Choisir une bankroll —</option>' : ''}
          ${act.map((b) => `<option value="${b.id}" ${d.bankrollId === b.id || (act.length === 1 && !d.bankrollId) ? 'selected' : ''}>${esc(b.name)} (${money(computeBankroll(b, S.transactions, S.tickets).available, b)} dispo)</option>`).join('')}
          <option value="none" ${d.bankrollId === 'none' ? 'selected' : ''}>Sans montante — garder dans l'historique</option>
        </select></label>
      <div class="grid2">
        <label class="${fieldCls(c, 'bookmaker')}">Bookmaker<input name="bookmaker" value="${esc(d.bookmaker)}" list="bk-list"></label>
        <label class="${fieldCls(c, 'sport')}">Sport<input name="sport" value="${esc(d.sport)}"></label>
        <label class="${fieldCls(c, 'stake')}">Mise<input name="stake" inputmode="decimal" value="${d.stake || ''}" required></label>
        <label class="${fieldCls(c, 'totalOdds')}">Cote totale<input name="totalOdds" inputmode="decimal" value="${d.totalOdds || ''}"></label>
        <label class="${fieldCls(c, 'potentialReturn')}">Retour potentiel<input name="potentialReturn" inputmode="decimal" value="${d.potentialReturn || ''}"></label>
        <label class="${fieldCls(c, 'ref')}">Référence<input name="ref" value="${esc(d.ref)}"></label>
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
  if (!b) { box.innerHTML = '<span class="muted small">Choisis une bankroll pour voir l\'analyse d\'exposition.</span>'; return; }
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
  if (!v.bankrollId) { toast('Choisis une bankroll (ou « Sans montante »).'); return; }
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
      toast('Pour changer de bankroll, supprime puis réimporte le ticket.'); return;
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

  if (b && b.mode === 'semi') {
    const st = computeBankroll(b, S.transactions, S.tickets);
    const ok = await confirmSheet({
      title: 'Valider la mise',
      body: `<p>${esc(b.name)} : mise de <b>${money(ticket.stake, b)}</b>.</p><p>Disponible : ${money(st.available, b)} → <b>${money(st.available - ticket.stake, b)}</b><br>Engagé : ${money(st.exposed, b)} → ${money(st.exposed + ticket.stake, b)}</p>`,
      ok: 'Valider',
    });
    if (!ok) return;
  }

  S.tickets.push(ticket);
  const txs = b ? [makeTx(b.id, TX.STAKE, ticket.stake, { ticketId: ticket.id })] : [];
  await commit(txs, 'ticket_ajouté', { ticketId: ticket.id, bankrollId: ticket.bankrollId, summary: `${ticketTitle(ticket)} — mise ${ticket.stake}, cote ${ticket.totalOdds}` });
  toast(b ? `Ticket enregistré dans ${b.name}.` : 'Ticket gardé dans l\'historique (sans montante).');
  setTimeout(() => refreshScores({ force: true }), 800);
  draft = null;
  if (scanQueue.length) { render(); nextInQueue(); } else location.hash = `#/t/${ticket.id}`;
}

views.ticket = (id) => {
  const t = tk(id);
  if (!t) return '<p>Ticket introuvable.</p>';
  const b = bk(t.bankrollId);
  const logs = S.audit.filter((a) => a.ticketId === id).reverse();
  const st = b ? computeBankroll(b, S.transactions, S.tickets) : null;
  const sig = b && !isSettled(t.status) ? riskSignal(b, { ...st, available: st.available + t.stake, exposed: st.exposed - t.stake }, t.stake, { dataComplete: totalOdds(t) > 1 }) : null;
  return `<header class="top"><a class="icon-btn" href="javascript:history.back()">‹</a><h1 class="grow">${esc(ticketTitle(t))}</h1><button class="icon-btn" data-act="edit-ticket" data-id="${id}" aria-label="Modifier">✎</button></header>
    <div class="row gap wrap">${statusChip(t.status)}<span class="chip">${esc(b ? b.name : 'Hors montante')}</span>${t.bookmaker ? `<span class="chip">${esc(t.bookmaker)}</span>` : ''}${t.sport ? `<span class="chip">${esc(t.sport)}</span>` : ''}${sig ? signalChip(sig) : ''}</div>
    <section class="card grid2">
      <div><span class="lbl">Mise</span><b>${money(t.stake, b)}</b></div>
      <div><span class="lbl">Cote totale</span><b>${totalOdds(t) || '—'}</b></div>
      <div><span class="lbl">Retour potentiel</span><b>${money(potentialReturn(t), b)}</b></div>
      <div><span class="lbl">${isSettled(t.status) ? 'Retour réel' : 'Événement'}</span><b>${isSettled(t.status) ? money(t.settledReturn, b) : esc(fmtDateTime(t.eventDate) || '—')}</b></div>
      ${t.ref ? `<div><span class="lbl">Référence</span>${esc(t.ref)}</div>` : ''}
      ${t.competition ? `<div><span class="lbl">Compétition</span>${esc(t.competition)}</div>` : ''}
    </section>
    ${(t.selections || []).length ? `<h3>Sélections</h3><div class="list">${t.selections.map((s) => `<div class="item"><div class="grow"><div class="item-title">${esc(s.event || '—')}</div><div class="muted small">${esc([s.market, s.pick].filter(Boolean).join(' · '))}</div></div><div>${s.odds || ''}</div></div>`).join('')}</div>` : ''}
    ${scoreSection(t)}
    <h3>Résultat</h3>
    <p class="small muted">Indique le statut affiché par ${esc(t.bookmaker || 'le bookmaker')}. Si tu n'es pas sûr, choisis « À vérifier » : rien ne sera compté.</p>
    <div class="settle">
      <button class="btn ${t.status === 'won' ? 'on' : ''}" data-act="settle" data-id="${id}" data-s="won">Gagné</button>
      <button class="btn ${t.status === 'lost' ? 'on' : ''}" data-act="settle" data-id="${id}" data-s="lost">Perdu</button>
      <button class="btn ${t.status === 'void' ? 'on' : ''}" data-act="settle" data-id="${id}" data-s="void">Remboursé</button>
      <button class="btn ${t.status === 'cashout' ? 'on' : ''}" data-act="settle" data-id="${id}" data-s="cashout">Cash-out</button>
      <button class="btn ${t.status === 'review' ? 'on' : ''}" data-act="settle" data-id="${id}" data-s="review">À vérifier</button>
      <button class="btn ${t.status === 'pending' ? 'on' : ''}" data-act="settle" data-id="${id}" data-s="pending">En cours</button>
    </div>
    ${t.imageId ? `<h3>Capture d'origine</h3><div class="shot"><img data-img="${t.imageId}" alt="Capture"></div>` : ''}
    <h3>Historique</h3><div class="list">${logs.map((l) => `<div class="item small"><div class="grow">${esc(l.action.replace(/_/g, ' '))}${l.summary ? ` — ${esc(l.summary)}` : ''}</div><div class="muted">${fmtDateTime(l.date)}</div></div>`).join('')}</div>
    <button class="btn danger ghost mt" data-act="delete-ticket" data-id="${id}">Supprimer ce ticket</button>`;
};

let histFilter = { b: '', bm: '', sport: '', status: '', period: '', dateOn: 'settled', from: '', to: '', tab: 'tickets' };
const pctTxt = (r) => (r == null ? '—' : `${r >= 0 ? '+' : ''}${(r * 100).toFixed(1).replace('.', ',')} %`);
const signed = (n) => `<span class="${n > 0 ? 'pos' : n < 0 ? 'neg' : ''}">${n > 0 ? '+' : ''}${fmtMoney(n, S.settings.currency)}</span>`;
const monthName = (k) => { const [y, m] = k.split('-'); return new Date(Number(y), Number(m) - 1, 1).toLocaleDateString('fr-FR', { month: 'long', year: 'numeric' }); };

function histFilters(f) {
  const opts = (arr, sel) => arr.map(([v, l]) => `<option value="${esc(v)}" ${sel === v ? 'selected' : ''}>${esc(l)}</option>`).join('');
  const bms = [...new Set(S.tickets.map((t) => t.bookmaker).filter(Boolean))];
  const sports = [...new Set(S.tickets.map((t) => t.sport).filter(Boolean))];
  return `<form id="hist-form" class="filters">
      <select name="b"><option value="">Tous mes paris</option>${opts([['montantes', 'Toutes les montantes'], ...S.bankrolls.map((b) => [b.id, b.name]), ['none', 'Hors montante']], f.b)}</select>
      <select name="period">${opts([['', 'Depuis le début'], ['7', '7 derniers jours'], ['30', '30 derniers jours'], ['month', 'Ce mois-ci'], ['year', 'Cette année'], ['custom', 'Dates précises…']], f.period)}</select>
      <select name="bm"><option value="">Tous bookmakers</option>${opts(bms.map((x) => [x, x]), f.bm)}</select>
      <select name="sport"><option value="">Tous sports</option>${opts(sports.map((x) => [x, x]), f.sport)}</select>
      ${f.tab === 'tickets' ? `<select name="status"><option value="">Tous statuts</option>${opts(Object.entries(STATUS_LABEL), f.status)}</select>` : ''}
      ${f.period ? `<select name="dateOn">${opts([['settled', 'Date de règlement'], ['placed', 'Date du pari']], f.dateOn)}</select>` : ''}
      ${f.period === 'custom' ? `<input type="date" name="from" value="${f.from}" aria-label="Du"><input type="date" name="to" value="${f.to}" aria-label="Au">` : ''}
    </form>`;
}

function profitChart(points) {
  if (points.length < 3) return '';
  const W = 320; const H = 130; const pad = 8;
  const vals = points.map((p) => p.value); const max = Math.max(0, ...vals); const min = Math.min(0, ...vals); const span = max - min || 1;
  const x = (i) => pad + (i * (W - 2 * pad)) / (points.length - 1);
  const y = (v) => H - pad - ((v - min) / span) * (H - 2 * pad);
  const d = points.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p.value).toFixed(1)}`).join(' ');
  const last = vals[vals.length - 1];
  return `<svg viewBox="0 0 ${W} ${H}" class="chart tall" preserveAspectRatio="none">
      <line x1="0" x2="${W}" y1="${y(0).toFixed(1)}" y2="${y(0).toFixed(1)}" class="zero"/>
      <path d="${d}" class="${last >= 0 ? 'l2' : 'l3'}"/></svg>
    <div class="row between small muted"><span>${fmtDate(points[1].date)}</span><span>max ${fmtMoney(max, S.settings.currency)} · min ${fmtMoney(min, S.settings.currency)}</span></div>`;
}

function groupTable(title, rows, label = (k) => k) {
  if (!rows.length) return '';
  return `<section class="card"><div class="dash-title">${title}</div><table class="paliers stats">
    <thead><tr><th></th><th>Paris</th><th>Misé</th><th>Bénéfice</th><th>ROI</th><th>Réussite</th></tr></thead><tbody>
    ${rows.map((g) => `<tr><td class="k">${esc(label(g.key))}</td><td>${g.count}</td><td>${fmtMoney(g.staked, S.settings.currency)}</td><td>${signed(g.profit)}</td><td>${pctTxt(g.roi)}</td><td>${g.winRate == null ? '—' : `${Math.round(g.winRate * 100)} %`}</td></tr>`).join('')}
    </tbody></table></section>`;
}

function statsView(list) {
  const s = computeStats(list);
  if (!s.count) return `<p class="muted">Aucun pari réglé avec ces filtres.${s.pending ? ` (${s.pending} en cours ou à vérifier, pas encore comptés.)` : ''}</p>`;
  const st = s.streaks; const dd = s.curve.maxDrawdown;
  const cur = st.current ? `${st.current.n} ${st.current.type === 'W' ? 'gagné' : 'perdu'}${st.current.n > 1 ? 's' : ''} d'affilée` : '—';
  return `<section class="card dash">
      <div class="dash-title">Bilan</div>
      <div class="grid3">
        <div><span class="lbl">Bénéfice net</span><b>${signed(s.profit)}</b></div>
        <div><span class="lbl">ROI</span><b class="${s.roi >= 0 ? 'pos' : 'neg'}">${pctTxt(s.roi)}</b></div>
        <div><span class="lbl">Réussite</span><b>${s.winRate == null ? '—' : `${Math.round(s.winRate * 100)} %`}</b></div>
        <div><span class="lbl">Paris réglés</span><b>${s.count}</b></div>
        <div><span class="lbl">Total misé</span><b>${fmtMoney(s.staked, S.settings.currency)}</b></div>
        <div><span class="lbl">Cote moyenne</span><b>${s.avgOdds ? String(s.avgOdds).replace('.', ',') : '—'}</b></div>
      </div>
      <p class="small muted">${s.wins} gagnés · ${s.losses} perdus${s.voids ? ` · ${s.voids} remboursés` : ''}${s.pending ? ` · ${s.pending} en cours (pas comptés)` : ''}. ROI = bénéfice ÷ total misé.</p>
      <div class="dash-title">Séries</div>
      <div class="grid3">
        <div><span class="lbl">Meilleure série</span><b class="pos">${st.longestWin} gagné${st.longestWin > 1 ? 's' : ''}</b></div>
        <div><span class="lbl">Pire série</span><b class="neg">${st.longestLoss} perdu${st.longestLoss > 1 ? 's' : ''}</b></div>
        <div><span class="lbl">En ce moment</span><b>${cur}</b></div>
      </div>
      <div class="dash-title">Plus forte baisse (drawdown)</div>
      <p><b class="neg">${dd.amount ? `−${fmtMoney(dd.amount, S.settings.currency)}` : 'Aucune'}</b>${dd.amount ? ` <span class="small muted">${fmtDate(dd.from) === fmtDate(dd.to) ? `le ${fmtDate(dd.to)}` : `du ${fmtDate(dd.from)} au ${fmtDate(dd.to)}`}</span>` : ''}</p>
      <p class="small muted">C'est ce que ton bénéfice a perdu au pire moment, depuis son plus haut. Ça montre le creux qu'il faut pouvoir encaisser.</p>
    </section>
    <section class="card"><div class="dash-title">Bénéfice cumulé</div>${profitChart(s.curve.points)}</section>
    ${groupTable('Par mois', s.byMonth, monthName)}
    ${groupTable('Par bookmaker', s.byBookmaker)}
    ${groupTable('Par sport', s.bySport)}
    ${groupTable('Simple ou combiné', s.byType)}
    ${groupTable('Par tranche de cote', s.byOdds)}
    ${s.best || s.worst ? `<section class="card"><div class="dash-title">Extrêmes</div><div class="list">
      ${s.best ? `<a class="item" href="#/t/${s.best.t.id}"><div class="grow small">Plus gros gain<div class="item-title">${esc(ticketTitle(s.best.t))}</div></div><div>${signed(s.best.p)}</div></a>` : ''}
      ${s.worst ? `<a class="item" href="#/t/${s.worst.t.id}"><div class="grow small">Plus grosse perte<div class="item-title">${esc(ticketTitle(s.worst.t))}</div></div><div>${signed(s.worst.p)}</div></a>` : ''}
    </div></section>` : ''}
    <p class="small muted">Ces chiffres décrivent le passé : ils ne prédisent pas les prochains résultats.</p>`;
}

views.history = () => {
  const f = histFilter;
  const tabs = `<div class="tabs"><button class="${f.tab === 'tickets' ? 'on' : ''}" data-act="hist-tab" data-tab="tickets">Tickets</button><button class="${f.tab === 'stats' ? 'on' : ''}" data-act="hist-tab" data-tab="stats">Stats</button><button class="${f.tab === 'audit' ? 'on' : ''}" data-act="hist-tab" data-tab="audit">Journal</button></div>`;
  if (f.tab === 'audit') {
    return `<header class="top"><h1>Historique</h1></header>${tabs}<div class="list">${S.audit.slice().reverse().map((l) => `<div class="item small"><div class="grow">${esc(l.action.replace(/_/g, ' '))}${l.summary ? ` — ${esc(l.summary)}` : ''}${l.bankrollId ? ` <span class="muted">(${esc(bk(l.bankrollId)?.name || '')})</span>` : ''}</div><div class="muted">${fmtDateTime(l.date)}</div></div>`).join('') || '<p class="muted">Vide.</p>'}</div>`;
  }
  const list = filterTickets(S.tickets, f);
  if (f.tab === 'stats') return `<header class="top"><h1>Statistiques</h1></header>${tabs}${histFilters(f)}${statsView(filterTickets(S.tickets, { ...f, status: '' }))}`;
  const key = (t) => (f.dateOn === 'placed' ? t.createdAt : settledDate(t) || t.createdAt) || '';
  list.sort((a, b) => key(b).localeCompare(key(a)));
  const s = summary(list);
  return `<header class="top"><h1>Historique</h1><button class="btn small push" data-act="export-csv-list">Exporter en CSV</button></header>${tabs}${histFilters(f)}
    <div class="card grid3 small"><div><span class="lbl">Tickets</span>${list.length}</div><div><span class="lbl">Misé (réglés)</span>${fmtMoney(s.staked, S.settings.currency)}</div><div><span class="lbl">Bénéfice</span>${signed(s.profit)}</div></div>
    <div class="list">${list.map(ticketRow).join('') || '<p class="muted">Aucun ticket.</p>'}</div>`;
};

views.settings = () => `<header class="top"><a class="icon-btn" href="#/">‹</a><h1>Réglages</h1></header>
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
  <p class="small muted center">Piton v1.3 · usage personnel</p>`;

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
const bmTabs = () => `<div class="tabs"><a class="${location.hash.startsWith('#/books') ? '' : 'on'}" href="#/bankrolls">Montantes</a><a class="${location.hash.startsWith('#/books') ? 'on' : ''}" href="#/books">Bookmakers</a></div>`;

views.books = (key) => {
  const { list, total } = allAccounts(S);
  const head = `<header class="top"><h1>Bookmakers</h1><button class="btn small primary push" data-act="bm-add">＋ Ajouter</button></header>${bmTabs()}`;
  if (!list.length) {
    return `${head}<section class="card empty"><p>Ajoute les bookmakers où tu joues (Winamax, Betclic…). Chacun aura son onglet avec son solde, ses paris et ses stats.</p>
      <button class="btn primary" data-act="bm-add">Ajouter un bookmaker</button></section>`;
  }
  const cur = list.find((a) => a.key === key) || list[0];
  const tabs = `<div class="bm-tabs">${list.map((a) => `<a class="${a.key === cur.key ? 'on' : ''}" href="#/books/${encodeURIComponent(a.key || '_')}"><span>${esc(a.name)}</span><small>${balTxt(a.balance)}</small></a>`).join('')}</div>`;
  const s = cur.stats; const name = cur.name; const k = encodeURIComponent(cur.key || '_');
  const recent = [...cur.tickets].sort((a, b) => (b.settledAt || b.createdAt || '').localeCompare(a.settledAt || a.createdAt || ''));
  const open = recent.filter((t) => !isSettled(t.status));
  const moveLabel = { deposit: 'Dépôt', withdrawal: 'Retrait', correction: 'Ajustement' };
  const moves = [...cur.moves].sort((a, b) => b.date.localeCompare(a.date)).slice(0, 15);
  const sign = (t) => (t.type === TX.WITHDRAWAL ? -t.amount : t.amount);
  return `${head}
    <section class="card hero"><div><span class="lbl">Total chez tes bookmakers</span><div class="big">${balTxt(total.balance)}</div></div>
      <div class="right"><span class="lbl">En jeu</span><div>${balTxt(total.inPlay)}</div></div></section>
    ${tabs}
    <section class="card dash">
      <div class="row between"><div><span class="lbl">Solde chez ${esc(name)} (calculé)</span><div class="big">${balTxt(cur.balance)}</div></div>
        <div class="right"><span class="lbl">En jeu</span><div>${balTxt(cur.inPlay)}</div></div></div>
      ${cur.key === '' ? '<p class="small warn">Tickets ou mouvements sans bookmaker : ouvre-les et indique le bookmaker pour qu\'ils rejoignent le bon onglet.</p>' : cur.reported
        ? `<p class="small">Solde réel indiqué le ${fmtDate(cur.reported.date)} : <b>${balTxt(cur.reported.amount)}</b>${cur.diff ? ` · <span class="warn">écart de ${cur.diff > 0 ? '+' : ''}${balTxt(cur.diff)} avec le calcul</span>` : ' · <span class="pos">identique ✓</span>'}</p>`
        : '<p class="small muted">Indique le solde affiché dans l\'appli du bookmaker : Piton vérifiera que ses calculs collent.</p>'}
      ${cur.balance < 0 && cur.key !== '' ? '<p class="small warn">Solde négatif : il manque sûrement un dépôt, ou l\'argent que tu avais déjà là-bas. Touche « Mon solde réel » pour partir du bon montant.</p>' : ''}
      <div class="row gap wrap mt">
        ${cur.key !== '' ? `<button class="btn small primary" data-act="bm-real" data-k="${k}">Mon solde réel</button>` : ''}
        ${cur.key !== '' ? `<button class="btn small" data-act="bm-move" data-k="${k}" data-type="deposit">Dépôt</button><button class="btn small" data-act="bm-move" data-k="${k}" data-type="withdrawal">Retrait</button>` : ''}
      </div>
      <div class="dash-title">Argent</div>
      <div class="grid3">
        <div><span class="lbl">Déposé</span><b>${balTxt(cur.deposits)}</b></div>
        <div><span class="lbl">Retiré</span><b class="pos">${balTxt(cur.withdrawals)}</b></div>
        <div><span class="lbl">Ajustements</span><b>${balTxt(cur.adjustments)}</b></div>
      </div>
      <div class="dash-title">Paris</div>
      <div class="grid3">
        <div><span class="lbl">Bénéfice</span><b class="${s.profit >= 0 ? 'pos' : 'neg'}">${s.profit > 0 ? '+' : ''}${balTxt(s.profit)}</b></div>
        <div><span class="lbl">ROI</span><b>${s.roi == null ? '—' : `${(s.roi * 100).toFixed(1).replace('.', ',')} %`}</b></div>
        <div><span class="lbl">Réussite</span><b>${s.winRate == null ? '—' : `${Math.round(s.winRate * 100)} %`}</b></div>
        <div><span class="lbl">Paris réglés</span><b>${s.count}</b></div>
        <div><span class="lbl">Total misé</span><b>${balTxt(cur.staked)}</b></div>
        <div><span class="lbl">Montante / à côté</span><b>${cur.montanteTickets} / ${cur.outsideTickets}</b></div>
      </div>
    </section>
    ${open.length ? `<h3>En cours chez ${esc(name)}</h3><div class="list">${open.map(ticketRow).join('')}</div>` : ''}
    <h3>Derniers paris</h3><div class="list">${recent.filter((t) => isSettled(t.status)).slice(0, 10).map(ticketRow).join('') || '<p class="muted">Aucun pari réglé.</p>'}</div>
    ${cur.key !== '' && recent.length > 10 ? `<button class="btn small ghost mt" data-act="bm-history" data-name="${esc(name)}">Tout voir dans l'historique</button>` : ''}
    <h3>Mouvements d'argent</h3><div class="list">${moves.map((t) => `<div class="item small"><div class="grow">${moveLabel[t.type]}${t.bankrollId ? ` · ${esc(bk(t.bankrollId)?.name || '')}` : ' · hors montante'}${t.note ? ` — <span class="muted">${esc(t.note)}</span>` : ''}<div class="muted">${fmtDateTime(t.date)}</div></div><div class="${sign(t) >= 0 ? 'pos' : 'neg'}">${sign(t) >= 0 ? '+' : ''}${balTxt(sign(t))}</div></div>`).join('') || '<p class="muted">Aucun dépôt ni retrait noté chez ce bookmaker.</p>'}</div>`;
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
  openSheet(`<h2>Solde réel — ${esc(a.name)}</h2><form id="real-form" class="form">
    <p class="small muted">Ouvre l'appli ${esc(a.name)} et recopie le solde affiché (hors paris en cours).</p>
    <label>Solde affiché chez ${esc(a.name)}<input name="amount" inputmode="decimal" required autofocus></label>
    <div id="real-prev" class="card small"></div>
    <label class="check"><input type="checkbox" name="adjust" checked> Aligner le solde de Piton sur ce montant (l'écart est noté dans le journal)</label>
    <div class="row gap"><button type="button" class="btn ghost grow" data-act="close-sheet">Annuler</button><button class="btn primary grow">Enregistrer</button></div></form>`, (el) => {
    const f = el.querySelector('#real-form');
    const upd = () => {
      const v = num(f.amount.value); const diff = round2(v - a.balance);
      el.querySelector('#real-prev').innerHTML = `<div>Calculé par Piton : <b>${balTxt(a.balance)}</b></div>${f.amount.value ? `<div>Écart : <b class="${diff ? 'warn' : 'pos'}">${diff > 0 ? '+' : ''}${balTxt(diff)}</b></div>
        ${diff ? `<div class="muted">${a.moves.length || a.tickets.length ? 'Un écart vient souvent d\'un pari, d\'un dépôt, d\'un retrait ou d\'un bonus pas encore noté.' : 'Premier relevé : ce montant devient ton solde de départ chez ce bookmaker.'}</div>` : '<div class="pos">Tout colle ✓</div>'}` : ''}`;
    };
    f.addEventListener('input', upd); upd();
    f.addEventListener('submit', async (e) => {
      e.preventDefault();
      const v = round2(num(f.amount.value));
      S.books[a.key] = { ...(S.books[a.key] || {}), name: S.books[a.key]?.name || a.name, reported: { amount: v, date: new Date().toISOString() } };
      const adj = f.adjust.checked ? adjustmentTx(a.key, a.name, a, v, makeTx) : null;
      await commit(adj ? [adj] : [], 'solde_réel', { summary: `${a.name} : ${v}${adj ? ` (ajustement ${adj.amount})` : ''}` });
      closeSheet(); toast(adj ? `Solde ${a.name} aligné (${adj.amount > 0 ? '+' : ''}${balTxt(adj.amount)} noté dans le journal).` : 'Solde réel enregistré.'); render();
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

// ---------------- Formulaires bankroll & mouvements ----------------
function bankrollForm(b) {
  const r = b?.rules || {};
  const p = b ? planOf(b) : { ...DEFAULT_PLAN };
  const isNew = !b;
  openSheet(`<h2>${isNew ? 'Nouvelle bankroll' : 'Modifier la bankroll'}</h2>
    <form id="b-form" class="form">
      <label>Nom<input name="name" required value="${esc(b?.name || '')}" placeholder="Bankroll Noël"></label>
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

function withdrawSheet(b, prefill) {
  moneySheet({
    title: `Retrait — ${b.name}`, b, prefill, confirmLabel: 'Enregistrer le retrait',
    fields: `${bmField(b)}<label class="check"><input type="checkbox" name="done" required> J'ai réellement effectué ce retrait chez le bookmaker</label>`,
    onPreview: (f) => {
      const st = computeBankroll(b, S.transactions, S.tickets);
      const sim = simulateWithdrawal(b, st, num(f.get('amount')));
      return `<div>Disponible : ${money(sim.availableBefore, b)} → <b>${money(sim.availableAfter, b)}</b></div>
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
      toast(`Retrait de ${money(a, b)} enregistré. Gains sécurisés mis à jour.`); return true;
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
  if (!others.length) { toast('Crée une autre bankroll pour faire un transfert.'); return; }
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
  } else if (status === 'won') toast(`Ticket réglé : GAGNÉ. Mise : ${money(t.stake, b)}. Retour : ${money(newReturn, b)}.${b ? ' Bankroll mise à jour.' : ''}`, 5000);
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
  let text = ''; let parsed;
  try {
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
    case 'books': return { name: 'bankrolls', html: views.books(parts[1] ? decodeURIComponent(parts[1]).replace(/^_$/, '') : undefined) };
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
      if (b.mode === 'semi') { withdrawSheet(b, amount); break; }
      const st = computeBankroll(b, S.transactions, S.tickets);
      if (!simulateWithdrawal(b, st, amount).valid) { toast('Montant invalide.'); break; }
      await commit([makeTx(b.id, TX.WITHDRAWAL, amount, { note: 'Retrait du plan' })], 'retrait_confirmé', { bankrollId: b.id, summary: `${amount} (plan)` });
      const a = nextAction(b, S.transactions, S.tickets);
      toast(`Retrait de ${money(amount, b)} sécurisé. Palier ${a.step} : ${money(a.stake, b)} à rejouer.`, 5000);
      render(); break;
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
      const ok = await confirmSheet({ title: 'Tout effacer ?', body: '<p>Toutes les bankrolls, tickets et captures de ce téléphone seront supprimés définitivement. Exporte une sauvegarde avant si besoin.</p>', ok: 'Tout effacer', danger: true });
      if (!ok) return;
      for (const k of await db.allImageKeys()) await db.deleteImage(k);
      S = db.emptyState(); await persist(); location.hash = '#/'; render(); break;
    }
    default: break;
  }
});

document.addEventListener('change', async (e) => {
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
  db.requestPersist();
  render();
  refreshScores({ force: true });
  setInterval(() => { if (document.visibilityState === 'visible') refreshScores(); }, 60e3);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') refreshScores(); else { clearTimeout(backupTimer); backupNow(); } });
  if (new URLSearchParams(location.hash.split('?')[1] || '').get('shared')) checkSharedFiles();
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
})();
