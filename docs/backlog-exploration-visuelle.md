# Backlog : exploration visuelle

Notes de travail sur la branche locale `feat/observe-visual`. Pas destinées à une PR vers le dépôt d'origine telles quelles.

## Priorité actuelle

On reste sur le rendu des soucis potentiels : mieux détecter les défauts visuels et mieux les montrer, avec le skill `observe-visual`. Les idées ci-dessous sont gardées pour plus tard.

## Idées mises de côté (Sacha, 2026-11-26)

### Personas et parcours

`orient-to-software` trouve les cas d'usage, puis on simule des personas avec plusieurs chemins chacun. Chaque cas devient un charter.

À retenir : pas un `explore-software` par cas (avec 4 personas, 5 chemins, 4 largeurs et 6 états, on arrive à 480 sessions). `charter-exploration` classe les cas par risque et seuls les premiers reçoivent une session.

### Une capture par breakpoint et par vue

Balayer chaque vue à plusieurs largeurs, capturer, passer `visualProbes.survey()` à chaque largeur. C'est la partie automatique ; l'agent n'explore que ce qui ressort. Voir la piste 2 plus bas.

### Mock local de l'API depuis sa doc

Simuler tous les états (vide, erreur, chargement, valeurs extrêmes) pour pouvoir tous les capturer. Si la doc est en OpenAPI, Prism sert un mock depuis le fichier ; MSW le fait côté front.

Limites : le mock reflète la doc, pas le vrai back, donc il ne prouve rien sur le comportement serveur (écart de fidélité à signaler). C'est de l'instrumentation temporaire, à autoriser.

### Deux modes

- **Technique** : vrai back, vraies données ; comportement, droits, enchaînements, vraies erreurs.
- **Visuel** : back mocké ; tous les états forcés, balayage des largeurs, défauts d'affichage.

Si on les développe sur deux branches git, les deux partent de `feat/observe-visual`.

## Outils construits le 2026-11-27

Six outils, chacun avec ses tests dans `tests/`. Le mode d'emploi est dans `skills/observe-visual/references/visual-tools.md`.

| Outil | Fichier | Piste |
|-------|---------|-------|
| Rectangles dans les sondes, régions à zoomer, recadrage annoté | `visual-probes.js` (`regions()`), `crop-regions.py` | 1 |
| Harness de largeur | `width-harness.js`, `assets/width-harness.html` | 2 |
| Balayage de largeurs | `width-sweep.js` | 2 |
| Diff avant/après | `diff-captures.py` | 6 |
| Contraste depuis les pixels, focus visible, reflow à 320 px | `pixel-contrast.py`, `a11y-probes.js` | 3 |
| Horloge de session et couverture des charters | `exploratory-session-log/scripts/session-clock.py` | leçons Flashquizz |

Choix faits :

- Python et Pillow pour les outils d'image, au lieu de pixelmatch : pas de dépendance Node dans le skill.
- Les outils d'image prennent des PNG en entrée, donc ils servent avec l'onglet Chrome connecté comme avec Playwright.
- Le harness s'évalue dans un document de même origine qui n'est pas l'application (un `robots.txt`, une 404) : rien à déposer sur l'application.
- `pixel-contrast.py` répond « incertain » dès que les pixels ne permettent pas de trancher. Un « sous le seuil » peut devenir un rapport de bug.

Ce qui reste à faire sur ces outils :

- Les essayer dans l'onglet Chrome connecté. Tous les tests passent par Playwright en mode sans fenêtre.
- Identité stable d'un candidat d'une largeur à l'autre. Elle repose sur la description de l'élément : un texte qui change avec la largeur coupe un candidat en deux, des éléments identiques peuvent fusionner. Il faut un chemin DOM dans les sondes.
- `nearMissEdges` compare les boîtes deux à deux : sur 600 cartes sœurs, `survey()` a mis plus de 170 secondes. Défaut antérieur aux outils.
- `pixel-contrast.py` ne voit pas une ligne fine, de couleur proche du texte, située seulement sous les lettres.
- Quatre fichiers frôlent 800 lignes (`visual-probes.js`, `width-sweep.js`, `diff-captures.py`, `pixel-contrast.py`). Le prochain ajout demandera de les découper.
- Pas de verrou sur l'état de l'horloge si deux processus écrivent en même temps.

## Pistes d'amélioration du skill (recherche du 2026-11-26)

Les pistes 1, 2, 3 et 6 sont faites (voir ci-dessus). Restent 4, 5, 7 et 8.

Classées par valeur. Effort : S, M ou L.

1. **Capture annotée et zoom par région (S-M).** Les sondes renvoient les rectangles des candidats ; on recadre et on zoome sur chacun, mesures en texte à côté. Annoter hors de la page pour ne pas modifier le DOM. Les modèles de vision ratent les petits défauts sur une capture entière (DiffSpot, UI-Lens) et recadrer les aide (ViCrop).
2. **Balayage de largeurs façon ReDeCheck (M).** Mesurer tous les 20 à 40 px de 320 à 1440 et repérer les défauts qui n'existent que sur une plage étroite.
3. **Accessibilité mesurée (M).** Contraste sur image ou dégradé depuis les pixels, focus visible par capture avant/après tabulation, reflow à 320 px (WCAG 1.4.10).
4. **Comparaison avec la maquette (L).** API Figma pour l'arbre et le rendu, appariement avec le DOM ; diff pixel en complément seulement. Côté Penpot, seulement des serveurs MCP expérimentaux.
5. **Textes allongés et espacés (M).** Changement de langue ou espacements WCAG 1.4.12, puis comparaison des relations entre boîtes (IFix, GWALI).
6. **Avant/après dans une session (S).** Deux captures comparées par pixelmatch, zoom sur les zones changées.
7. **Vocabulaire de Galen (S).** Relations « aligné avec », « à l'intérieur de », plages en px, pour écrire les attentes tirées d'une maquette.
8. **Natif mobile (L).** Par l'arbre d'accessibilité (Maestro, Appium), sans styles calculés. Plus tard.

Sources principales : ReDeCheck https://eprints.whiterose.ac.uk/id/eprint/116991, DiffSpot https://arxiv.org/abs/2605.29615, ViCrop https://arxiv.org/abs/2502.17422, Playwright https://playwright.dev/docs/test-snapshots, API Figma https://developers.figma.com/docs/rest-api/file-endpoints.
