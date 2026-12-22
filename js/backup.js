// Piton — sauvegarde en ligne chiffrée.
// Le code de récupération ne quitte jamais le téléphone : on en tire une clé de chiffrement (AES-GCM),
// un identifiant de sauvegarde et le jeton du serveur. Le serveur ne reçoit qu'un bloc illisible.

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'; // base32 de Crockford (sans I, L, O, U)
const enc = new TextEncoder();
const dec = new TextDecoder();
const b64 = (buf) => { let s = ''; for (const b of new Uint8Array(buf)) s += String.fromCharCode(b); return btoa(s); };
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const b64u = (buf) => b64(buf).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/** Nouveau code : 5 groupes de 4 caractères (100 bits), ex. « 7KQ2-M9XA-… ». */
export function newCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(20));
  const chars = [...bytes].map((b) => ALPHABET[b & 31]).join('');
  return chars.match(/.{4}/g).join('-');
}

/** Code tapé à la main → forme normale (majuscules, sans espaces ; O→0, I/L→1). Null si invalide. */
export function normCode(input) {
  const s = String(input || '').toUpperCase().replace(/[\s\-_.]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  if (s.length !== 20 || [...s].some((c) => !ALPHABET.includes(c))) return null;
  return s.match(/.{4}/g).join('-');
}

const cache = new Map();
/** Clés tirées du code (lent exprès : rend les essais au hasard très coûteux). */
export async function deriveKeys(code, iterations = 150000) {
  const k = `${code}|${iterations}`;
  if (cache.has(k)) return cache.get(k);
  const base = await crypto.subtle.importKey('raw', enc.encode(code), 'PBKDF2', false, ['deriveBits']);
  const bits = new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode('piton-sauvegarde-v1'), iterations }, base, 96 * 8));
  const keys = {
    aes: await crypto.subtle.importKey('raw', bits.slice(0, 32), 'AES-GCM', false, ['encrypt', 'decrypt']),
    id: hex(bits.slice(32, 64)),
    token: b64u(bits.slice(64, 96)),
  };
  cache.set(k, keys);
  return keys;
}

async function gzip(bytes, mode) {
  if (typeof CompressionStream === 'undefined') return null;
  const stream = new Blob([bytes]).stream().pipeThrough(mode === 'c' ? new CompressionStream('gzip') : new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Données → bloc chiffré { v, z, iv, data }. */
export async function seal(obj, keys) {
  let bytes = enc.encode(JSON.stringify(obj));
  const z = await gzip(bytes, 'c');
  if (z) bytes = z;
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, keys.aes, bytes);
  return { v: 1, z: !!z, iv: b64(iv), data: b64(data) };
}

/** Bloc chiffré → données. Lève une erreur si le code n'est pas le bon. */
export async function open(blob, keys) {
  let bytes;
  try { bytes = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(blob.iv) }, keys.aes, unb64(blob.data))); } catch { throw new Error('Code incorrect'); }
  if (blob.z) bytes = await gzip(bytes, 'd');
  return JSON.parse(dec.decode(bytes));
}

/** Ce qui part dans la sauvegarde : tout sauf le code lui-même et ce qui est propre à ce téléphone. */
export function backupPayload(state) {
  const { backupCode: _c, pushToken: _t, pushOn: _p, ...settings } = state.settings || {};
  return { app: 'Piton', savedAt: new Date().toISOString(), state: { ...state, settings } };
}
