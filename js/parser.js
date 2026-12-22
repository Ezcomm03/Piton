// Piton — lecture d'un texte de ticket (sortie OCR) -> champs structurés + confiance.
// Pur, sans DOM : testable avec node. Mécanisme générique + indices par bookmaker.

export const BOOKMAKERS = [
  ['Winamax', /winamax/i], ['Betclic', /betclic/i], ['Unibet', /unibet/i],
  ['Parions Sport', /parions\s*sport|fdj/i], ['PMU', /\bpmu\b/i], ['ZEbet', /zebet/i],
  ['Bwin', /\bbwin\b/i], ['PokerStars', /pokerstars/i], ['Betsson', /betsson/i],
  ['Vbet', /\bvbet\b/i], ['Genybet', /genybet/i], ['Feelingbet', /feelingbet/i],
  ['Bet365', /bet\s*365/i], ['Mise-o-jeu', /mise[\s-]*o[\s-]*jeu|loto[\s-]*qu[ée]bec/i],
  ['Sports Interaction', /sports\s*interaction/i], ['Pinnacle', /pinnacle/i],
  ['Betway', /betway/i], ['FanDuel', /fanduel/i], ['DraftKings', /draftkings/i],
];

const SPORTS = [
  ['Football', /football|soccer|ligue\s*1|premier\s*league|liga\b|serie\s*a|bundesliga|champions\s*league|europa|buteur|mi-temps/i],
  ['Tennis', /tennis|atp|wta|set\b|jeux?\s*\(|roland|wimbledon|open\b/i],
  ['Basketball', /basket|nba|euroleague|eurocup|points?\s*\(|\bQ[1-4]\b|quart-temps|\b(?:BC|BK|KK)\b/],
  ['Hockey', /hockey|nhl|lnh|\bHC\b/],
  ['Rugby', /rugby|top\s*14|six\s*nations/i],
  ['Football US', /nfl|touchdown/i],
  ['Baseball', /baseball|mlb/i],
  ['MMA / Boxe', /ufc|mma|boxe|boxing/i],
];

const MARKETS = [
  ['Handicap', /handicap|\(\s*[+-]\d/i],
  ['Total', /plus\s*de|moins\s*de|over|under|total/i],
  ['Buteur', /buteur|marque|scorer/i],
  ['Les deux équipes marquent', /les\s*deux\s*[ée]quipes|btts/i],
  ['Double chance', /double\s*chance/i],
  ['Mi-temps', /mi-temps|1re\s*p[ée]riode|half/i],
  ['Résultat', /r[ée]sultat|vainqueur|1n2|1x2|match\b|gagnant|moneyline/i],
];

const BET_WORDS = /mise|cote|gain|pari|ticket|combin|simple|potentiel|retour|stake|odds|bet|payout|r[ée]f/i;
const RESULT_WORDS = /(?<!\p{L})(gagn[ée]|perdu|rembours[ée]|r[ée]gl[ée]|termin[ée]|won|lost|settled|void)(?!\p{L})/iu;
const PENDING_WORDS = /en\s*cours|en\s*attente|valid[ée]|confirm[ée]|plac[ée]|open|pending/i;

/** "12,50" / "12.50" / "1 234,50" -> 12.5 */
export function parseNum(s) {
  if (s == null) return NaN;
  let t = String(s).replace(/[€$\s\u00a0]/g, '');
  if (/,\d{1,2}$/.test(t)) t = t.replace(/\./g, '').replace(',', '.');
  else t = t.replace(/,/g, '');
  return Number(t);
}

const AMOUNT = '(\\d{1,3}(?:[\\s\\u00a0.]\\d{3})*(?:[.,]\\d{1,2})?|\\d+(?:[.,]\\d{1,2})?)';

function findAmountAfter(text, labelRe, raw) {
  const re = new RegExp(`(?:${labelRe.source})[^\\d\\n]{0,25}${AMOUNT}\\s*(?:€|eur|\\$)?`, 'i');
  const m = text.match(re);
  if (raw && m) raw.whole = !/[.,]\d{1,2}$/.test(m[1].trim());
  return m ? parseNum(m[1]) : NaN;
}

/**
 * La lecture du téléphone perd parfois la virgule (polices en italique gras) : « 1,67 » devient « 167 »,
 * « 8,35 € » devient « 835 € ». On retrouve la bonne échelle avec mise × cote ≈ gains.
 * @returns {{stake, total, ret, fixed}|null}
 */
export function fixLostCommas({ stake, total, ret, stakeWhole, totalWhole, retWhole, oddsTokens = [] }) {
  const scales = (v, whole) => (v > 0 ? (whole ? [1, 0.1, 0.01] : [1]) : [NaN]);
  const totals = total > 1 ? scales(total, totalWhole).map((s) => total * s) : oddsTokens.flatMap((t) => [t / 100, t / 10]);
  let best = null;
  for (const s of scales(stake, stakeWhole)) for (const t of totals) for (const r of scales(ret, retWhole)) {
    const st = stake * s; const rt = ret * r;
    if (!(st > 0 && t > 1 && t < 1000 && rt > 0)) continue;
    if (Math.abs(st * t - rt) / rt > 0.02) continue;
    const changes = (s !== 1) + (t !== total) + (r !== 1);
    if (!best || changes < best.changes) best = { stake: st, total: Math.round(t * 100) / 100, ret: Math.round(rt * 100) / 100, changes };
  }
  return best && best.changes ? { ...best, fixed: true } : null;
}

/**
 * @param {string} raw texte OCR
 * @returns {{kind, fields, confidence, selections, notes}}
 * kind: 'ticket' | 'result' | 'bookmaker_page' | 'unrelated'
 * confidence: { champ: 'high' | 'low' | 'missing' }
 */
export function parseTicketText(raw) {
  const text = String(raw || '').replace(/\r/g, '');
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  const conf = {};
  const notes = [];

  // Bookmaker
  let bookmaker = '';
  for (const [name, re] of BOOKMAKERS) if (re.test(text)) { bookmaker = name; break; }
  conf.bookmaker = bookmaker ? 'high' : 'missing';

  // Sport / marché
  let sport = '';
  for (const [name, re] of SPORTS) if (re.test(text)) { sport = name; break; }
  conf.sport = sport ? 'low' : 'missing';
  let market = '';
  for (const [name, re] of MARKETS) if (re.test(text)) { market = name; break; }
  conf.market = market ? 'low' : 'missing';

  // Mise
  const rawS = {}; const rawR = {}; const rawT = {};
  let stake = findAmountAfter(text, /mise(?:\s*totale)?|montant\s*mis[ée]?|stake|wager|mont(?:ant)?\s*pari[ée]/, rawS);
  conf.stake = stake > 0 ? 'high' : 'missing';

  // Gain / retour potentiel
  let ret = findAmountAfter(text, /gains?\s*potentiels?|retour\s*potentiel|gain\s*possible|gains?\s*[àa]\s*venir|paiement\s*potentiel|to\s*win|potential\s*(?:return|payout)|payout|gains?/, rawR);
  conf.potentialReturn = ret > 0 ? 'high' : 'missing';

  // Cote totale
  let total = findAmountAfter(text, /cote\s*totale|cote\s*combin[ée]e|cote\s*globale|total\s*odds|cotes?/, rawT);
  if (!(total > 1)) total = NaN;
  conf.totalOdds = total > 1 ? 'high' : 'missing';

  // Sélections : lignes "Equipe A - Equipe B" / "A vs B" / "A @ B"
  const selections = [];
  const evRe = /^(.{2,40}?)\s+(?:-|–|vs\.?|v\.?|@|contre)\s+(.{2,40}?)$/i;
  const oddsOnly = /(?:^|\s)@?\s*(\d{1,2}[.,]\d{2})(?:\s|$)/;
  lines.forEach((line, i) => {
    const m = line.replace(/\s*\d{1,2}[.,]\d{2}\s*$/, '').match(evRe);
    if (!m || /mise|gain|cote|total|ticket|r[ée]f/i.test(line)) return;
    if (/\d{1,2}[:h]\d{2}/.test(m[1]) && m[1].length < 7) return;
    // « Football - Ligue 1 » : en-tête sport/compétition, pas un événement
    if (m[1].trim().split(/\s+/).length <= 2 && SPORTS.some(([, re]) => re.test(m[1]))) return;
    const ctx = lines.slice(Math.max(0, i - 2), i + 3);
    // Cote : d'abord sur la ligne, puis les suivantes, puis la précédente
    const oddsOrder = [lines[i], lines[i + 1], lines[i + 2], lines[i - 1]].filter(Boolean);
    let odds = NaN;
    for (const c of oddsOrder) {
      const om = c.match(oddsOnly);
      if (om) { const v = parseNum(om[1]); if (v > 1 && v < 100) { odds = v; break; } }
    }
    // Choix : ligne voisine qui n'est pas l'événement ni un montant
    const pickLine = [lines[i + 1], lines[i - 1]].filter(Boolean).find((c) => c !== line && !/mise|gain|cote|total|€|\$|ticket/i.test(c) && c.length < 50 && /[a-z]/i.test(c));
    selections.push({ event: `${m[1].trim()} - ${m[2].trim()}`, pick: pickLine || '', odds: odds > 1 ? odds : 0, market });
  });

  // Pas de ligne « A - B » : deux lignes de score en direct (« Gence BC 19 6 25 »)
  if (!selections.length) {
    const scoreRe = /^([A-Za-zÀ-ÿ][^\d|]{1,45}?)\s+\d{1,3}(?:\s+\d{1,3}){0,6}$/;
    for (let i = 0; i < lines.length - 1; i++) {
      const a = lines[i].match(scoreRe); const b = lines[i + 1].match(scoreRe);
      if (!a || !b || /mise|gain|cote|total/i.test(a[1] + b[1])) continue;
      const home = a[1].trim(); const away = b[1].trim();
      const pick = lines.find((l, j) => j !== i && j !== i + 1 && (l === home || l === away)) || '';
      selections.push({ event: `${home} - ${away}`, pick, odds: 0, market });
      break;
    }
  }

  // Si pas de cote totale mais des cotes de sélection : produit
  if (!(total > 1) && selections.length && selections.every((s) => s.odds > 1)) {
    total = Math.round(selections.reduce((a, s) => a * s.odds, 1) * 100) / 100;
    conf.totalOdds = 'low';
  }
  // Dernier recours : une cote isolée dans le texte
  if (!(total > 1)) {
    const oddsText = lines.filter((l) => !/mise|gain|retour|potentiel|€|\$|stake|payout/i.test(l)).join('\n');
    const all = [...oddsText.matchAll(/(?:^|\s)@?\s*(\d{1,2}[.,]\d{2})(?=\s|$)/g)].map((m) => parseNum(m[1])).filter((v) => v > 1 && v < 50);
    if (all.length === 1) { total = all[0]; conf.totalOdds = 'low'; }
  }

  // Virgules perdues à la lecture
  {
    const oddsTokens = [...text.matchAll(/(?:^|[\s;:@|])(\d{3,4})(?=\s*$|\s+[^\d€$:/])/gm)].map((m) => Number(m[1])).filter((n) => n >= 101 && n <= 9999);
    const fix = fixLostCommas({ stake, total, ret, stakeWhole: rawS.whole, totalWhole: rawT.whole, retWhole: rawR.whole, oddsTokens });
    if (fix) {
      stake = fix.stake; total = fix.total; ret = fix.ret;
      conf.stake = conf.stake === 'high' ? 'low' : conf.stake; conf.totalOdds = 'low'; conf.potentialReturn = 'low';
      notes.push('Virgules retrouvées par le calcul (mise × cote = gains) : vérifie les montants.');
    }
  }

  // Cohérence mise × cote ≈ retour
  if (stake > 0 && total > 1 && !(ret > 0)) { ret = Math.round(stake * total * 100) / 100; conf.potentialReturn = 'low'; }
  if (stake > 0 && ret > 0 && !(total > 1)) { total = Math.round((ret / stake) * 100) / 100; conf.totalOdds = 'low'; }
  if (!(stake > 0) && ret > 0 && total > 1) { stake = Math.round((ret / total) * 100) / 100; conf.stake = 'low'; }
  if (stake > 0 && total > 1 && ret > 0) {
    const expected = stake * total;
    if (Math.abs(expected - ret) / ret > 0.03) {
      notes.push(`Incohérence : ${stake} × ${total} ≠ ${ret}. Vérifie les montants.`);
      conf.potentialReturn = 'low'; conf.totalOdds = 'low';
    }
  }

  if (selections.length === 1 && !(selections[0].odds > 1) && total > 1) selections[0].odds = total;

  // Référence
  const refM = text.match(/(?:r[ée]f(?:[ée]rence)?|ticket|n[°o]|id|code)\s*[:#n°.]*\s*([A-Z0-9][A-Z0-9-]{5,})/i);
  const ref = refM ? refM[1] : '';
  conf.ref = ref ? 'high' : 'missing';

  // Date (jj/mm/aaaa ou jj/mm + hh:mm)
  const dM = text.match(/(\d{1,2})[/.-](\d{1,2})(?:[/.-](\d{2,4}))?\s*(?:[àa-]?\s*(\d{1,2})[:h](\d{2}))?/);
  let eventDate = '';
  if (dM) {
    const y = dM[3] ? (dM[3].length === 2 ? `20${dM[3]}` : dM[3]) : String(new Date().getFullYear());
    const d = dM[1].padStart(2, '0'); const mo = dM[2].padStart(2, '0');
    if (Number(mo) <= 12 && Number(d) <= 31) eventDate = `${y}-${mo}-${d}${dM[4] ? `T${dM[4].padStart(2, '0')}:${dM[5]}` : ''}`;
  }
  conf.eventDate = eventDate ? 'low' : 'missing';

  // Statut affiché
  let shownStatus = '';
  if (/rembours|annul|void/i.test(text)) shownStatus = 'void';
  else if (/(?<!\p{L})(gagn[ée]|won)(?!\p{L})/iu.test(text)) shownStatus = 'won';
  else if (/(?<!\p{L})(perdu|lost)(?!\p{L})/iu.test(text)) shownStatus = 'lost';
  else if (PENDING_WORDS.test(text)) shownStatus = 'pending';

  // Type de capture
  const hasMoney = stake > 0 || ret > 0;
  const hasOdds = total > 1 || selections.some((s) => s.odds > 1);
  let kind = 'unrelated';
  if (hasMoney && (hasOdds || BET_WORDS.test(text))) kind = 'ticket';
  else if (bookmaker || (BET_WORDS.test(text) && hasOdds)) kind = 'bookmaker_page';
  if (kind === 'ticket' && RESULT_WORDS.test(text) && !PENDING_WORDS.test(text)) kind = 'result';

  const currency = /\$|cad|usd/i.test(text) && !/€/.test(text) ? '$' : '€';
  const isCombo = selections.length > 1 || /combin|parlay|multiple|accumul/i.test(text);

  return {
    kind,
    fields: {
      bookmaker, sport, market, ref, eventDate, currency, shownStatus,
      stake: stake > 0 ? stake : 0,
      totalOdds: total > 1 ? total : 0,
      potentialReturn: ret > 0 ? ret : 0,
      type: isCombo ? 'combo' : 'single',
    },
    selections,
    confidence: conf,
    notes,
  };
}
