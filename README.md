# Spécimens

*Observations dessinées d’humains en milieu naturel.*
Blog BD, pensé d’abord pour le téléphone. Site statique fait avec [Astro](https://astro.build) : les pages sont construites à l’avance, sans comptes ni analytics. Les spécimens sont rangés dans Supabase (voir « Passer à Supabase ») ; seules les routes `/api/…` tournent sur le serveur.

## Ajouter un spécimen

### Depuis le téléphone : `/admin`

Aller sur `https://dessins-mael.vercel.app/admin`, entrer le code d’accès, puis « + Nouveau spécimen ». On peut aussi modifier ou retirer un spécimen existant. Les images sont réduites dans le navigateur avant l’envoi. Chaque enregistrement va dans Supabase, puis le site est reconstruit en une minute environ (avant le passage à Supabase : un commit dans ce dépôt).

Variables d’environnement Vercel nécessaires :

| Variable | Rôle |
| --- | --- |
| `ADMIN_PASSWORD` | code d’accès de `/admin` |
| `GITHUB_TOKEN` | jeton GitHub *fine-grained*, limité à ce dépôt, permission **Contents : Read and write** |
| `BLOB_READ_WRITE_TOKEN` | (facultatif, ajoutée par Vercel en reliant un espace Blob **privé** au projet) : envoi des grandes images |
| `GITHUB_REPO` | facultatif, `mael12854/dessins-mael` par défaut |
| `GITHUB_BRANCH` | facultatif, `main` par défaut |
| `VERCEL_DEPLOY_HOOK_URL` | adresse d’un *Deploy Hook* Vercel (branche `main`, « Sensitive ») : reconstruit le site après chaque enregistrement dans Supabase |

Les séries (nom, ordre, fiche espèce ou non) se gèrent dans l’admin, bouton « Séries ». Elles sont stockées dans Supabase (`site_settings`), recopiées dans `src/data/series.json` au build.

### Passer à Supabase

Une seule fois. Les spécimens quittent les commits GitHub pour Supabase : table `specimens` (une ligne par spécimen, en-tête en JSON), espace privé `specimens` (images d’origine), réglages dans `site_settings` (`source`, `series`).

1. Vercel → projet → Settings → Git → **Deploy Hooks** : créer un hook (nom `supabase`, branche `main`) et copier son adresse.
2. Settings → Environment Variables : ajouter `VERCEL_DEPLOY_HOOK_URL` avec cette adresse (Production, « Sensitive »), puis redéployer.
3. Dans `/admin`, bouton « Recopier et passer à Supabase ». Chaque spécimen est recopié (images comprises), puis un dernier commit dépose `specimens/SUPABASE.md`.

Ensuite, avant chaque build, `scripts/pull-specimens.mjs` remplace `specimens/` et `src/data/series.json` par le contenu de Supabase. Si Supabase ne répond pas, le build s’arrête et le site en ligne reste tel quel. En local ou en prévisualisation sans clé secrète, le site se construit avec la copie d’origine du dépôt. Les images envoyées par l’admin passent par `_tmp/` (effacé après un jour s’il reste quelque chose), puis sont rangées avec un nom unique (`planche-…`).

Revenir à GitHub : supprimer `specimens/SUPABASE.md` et la ligne `source` de `site_settings`. Attention : les spécimens ajoutés ou modifiés depuis le passage ne sont que dans Supabase.

Projet Supabase gratuit : il se met en pause après une semaine sans aucune visite des routes Supabase ; le relancer depuis le tableau de bord Supabase si un build échoue pour cette raison.

Après un changement de variable, redéployer le site (Vercel → Deployments → Redeploy).

### Spécimens Studio : `/admin/studio`

Éditeur de planches intégré à l'admin (même code d'accès). On importe un dessin, ou on part d'une **feuille blanche** (A4 portrait, A4 paysage, carré) pour dessiner directement au **Stylo** (souris, doigt ou stylet). Ensuite on peut ajouter des textes, des bulles (ovale, carrée, pensée, avec queue orientable) et des flèches d'annotation, ou passer un **gros feutre** (couleur du papier par défaut) pour cacher l'écriture à la main avant de retaper le texte dans l'une des polices du site (Atkinson Hyperlegible, Courier Prime) ou des écritures à la main : « Mon écriture (Maël) », police tirée de l'écriture de Maël (voir `scripts/police-mael`), Gochi Hand (par défaut pour les textes et les bulles, en minuscules) et Caveat Brush (outil « Étiquette », en capitales, pour les noms et objets). Le Studio propose aussi le zoom, le déplacement, la comparaison original / nettoyé, les calques et annuler / rétablir. Il marche à la souris comme au doigt.

- **Fichier original intact** : le nettoyage du fond (le même que celui de l'admin, `src/lib/clean-paper.ts`) et les textes ne sont appliqués qu'à l'image finale.
- **Brouillons** : enregistrés automatiquement dans le navigateur (IndexedDB), avec le fichier original, et retrouvés après un rechargement. Ils restent sur l'appareil utilisé : le dépôt étant public, ils ne sont pas envoyés sur GitHub.
- **Export** : « PNG » télécharge l'image finale à la taille exacte du dessin.
- **Publication** : « Publier… » montre l'aperçu, puis ouvre le formulaire de l'admin avec l'image (nouveau spécimen, ou planche / dessin de fiche d'un spécimen existant). Rien n'est publié avant « Enregistrer ». L'image part en PNG sans perte si elle tient dans la limite d'envoi de Vercel (~3 Mo) ; sinon en JPEG haute qualité, puis réduite si besoin (le message l'indique).
- Depuis la fiche d'un spécimen dans l'admin, « Retoucher dans le Studio » rouvre le dessin publié.
- **Dessins à plusieurs pages** : importer un PDF (ou plusieurs images d'un coup) crée un dessin à pages, une page par page du PDF (rendue à 300 ppp, 30 pages au maximum). La barre en haut du dessin passe d'une page à l'autre, ajoute des pages (« + page ») ou en retire. « Publier… » envoie toutes les pages : la page 1 devient la planche, les suivantes `page-2`, `page-3`… du spécimen, affichées à la suite sur le site. Dans l'admin, la rubrique « Pages suivantes » permet aussi d'en ajouter, d'en retirer ou de les réordonner. Plusieurs images et PDF peuvent être choisis ensemble (dans le Studio comme dans l'admin, pour « Choisir le scan » ou « + Ajouter des pages ») : ils sont rangés dans l'ordre des noms de fichiers (`page-2` avant `page-10`). Le nettoyage du fond vaut pour toutes les pages : dans le Studio, « Fond : Nettoyé / Original » change toutes les pages du dessin ; dans l'admin, la case « Nettoyer le fond » (cochée par défaut) refait toutes les images choisies. Le menu « Qualité publiée sur le site » propose « Bonne » (pleine taille) ou « Allégée » (1600 px au plus grand côté, JPEG 80 % : un peu en dessous, deux fois plus léger) ; en allégée, mettre les liens Flickr pour que les lecteurs voient la pleine qualité. Le même choix est proposé dans le Studio, dans la fenêtre « Publier… » (avec la taille obtenue) ; il est retenu d'une fois sur l'autre et s'applique aux nouvelles images envoyées (planche, pages, dessin de l'espèce ; pas la signature).
- **Grandes images (Vercel Blob)** : sans espace Blob, chaque image envoyée doit tenir dans ≈ 3 Mo (limite de 4,5 Mo d'une requête Vercel) : JPEG, réduit si besoin. Avec un espace Blob **privé** relié au projet, le navigateur y dépose l'image directement (jusqu'à 40 Mo), le serveur la range dans GitHub puis l'efface de Blob : le Studio publie alors des PNG sans perte en pleine taille, l'admin des scans en 3508 px. Les envois abandonnés sont effacés après un jour. Rien n'est stocké durablement dans Blob : les images publiées restent dans GitHub.
- **Liens Flickr** : dans l'admin, chaque image (planche, chaque page suivante, dessin de la fiche espèce) a un champ « Lien Flickr » facultatif (`flickr.com/…` ou `flic.kr/…`, avec ou sans `https://`). Sur le site, un lien « voir en grand sur Flickr » apparaît sous l'image.

Raccourcis : V sélection, S stylo, F feutre, T texte, E étiquette, B bulle, R bulle carrée, P pensée, A flèche, Suppr, Ctrl+Z / Ctrl+Maj+Z, Ctrl+D dupliquer, flèches pour déplacer, + / − / 0 / 1 pour le zoom, Entrée pour modifier le texte. Ils sont désactivés pendant la saisie.

### À la main

(Avant le passage à Supabase, ou pour la copie d’origine.) Chaque spécimen est un dossier dans `specimens/`, avec un fichier `index.md` et ses images à côté :

```
specimens/
  009-la-dormeuse-de-terminus/
    index.md
    planche.jpg      ← le scan (A4 portrait, 1800px ou plus de haut)
    espece.jpg       ← dessin de la fiche espèce (4/3), optionnel
    signature.png    ← signature de cette planche, optionnelle
```

`index.md` :

```yaml
---
n: 9                       # numéro du spécimen (unique)
series: metro              # identifiant d'une série de src/data/series.json
tech: feutre               # feutre | numerique | mixte → légende sous la planche
title: "La Dormeuse de terminus"
latin: "Somnolenta terminalis"
date: "02.11.2026"         # JJ.MM.AAAA
lieu: "rame"               # lieu générique, jamais d'adresse
image: ./planche.jpg
texte: "Quelques mots affichés sous la planche.\nUn retour à la ligne = un nouveau paragraphe."
alt: "Une femme endormie contre la vitre, sac serré contre elle."   # facultatif, lu par les lecteurs d'écran (non affiché)
signature: ./signature.png
# pending: true            # affiche l'étiquette « en cours d'observation » au lieu de la planche
fiche:                     # série métro uniquement
  image: ./espece.jpg
  alt: "La dormeuse, de profil."
  habitat: "…"
  cri: "…"
  rush: "…"
  crush: "…"
  annotations:             # 4 max, position en % du dessin (x de gauche à droite, y de haut en bas)
    - { text: "bouche entrouverte", x: 94, y: 14 }
    - { text: "réveil au terminus", x: 6, y: 88 }
---
```

Sans `image`, la planche s’affiche comme un emplacement hachuré. Sans aucun spécimen, l’accueil affiche « Spécimen n°1 — en cours d’observation ». Les images sont converties en WebP (600, 1200 et 1800px) au moment du build.


Autoportrait et signature de la page « à propos » : déposer `src/assets/autoportrait.jpg` (carré) et `src/assets/signature.png`.

## Lecteurs (Supabase)

Projet Supabase « specimens » (région Paris). Le navigateur ne parle jamais directement à Supabase : tout passe par les routes du site.

- **« J'aime »** (`/api/reactions`) : un par appareil (identifiant aléatoire tiré par le navigateur, aucune donnée personnelle), sous le texte de chaque spécimen. Table `reactions` fermée ; seules les fonctions `react` et `reaction_count` sont ouvertes à la clé publique (`SUPABASE_PUBLISHABLE_KEY`).
- **Courrier des lecteurs** (page `/courrier`, `/api/courrier`) : un prénom facultatif, une lettre, une photo facultative (réduite à 1600 px dans le navigateur, 4 Mo max, vraie image vérifiée). Rien n'est affiché avant « Publier » dans l'admin (bouton « Courrier »). Table `courrier` et espace privé `courrier` (photos lues par liens temporaires), accessibles seulement avec la clé secrète `SUPABASE_SECRET_KEY` côté serveur. Anti-robots : champ piège, envoi trop rapide refusé, 30 lettres au plus par 10 minutes ; aucune adresse e-mail ni IP gardée.

- **Brouillons synchronisés** (Studio, `/api/studio-sync`) : brouillons, originaux et images posées retrouvés sur tous tes appareils (admin seulement, code vérifié à chaque échange). Le plus récent gagne ; le brouillon ouvert n'est jamais remplacé pendant qu'on le retouche ; les suppressions suivent. Tables `studio_drafts`, `studio_assets`, espace privé `studio` (les fichiers y vont directement du navigateur par des adresses d'envoi signées).

Variables Vercel : `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY` (publique), `SUPABASE_SECRET_KEY` (secrète, « Sensitive »).

## Lancer en local

```sh
npm install
npm run dev      # http://localhost:4321
npm run build    # site statique dans dist/
```

## Mise en ligne

Sur Vercel : importer ce dépôt, Vercel détecte Astro tout seul. Chaque push sur `main` republie le site.

Référencement : le site est public et indexable par Google. `robots.txt` autorise tout et pointe vers le sitemap (`/sitemap-index.xml`, généré au build). Chaque page a une description et une URL canonique. Si l'adresse du site change (nom de domaine perso), modifier `site` dans `astro.config.mjs` et la ligne `Sitemap:` de `public/robots.txt`.

Aucun traceur, polices auto-hébergées (aucun appel à Google Fonts).

## Design

Les maquettes et le guide de marque viennent de Claude Design (`Spécimens design system`). Tokens dans `src/styles/tokens.css`. Polices : Shantell Sans (lettrage provisoire en attendant le lettrage de l’auteur), Atkinson Hyperlegible, Courier Prime.
