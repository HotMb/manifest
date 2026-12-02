# Manifest — plugin local ChatGPT Desktop

Ce package expérimental sert à qualifier ARC-01 dans l'application ChatGPT Desktop. Il démarre le serveur MCP stdio M0 et inclut la vue HTML autonome de l'éditeur.

## Construction

Depuis la racine du dépôt, avec Node.js 24 et les dépendances du dépôt installées :

```powershell
npm run package:desktop-plugin
Compress-Archive -Path integrations\chatgpt-desktop\dist\package\* -DestinationPath integrations\chatgpt-desktop\dist\manifest-desktop.zip -Force
```

La seconde commande utilise PowerShell Windows (et non le shell WSL) pour créer le ZIP installable.

Le ZIP est un artefact local ignoré par Git. Il ne contient ni `node_modules`, ni clé API, ni jeton. Le serveur démarre avec `node`; les dépendances serveur et le contrat M0 sont intégrés au bundle. `PACKAGE-INFO.json` donne la version et les empreintes SHA-256 exactes du serveur et de l'interface à comparer avant et après l'import.

## Actualisation dans ChatGPT

1. Construire le paquet et exécuter `npm run smoke:desktop-plugin`.
2. Vérifier que `plugin.json` et `PACKAGE-INFO.json` portent une version strictement supérieure à la release installée.
3. Dans Plugin Creator, **mettre à jour le plugin Manifest existant** avec le nouveau ZIP. Ne pas créer un deuxième plugin du même nom.
4. Fermer l'ancienne carte Manifest, démarrer un nouveau chat ou recharger la source, puis sélectionner de nouveau Manifest.
5. Vérifier dans la sortie du smoke que `start_chatgpt_sign_in`, `get_chatgpt_auth_status`, `cancel_chatgpt_sign_in` et `disconnect_chatgpt` sont exposés.

La release OAuth actuelle est `0.2.1`. Les archives historiques `0.1.3` ne doivent plus être réimportées : plusieurs contenus différents avaient été produits sous ce même numéro, ce qui ne permettait pas à l'hôte de distinguer proprement la mise à jour.

## Portée de l'essai

- Dans une conversation Desktop, taper `@`, choisir `Manifest`, puis envoyer « Ouvre l’éditeur Manifest ». La mention seule sélectionne le plugin; le modèle doit appeler `open_designer` pour ouvrir sa vue.
- Le serveur renvoie le prototype M0 à l'outil interactif MCP Apps `ui://design/editor.html`.
- Le prototype garde son état en mémoire et n'inclut aucune clé fournisseur. Aucun appel d'inférence n'est requis pour ouvrir l'éditeur.
- Cette voie ne crée pas une commande native `/manifest`. L'éditeur possède son propre champ de description et son aperçu réactif.
- À partir du paquet 0.1.2, `open_designer` accepte `userRequest` et `assistantProposal` (1 à 6 000 caractères chacun), plus `backgroundColor` (`#RRGGBB`, par exemple `#000000`). Le modèle hôte doit envoyer explicitement ces arguments : la mention du plugin ne donne aucun accès automatique à la conversation. Une ouverture sans arguments reste compatible et ne préremplit rien.
- Le résultat réserve `_meta.launchContext` à la vue, avec un identifiant de lancement et `baseDraftVersion`. Le transport le conserve dès la notification initiale et le rejoue à l'abonnement UI ; un résultat tardif est aussi transmis. Le fond demandé est un candidat à conserver ou ignorer, jamais une modification silencieuse du Snapshot. Aucune génération ni appel fournisseur n'est lancé par le handoff.
- Le ZIP ou son enregistrement privé ne suffit pas à qualifier ARC-01 : il faut constater manuellement dans Desktop le démarrage local, l'appel d'outil et le rendu de la vue.
- Dans l’atelier ouvert, déplier « Suggestions par modèle » puis choisir « Continuer avec ChatGPT ». L’utilisateur doit ouvrir le lien dans son navigateur et accepter lui-même l’usage du forfait. À son retour, Manifest affiche les modèles autorisés. Aucune clé API n’est récupérée et aucun appel d’inférence ne part avant ce consentement.
- La session OAuth est conservée dans le coffre Windows DPAPI CurrentUser du profil local, hors du dépôt et du paquet. Les API configurées séparément restent marquées comme facturées à part et nécessitent un choix explicite ; elles ne prennent jamais automatiquement le relais du forfait ChatGPT.
- Le callback OAuth utilise un port loopback temporaire sur `127.0.0.1`. Cette autorisation locale n’est pas offerte par le transport HTTP, ni sur un hôte dépourvu du coffre sécurisé pris en charge.

Le serveur installé est un bundle stdio figé ; reconstruire les sources du dépôt ne met pas à jour la version déjà chargée. Après préparation du paquet, il faut actualiser le plugin privé existant, puis rouvrir sa vue avec la nouvelle release. Le nom de serveur MCP `manifest-m0` est actuellement commun aux builds anciens et récents : il ne permet pas d'identifier la release. La preuve de version vient de `plugin.json`, de `PACKAGE-INFO.json` et de la liste d'outils du smoke. Une session qui expose encore `open_designer` avec un schéma vide utilise l'ancien outil : ne pas prétendre lui avoir transmis les nouveaux arguments. Ne pas tuer tous les processus Node ni éditer directement le cache des plugins pour le rafraîchir.
