// CLIMB — OCR sur l'appareil (Tesseract.js). L'image n'est envoyée à aucun serveur :
// seul le moteur et le dictionnaire (fra+eng) sont téléchargés une fois puis mis en cache.
const TESS_URL = 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js';

let _worker;
let _loading;

function loadScript(src) {
  return new Promise((resolve, reject) => {
    if (window.Tesseract) return resolve();
    const s = document.createElement('script');
    s.src = src; s.async = true; s.crossOrigin = 'anonymous';
    s.onload = resolve; s.onerror = () => reject(new Error('Impossible de charger le moteur OCR (connexion requise la première fois).'));
    document.head.appendChild(s);
  });
}

async function getWorker(onProgress) {
  if (_worker) return _worker;
  if (!_loading) {
    _loading = (async () => {
      await loadScript(TESS_URL);
      _worker = await window.Tesseract.createWorker('fra+eng', 1, {
        logger: (m) => onProgress?.(m),
      });
      return _worker;
    })().catch((e) => { _loading = null; throw e; });
  }
  return _loading;
}

/** Agrandit les petites captures et passe en niveaux de gris contrastés : meilleure lecture. */
async function prepare(blob) {
  const bmp = await createImageBitmap(blob);
  const scale = bmp.width < 1000 ? 2 : 1;
  const c = document.createElement('canvas');
  c.width = bmp.width * scale; c.height = bmp.height * scale;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bmp, 0, 0, c.width, c.height);
  const img = ctx.getImageData(0, 0, c.width, c.height);
  const d = img.data;
  // Détection fond sombre (applis bookmaker en mode sombre) -> inversion
  let sum = 0; for (let i = 0; i < d.length; i += 400) sum += d[i] + d[i + 1] + d[i + 2];
  const dark = sum / (d.length / 400) / 3 < 110;
  for (let i = 0; i < d.length; i += 4) {
    let g = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    if (dark) g = 255 - g;
    d[i] = d[i + 1] = d[i + 2] = g;
  }
  ctx.putImageData(img, 0, 0);
  return c;
}

export async function recognize(blob, onProgress) {
  const worker = await getWorker((m) => {
    if (m.status === 'recognizing text') onProgress?.(`Lecture du ticket… ${Math.round(m.progress * 100)} %`);
    else onProgress?.('Préparation du lecteur (1re fois seulement)…');
  });
  onProgress?.('Lecture du ticket…');
  const canvas = await prepare(blob);
  const { data } = await worker.recognize(canvas);
  return { text: data.text || '', confidence: data.confidence || 0 };
}
