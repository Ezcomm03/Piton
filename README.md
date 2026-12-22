# Piton

Suivi personnel de plusieurs bankrolls (montantes). C'est une appli web qu'on installe sur l'écran d'accueil du téléphone.
Piton ne place jamais de pari et ne fait jamais de retrait à ta place.

## Ce que fait la v1
- Plusieurs bankrolls indépendantes : capital, objectif, bookmakers, limites et état.
- Deux modes :
  - **Full Auto (stratégie des relais)** : on rejoue tout jusqu'à ce que la cagnotte double. À ce relais, Piton dit quoi retirer : d'abord l'argent sorti de sa poche, puis la moitié du gain fait depuis le relais précédent. La mise rejouée est arrondie à l'euro. Piton estime aussi le nombre de paliers restants avant l'objectif.
  - **Manuel** : tu décides seul de tes mises et de tes retraits ; Piton suit et compte.
- Statistiques (Historique → Stats) : bénéfice net, ROI, taux de réussite, séries, plus forte baisse (drawdown), courbe du bénéfice, détail par mois, bookmaker, sport, type de pari et tranche de cote. Filtres par période, sur la date de règlement ou la date du pari.
- Export CSV pour Excel (tickets et mouvements), en plus de la sauvegarde JSON.
- Plusieurs tickets en cours dans une montante : Piton prévient et les additionne.
- Bookmakers (Bankrolls → Bookmakers) : un onglet par bookmaker avec son solde calculé (montantes et paris à côté), l'argent en jeu, les dépôts et retraits, les stats et les paris. « Mon solde réel » compare avec le solde affiché par le bookmaker et peut aligner Piton (l'écart est noté dans le journal).
- Suivi des scores (quand Piton est ouvert) : Piton retrouve les matchs des tickets en cours sur les tableaux de scores publics d'ESPN (foot, basket, hockey, tennis, rugby, NFL, MLB), affiche le score en direct et propose le résultat (1N2, double chance, vainqueur, plus/moins, les deux équipes marquent, handicap). L'utilisateur confirme toujours ; buteurs, mi-temps, prolongations et matchs reportés restent à vérifier à la main. Source non officielle : si elle change, la saisie manuelle reste disponible.
- Sauvegarde en ligne (optionnelle) : à chaque changement, les données sont chiffrées sur le téléphone (AES-GCM, clé tirée d'un code de récupération) puis envoyées au serveur Cloudflare de l'utilisateur, qui ne peut pas les lire. Le code permet de tout restaurer sur une nouvelle installation et de reprendre les notifications. Les captures restent sur le téléphone. Code perdu = sauvegarde perdue.
- Tableau de bord par montante (les autres paris ne sont pas mélangés) : palier actuel, paris joués, gagnés et perdus, total misé, total gagné, en cours, sécurisé, bilan réel, tableau des paliers passés et prévus.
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
node --test tests/engine.test.mjs tests/parser.test.mjs tests/plan.test.mjs tests/stats.test.mjs tests/books.test.mjs tests/scores.test.mjs tests/notify.test.mjs tests/backup.test.mjs   # tests
# Logo : icons/icon-1024.png (source), déclinée en 512, 192, 180 (iPhone), 96 (en-tête) et 32 (favicon).
```
Après une modification, change `VERSION` dans `sw.js` pour forcer la mise à jour du cache.
