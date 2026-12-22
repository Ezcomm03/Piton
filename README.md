# CLIMB

Suivi personnel de plusieurs bankrolls (montantes). C'est une appli web qu'on installe sur l'écran d'accueil du téléphone.
CLIMB ne place jamais de pari et ne fait jamais de retrait à ta place.

## Ce que fait la v1
- Plusieurs bankrolls indépendantes : capital, objectif, mode Full Auto / Semi-Auto, bookmakers, limites, règles de retrait et état.
- Scanner de captures : lecture **sur le téléphone** (Tesseract.js). Les champs incertains sont surlignés et il y a toujours une confirmation avant d'enregistrer.
- Détection des doublons (même image, même référence ou mêmes caractéristiques), des images sans rapport et des captures de résultat.
- Comptabilité tenue par un journal de transactions : dépôt, mise, règlement, retrait, transfert, correction. Rien n'est effacé, chaque correction passe par une écriture inverse.
- Palier, progression vers l'objectif (calculée sur les sommes réellement retirées), suggestions et simulations de retrait.
- Signaux de risque VERT / BLEU / ORANGE / ROUGE selon les limites que tu as fixées.
- Historique filtrable, journal des modifications, export et import d'une sauvegarde JSON.
- Fonctionne hors ligne une fois installée.

## Pas encore dans la v1
Suivi automatique des scores, règlement automatique et notifications push. Ces fonctions demandent un serveur et une API sportive. Pour l'instant, tu indiques le résultat affiché par le bookmaker.

## Les données
Tout reste dans le navigateur du téléphone (IndexedDB). Le dépôt GitHub ne contient que le code, aucune donnée.
Pense à exporter une sauvegarde de temps en temps (Réglages → Exporter).

## Mise en ligne (GitHub Pages)
1. Pousse ce dossier dans un dépôt GitHub.
2. Va dans Settings → Pages → Source : « Deploy from a branch », branche `main`, dossier `/ (root)`.
3. Ouvre `https://<ton-compte>.github.io/<dépôt>/` dans Safari, puis Partager → **Sur l'écran d'accueil**.

## Développement
```
node --test tests/engine.test.mjs tests/parser.test.mjs   # tests du moteur et du lecteur
node tools/make-icons.mjs                                 # régénère les icônes
```
Après une modification, change `VERSION` dans `sw.js` pour forcer la mise à jour du cache.
