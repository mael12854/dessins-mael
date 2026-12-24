# Les spécimens sont dans Supabase

Depuis ce commit, les spécimens publiés et les séries sont rangés dans Supabase (table `specimens`, espace privé `specimens`).
Avant chaque build, `scripts/pull-specimens.mjs` remplace ce dossier par le contenu de Supabase.
Les dossiers ci-contre sont la copie d’origine, gardée telle quelle.

Pour revenir à GitHub : supprimer ce fichier et la ligne `source` de la table `site_settings`.
