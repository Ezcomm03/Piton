// Piton — suivi automatique des scores (source : tableaux de scores publics d'ESPN, sans clé).
// Piton ne règle jamais un ticket tout seul : il PROPOSE un résultat, que l'utilisateur confirme.
// Tout ce qui est incertain (marché inconnu, prolongations, match reporté…) reste à l'utilisateur.

export const ESPN = 'https://site.api.espn.com/apis/site/v2/sports';

// Compétitions surveillées, par sport ESPN. Les codes rugby sont des identifiants numériques.
export const LEAGUES = {
  soccer: ['fra.1', 'fra.2', 'eng.1', 'esp.1', 'ita.1', 'ger.1', 'uefa.champions', 'uefa.europa', 'uefa.europa.conf',
    'fra.coupe_de_france', 'ned.1', 'por.1', 'bel.1', 'eng.2', 'sco.1', 'tur.1', 'usa.1', 'esp.copa_del_rey', 'eng.fa',
    'fifa.world', 'uefa.euro', 'uefa.nations', 'fifa.friendly'],
  basketball: ['nba', 'euroleague', 'wnba'],
  hockey: ['nhl'],
  tennis: ['atp', 'wta'],
  rugby: ['270559', '267979', '180659', '270557', '271937', '272073', '244293', '289234', '164205'],
  football: ['nfl'],
  baseball: ['mlb'],
};

// Sport du ticket (tel qu'écrit par le scan ou à la main) -> sport ESPN.
const SPORT_RE = [
  ['soccer', /foot(?!ball\s*us)|soccer|ligue\s*\d|premier\s*league|liga|serie\s*a|bundesliga|champions|europa|coupe\s*de\s*france/i],
  ['basketball', /basket|nba|euroleague|wnba/i],
  ['hockey', /hockey|nhl|lnh/i],
  ['tennis', /tennis|atp|wta/i],
  ['rugby', /rugby|top\s*14|six\s*nations|champions\s*cup|pro\s*d2/i],
  ['football', /football\s*us|nfl|am[ée]ricain/i],
  ['baseball', /baseball|mlb/i],
];
// Compétition du ticket -> code ESPN (pour n'interroger qu'une compétition quand on la connaît).
const COMP_RE = [
  [/ligue\s*1|uber\s*eats|mcdonald/i, 'soccer', 'fra.1'], [/ligue\s*2|bkt/i, 'soccer', 'fra.2'],
  [/premier\s*league/i, 'soccer', 'eng.1'], [/championship/i, 'soccer', 'eng.2'], [/la\s*liga|liga\b|laliga/i, 'soccer', 'esp.1'],
  [/serie\s*a/i, 'soccer', 'ita.1'], [/bundesliga/i, 'soccer', 'ger.1'],
  [/ligue\s*des\s*champions|champions\s*league|\bldc\b|\bucl\b/i, 'soccer', 'uefa.champions'],
  [/conference/i, 'soccer', 'uefa.europa.conf'], [/ligue\s*europa|europa\s*league/i, 'soccer', 'uefa.europa'],
  [/coupe\s*de\s*france/i, 'soccer', 'fra.coupe_de_france'], [/eredivisie/i, 'soccer', 'ned.1'],
  [/top\s*14/i, 'rugby', '270559'], [/six\s*nations|6\s*nations/i, 'rugby', '180659'], [/champions\s*cup/i, 'rugby', '271937'],
  [/\bnba\b/i, 'basketball', 'nba'], [/euroleague|euroligue/i, 'basketball', 'euroleague'],
  [/\bnhl\b|\blnh\b/i, 'hockey', 'nhl'], [/\batp\b/i, 'tennis', 'atp'], [/\bwta\b/i, 'tennis', 'wta'],
  [/\bnfl\b/i, 'football', 'nfl'], [/\bmlb\b/i, 'baseball', 'mlb'],
];

/** Compétitions à interroger pour un ticket : la plus précise possible. */
export function leaguesFor(ticket) {
  const txt = `${ticket.competition || ''} ${ticket.sport || ''}`;
  for (const [re, sport, league] of COMP_RE) if (re.test(ticket.competition || '')) return [[sport, league]];
  for (const [sport, re] of SPORT_RE) if (re.test(txt)) return LEAGUES[sport].map((l) => [sport, l]);
  return Object.entries(LEAGUES).flatMap(([sport, ls]) => ls.map((l) => [sport, l]));
}

// ---------------- Noms d'équipes ----------------
export const norm = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
  .replace(/[^a-z0-9]+/g, ' ').trim();
const STOP = new Set(['fc', 'cf', 'sc', 'ac', 'as', 'ss', 'sv', 'afc', 'club', 'de', 'du', 'des', 'la', 'le', 'les', 'the', 'of',
  'cd', 'ca', 'rc', 'bk', 'fk', 'sk', 'calcio', 'et', 'and']);
// Noms français courants -> nom ESPN (anglais).
const ALIASES = {
  psg: 'paris saint germain', 'paris sg': 'paris saint germain', 'paris st germain': 'paris saint germain',
  om: 'marseille', 'olympique de marseille': 'marseille', ol: 'lyon', 'olympique lyonnais': 'lyon', losc: 'lille',
  asse: 'saint etienne', 'st etienne': 'saint etienne', 'ogc nice': 'nice', rcl: 'lens', 'rc lens': 'lens', 'stade rennais': 'rennes',
  barca: 'barcelona', barcelone: 'barcelona', seville: 'sevilla', 'fc seville': 'sevilla', 'atletico': 'atletico madrid',
  'atl madrid': 'atletico madrid', naples: 'napoli', 'ssc naples': 'napoli', inter: 'internazionale', 'inter milan': 'internazionale',
  'milan ac': 'ac milan', 'ac milan': 'milan', turin: 'torino', rome: 'roma', 'as rome': 'roma', 'bayern munich': 'bayern munich',
  'bayern munchen': 'bayern munich', 'borussia dortmund': 'dortmund', bvb: 'dortmund', 'manchester utd': 'manchester united',
  'man utd': 'manchester united', 'man united': 'manchester united', 'man city': 'manchester city', tottenham: 'tottenham hotspur',
  spurs: 'tottenham hotspur', 'sporting portugal': 'sporting cp', 'sporting lisbonne': 'sporting cp', 'benfica lisbonne': 'benfica',
  'fc porto': 'porto', 'ajax amsterdam': 'ajax', 'celtic glasgow': 'celtic', 'rangers glasgow': 'rangers',
  'stade toulousain': 'toulouse', 'ubb': 'bordeaux begles', 'union bordeaux begles': 'bordeaux begles', 'stade francais': 'stade francais paris',
  'racing 92': 'racing 92', 'asm clermont': 'clermont', 'rct': 'toulon', 'rc toulon': 'toulon', 'la rochelle': 'la rochelle',
  'canadiens de montreal': 'montreal canadiens', 'maple leafs de toronto': 'toronto maple leafs',
  // Pays (équipes nationales)
  france: 'france', angleterre: 'england', ecosse: 'scotland', irlande: 'ireland', 'pays de galles': 'wales', galles: 'wales',
  italie: 'italy', espagne: 'spain', allemagne: 'germany', 'pays bas': 'netherlands', belgique: 'belgium', suisse: 'switzerland',
  portugal: 'portugal', croatie: 'croatia', danemark: 'denmark', suede: 'sweden', norvege: 'norway', pologne: 'poland',
  autriche: 'austria', turquie: 'turkey', grece: 'greece', 'republique tcheque': 'czechia', tchequie: 'czechia', hongrie: 'hungary',
  serbie: 'serbia', ukraine: 'ukraine', roumanie: 'romania', ecossais: 'scotland', 'afrique du sud': 'south africa',
  'nouvelle zelande': 'new zealand', australie: 'australia', argentine: 'argentina', bresil: 'brazil', mexique: 'mexico',
  'etats unis': 'united states', usa: 'united states', canada: 'canada', japon: 'japan', fidji: 'fiji', georgie: 'georgia',
  maroc: 'morocco', algerie: 'algeria', tunisie: 'tunisia', senegal: 'senegal', 'cote d ivoire': 'ivory coast', cameroun: 'cameroon',
  egypte: 'egypt', colombie: 'colombia', uruguay: 'uruguay', chili: 'chile', perou: 'peru', 'coree du sud': 'south korea',
};
const tokens = (s) => {
  const n = norm(s);
  return (ALIASES[n] || n).split(' ').filter((t) => t.length > 1 && !STOP.has(t));
};
const tokMatch = (a, b) => a === b || (Math.min(a.length, b.length) >= 3 && (a.startsWith(b) || b.startsWith(a)));

/** Ressemblance (0 à 1) entre un nom écrit sur le ticket et les noms ESPN d'une équipe ou d'un joueur. */
export function nameScore(name, side) {
  const n = norm(name);
  if (!n) return 0;
  let best = 0;
  for (const cand of side.names) {
    if (!cand) continue;
    if (norm(cand) === n || norm(cand) === norm(ALIASES[n] || '')) return 1;
    const ta = tokens(name); const tb = tokens(cand);
    if (!ta.length || !tb.length) continue;
    const hit = ta.filter((x) => tb.some((y) => tokMatch(x, y))).length;
    best = Math.max(best, hit / Math.min(ta.length, tb.length) * (hit === ta.length || hit === tb.length ? 1 : 0.8));
  }
  if (side.abbr && norm(side.abbr) === n) best = Math.max(best, 0.95);
  return best;
}

/** « PSG - OM », « Lille vs Lorient », « Djokovic N. – Alcaraz C. » -> ['PSG', 'OM'] */
export function splitEvent(event) {
  const parts = String(event || '').split(/\s+(?:-|–|—|vs\.?|v\.?|contre|@|\/)\s+/i).map((x) => x.trim()).filter(Boolean);
  return parts.length === 2 ? parts : null;
}

// ---------------- Lecture d'un tableau de scores ESPN ----------------
const sideOf = (c) => {
  const t = c.team || c.athlete || {};
  return {
    names: [t.displayName, t.shortDisplayName, t.name, t.location, t.fullName, t.shortName].filter(Boolean),
    abbr: t.abbreviation || '', score: c.score != null && c.score !== '' ? Number(c.score) : null,
    winner: c.winner === true, sets: (c.linescores || []).map((l) => Number(l.value)),
  };
};
function gameOf(comp, extra) {
  const cs = comp.competitors || [];
  if (cs.length !== 2) return null;
  const home = cs.find((c) => c.homeAway === 'home') || cs[0];
  const away = cs.find((c) => c !== home);
  const st = comp.status?.type || extra.status?.type || {};
  return {
    id: String(comp.id || extra.id), date: comp.date || extra.date, sport: extra.sport, league: extra.league,
    leagueName: extra.leagueName, state: st.state || 'pre', completed: !!st.completed, statusName: st.name || '',
    detail: st.shortDetail || st.detail || '', home: sideOf(home), away: sideOf(away),
  };
}
/** Transforme la réponse ESPN en liste de matchs simples (le tennis range ses matchs dans des « groupings »). */
export function parseScoreboard(json, sport, league) {
  const leagueName = json?.leagues?.[0]?.name || league;
  const out = [];
  for (const ev of json?.events || []) {
    const comps = ev.groupings ? ev.groupings.flatMap((g) => g.competitions || []) : ev.competitions || [];
    for (const c of comps) { const g = gameOf(c, { ...ev, sport, league, leagueName }); if (g) out.push(g); }
  }
  return out;
}

/**
 * Trouve le match d'une sélection parmi des matchs ESPN.
 * @returns {{ game, flip, score }|null} flip = true si la 1re équipe du ticket joue à l'extérieur
 */
export function matchSelection(sel, games, { near, reject = [] } = {}) {
  const teams = splitEvent(sel.event);
  if (!teams) return null;
  const [a, b] = teams;
  let best = null;
  for (const g of games) {
    if (reject.includes(g.id)) continue;
    const direct = [nameScore(a, g.home), nameScore(b, g.away)];
    const swapped = [nameScore(a, g.away), nameScore(b, g.home)];
    const flip = Math.min(...swapped) > Math.min(...direct);
    const [s1, s2] = flip ? swapped : direct;
    if (s1 < 0.75 || s2 < 0.75) continue; // les DEUX équipes doivent correspondre clairement
    const days = near && g.date ? Math.abs(new Date(g.date) - new Date(near)) / 864e5 : 0;
    const score = s1 + s2 - Math.min(days, 5) * 0.05;
    if (!best || score > best.score) best = { game: g, flip, score };
  }
  return best;
}

// ---------------- Résultat d'une sélection ----------------
const POSTPONED = /POSTPONED|CANCEL|ABANDON|SUSPEND|FORFEIT|DELAYED/i;
/** Le match est-il allé au-delà du temps réglementaire (prolongation, tirs au but) ? */
export const wentLong = (g) => /AET|PEN|SHOOTOUT|OVERTIME/i.test(g.statusName) || /\b(OT|SO|AET|Pens?|TAB|a\.?p\.?)\b|\/OT|\/SO|\dOT/i.test(g.detail);

const num = (s) => Number(String(s).replace(',', '.'));
/** Résout la sélection. outcome : 'won' | 'lost' | 'void' | null (Piton ne sait pas : l'utilisateur tranche). */
export function resolveSelection(sel, game, flip) {
  if (!game) return { outcome: null, why: 'Match introuvable' };
  if (POSTPONED.test(game.statusName)) return { outcome: null, postponed: true, why: 'Match reporté ou annulé' };
  if (!game.completed) return { outcome: null, live: game.state === 'in', why: game.state === 'in' ? 'En cours' : 'Pas encore commencé' };
  const A = flip ? game.away : game.home; const B = flip ? game.home : game.away;
  const [nameA, nameB] = splitEvent(sel.event) || ['', ''];
  const a = A.score; const b = B.score;
  const text = norm(`${sel.market || ''} ${sel.pick || ''}`);
  const pick = norm(sel.pick || '');
  const long = wentLong(game);
  const sport = game.sport;
  const unsure = (why) => ({ outcome: null, why });

  // Côté(s) choisi(s) par le pari : 'A', 'B', 'D' (nul).
  const sideOfPick = (p) => {
    const t = norm(p);
    if (/^(1|domicile|home)$/.test(t)) return ['A'];
    if (/^(2|exterieur|away)$/.test(t)) return ['B'];
    if (/^(n|x|nul|match nul|draw|egalite)$/.test(t)) return ['D'];
    if (/^(1n|1x|n1|x1)$/.test(t)) return ['A', 'D'];
    if (/^(n2|x2|2n|2x)$/.test(t)) return ['D', 'B'];
    if (/^(12|21)$/.test(t)) return ['A', 'B'];
    if (/\bou\b|\bor\b/.test(t)) {
      const sides = t.split(/\bou\b|\bor\b/).flatMap((x) => sideOfPick(x) || []);
      return sides.length ? [...new Set(sides)] : null;
    }
    const sa = Math.max(nameScore(t, { names: [nameA] }), nameScore(t, A)); const sb = Math.max(nameScore(t, { names: [nameB] }), nameScore(t, B));
    if (sa >= 0.75 && sa > sb) return ['A'];
    if (sb >= 0.75 && sb > sa) return ['B'];
    return null;
  };

  // Tennis : seul « vainqueur du match » est géré.
  if (sport === 'tennis') {
    if (/set|jeu|game|handicap|total|plus|moins|over|under/.test(text)) return unsure('Marché de tennis à vérifier');
    const s = sideOfPick(sel.pick);
    if (!s || s.length !== 1) return unsure('Choix illisible');
    if (!A.winner && !B.winner) return unsure('Vainqueur non indiqué (abandon ?)');
    if (/ret|abandon|w\/?o|walkover/i.test(game.detail)) return unsure('Abandon : règle du bookmaker à vérifier');
    return { outcome: (s[0] === 'A') === A.winner ? 'won' : 'lost' };
  }
  if (a == null || b == null || Number.isNaN(a) || Number.isNaN(b)) return unsure('Score absent');

  // Les deux équipes marquent
  if (/deux equipes|btts|both teams/.test(text)) {
    if (sport === 'soccer' && long) return unsure('Prolongations : vérifie le score à 90 minutes');
    const yes = /\b(oui|yes)\b/.test(pick); const no = /\b(non|no)\b/.test(pick);
    if (!yes && !no) return unsure('Choix illisible');
    return { outcome: ((a > 0 && b > 0) === yes) ? 'won' : 'lost' };
  }

  // Mi-temps, buteur, corners, cartons… : non géré.
  if (/mi temps|periode|quart|half|buteur|scorer|marque|corner|carton|card|tir|passe|joueur|player|exact/.test(text)) return unsure('Marché à vérifier');

  // Plus / moins de X (total du match)
  const tot = text.match(/\b(plus|moins|over|under)\b(?: de)? (\d+(?: \d+)?)/);
  if (tot && !/handicap/.test(text)) {
    if (long && sport !== 'basketball') return unsure('Prolongations : vérifie si elles comptent pour ce total');
    const line = num(tot[2].replace(' ', '.'));
    const total = a + b;
    if (total === line) return { outcome: 'void' };
    const over = /plus|over/.test(tot[1]);
    return { outcome: (over ? total > line : total < line) ? 'won' : 'lost' };
  }

  // Handicap : « PSG (-1.5) », « 2 (+3,5) »
  const hc = String(sel.pick || '').match(/^(.*?)\s*\(?\s*([+-]\d+(?:[.,]\d+)?)\s*\)?\s*$/);
  if (hc && (/handicap|hcp/.test(text) || /[(]/.test(sel.pick || ''))) {
    if (long && sport !== 'basketball') return unsure('Prolongations : vérifie la règle du handicap');
    const s = sideOfPick(hc[1]);
    if (!s || s.length !== 1 || s[0] === 'D') return unsure('Choix illisible');
    const line = num(hc[2]);
    const mine = s[0] === 'A' ? a : b; const theirs = s[0] === 'A' ? b : a;
    const diff = mine + line - theirs;
    return { outcome: diff > 0 ? 'won' : diff < 0 ? 'lost' : 'void' };
  }

  // Résultat / vainqueur / 1N2 / double chance
  const sides = sideOfPick(sel.pick);
  if (!sides) return unsure('Choix illisible');
  const threeWay = sides.includes('D') || /1n2|1x2|temps reglementaire|double chance|regulation/.test(text);
  let actual = a > b ? 'A' : a < b ? 'B' : 'D';
  if (long) {
    if (sport === 'soccer' || sport === 'rugby') {
      if (/qualif|vainqueur final|to qualify/.test(text)) actual = A.winner ? 'A' : B.winner ? 'B' : actual;
      else return unsure('Prolongations : le 1N2 se joue sur le temps réglementaire');
    } else if (threeWay) actual = 'D'; // hockey / basket : prolongation = égalité à la fin du temps réglementaire
  }
  return { outcome: sides.includes(actual) ? 'won' : 'lost' };
}

/**
 * Proposition pour le ticket entier, à partir du résultat de chaque sélection.
 * status : 'won' | 'lost' | 'void' | 'review' | null (rien à proposer pour l'instant)
 */
export function proposeTicket(results, isCombo) {
  if (!results.length) return { status: null };
  if (results.some((r) => r.outcome === 'lost')) return { status: 'lost', why: isCombo ? 'Au moins une sélection perdue' : '' };
  if (results.some((r) => r.postponed)) return { status: 'review', why: 'Match reporté ou annulé : vérifie chez le bookmaker' };
  if (results.some((r) => r.outcome == null)) return { status: null, why: results.find((r) => r.outcome == null).why };
  if (results.every((r) => r.outcome === 'void')) return { status: 'void' };
  if (results.some((r) => r.outcome === 'void')) return { status: 'review', why: 'Une sélection remboursée : le gain change, vérifie-le chez le bookmaker' };
  return { status: 'won' };
}

// ---------------- Récupération (navigateur) ----------------
const pad2 = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}`;
/** Jours à interroger : la veille et le jour du match (fuseaux), ou les jours qui suivent le pari si la date du match est inconnue. */
export function datesFor(ticket, now = new Date()) {
  const base = new Date(ticket.eventDate || ticket.createdAt || now);
  const days = ticket.eventDate ? [-1, 0] : [0, 1, 2, 3];
  return days.map((k) => { const d = new Date(base); d.setDate(d.getDate() + k); return d; })
    .filter((d) => d <= new Date(now.getTime() + 864e5)).map(ymd);
}

const boardCache = new Map(); // url -> { at, games }
async function board(sport, league, day, fetchImpl) {
  const url = `${ESPN}/${sport}/${league}/scoreboard?dates=${day}`;
  const hit = boardCache.get(url);
  const fresh = hit && (Date.now() - hit.at < 60e3 || hit.games.every((g) => g.completed || POSTPONED.test(g.statusName)));
  if (fresh) return hit.games;
  try {
    const res = await fetchImpl(url);
    if (!res.ok) return hit?.games || [];
    const games = parseScoreboard(await res.json(), sport, league);
    boardCache.set(url, { at: Date.now(), games });
    return games;
  } catch { return hit?.games || []; }
}
async function pool(jobs, n = 6) {
  const out = []; let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, jobs.length) }, async () => { while (i < jobs.length) { const k = i++; out[k] = await jobs[k](); } }));
  return out;
}

/**
 * Cherche les matchs d'un ticket et propose un résultat.
 * Une sélection déjà reliée à un match (sel.espn) n'interroge que ce match-là.
 */
export async function checkTicket(ticket, { fetchImpl = fetch, now = new Date() } = {}) {
  const sels = ticket.selections || [];
  const results = await Promise.all(sels.map(async (sel) => {
    if (!splitEvent(sel.event)) return { sel, game: null, outcome: null, why: 'Match illisible sur le ticket' };
    let games;
    if (sel.espn) games = await board(sel.espn.sport, sel.espn.league, sel.espn.day, fetchImpl);
    else {
      const jobs = leaguesFor(ticket).flatMap(([sport, league]) => datesFor(ticket, now).map((day) => () => board(sport, league, day, fetchImpl).then((gs) => gs.map((g) => ({ ...g, day })))));
      games = (await pool(jobs)).flat();
    }
    const m = matchSelection(sel, games, { near: ticket.eventDate || ticket.createdAt, reject: sel.espnReject || [] });
    if (!m) return { sel, game: null, outcome: null, why: 'Match pas trouvé' };
    return { sel, game: m.game, flip: m.flip, link: { sport: m.game.sport, league: m.game.league, day: m.game.day || sel.espn?.day, id: m.game.id }, ...resolveSelection(sel, m.game, m.flip) };
  }));
  return { results, proposal: proposeTicket(results, sels.length > 1) };
}
