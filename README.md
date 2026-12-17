# claude-code-proxy

API locale compatible OpenAI qui expose Claude Code (installé dans WSL2) à un agent IA tournant sous Windows.

## Lancer avec Docker Compose (recommandé)
Prérequis dans WSL2 : Docker + Claude Code déjà connecté sur l'hôte WSL (`claude` → `/login`, crée `~/.claude` et `~/.claude.json`).
```bash
cp .env.example .env      # puis éditer API_KEY
touch ~/.claude.json      # si le fichier n'existe pas encore
docker compose up -d --build
docker compose logs -f
```
Le serveur écoute sur `127.0.0.1:8082` (WSL2 → joignable depuis Windows via `localhost`). Variables `.env` : `API_KEY`, `PORT`, `CLAUDE_TOOLS`, `MODEL`, `WORKSPACE` (dossier monté sur `/workspace`), `ANTHROPIC_API_KEY` (alternative à la session `~/.claude`).
### Erreur « Not logged in · Please run /login »
La CLI dans le conteneur n'est pas authentifiée. Solution la plus fiable :
```bash
claude setup-token        # dans WSL2, génère un token longue durée
# coller le token dans .env : CLAUDE_CODE_OAUTH_TOKEN=...
docker compose up -d
```
(ou `ANTHROPIC_API_KEY` avec une clé API). Sinon, vérifier que `ls ~/.claude/.credentials.json` existe dans WSL2 et que `docker compose exec claude-proxy claude -p "salut"` répond.

Les identifiants `~/.claude` sont montés en lecture/écriture pour que le token se rafraîchisse. Arrêt : `docker compose down`.

## Lancer sans Docker
### Prérequis (dans WSL2)
- Node 18+ et Claude Code installé et connecté (`claude` fonctionne, `claude -p "salut"` répond).

```bash
API_KEY=mon-secret node server.js
```

Variables : `PORT` (8082), `HOST` (127.0.0.1), `API_KEY` (auth Bearer, vide = aucune), `CLAUDE_CWD` (dossier de travail),
`CLAUDE_TOOLS` (vide = chat sans outils ; `Read,Edit,Bash` ; `default` = tous les outils), `MODEL` (défaut `sonnet`).

## Côté Windows
WSL2 redirige `localhost` vers Windows par défaut. L'agent se configure avec :
- Base URL : `http://localhost:8082/v1`
- API key : la valeur de `API_KEY` (ou n'importe quoi si non définie)
- Modèle : `sonnet` (seul modèle exposé ; le champ `model` envoyé est ignoré et tout est servi par Sonnet)

Test (PowerShell) :
```powershell
curl http://localhost:8082/v1/chat/completions -H "Content-Type: application/json" -H "Authorization: Bearer mon-secret" -d '{\"model\":\"sonnet\",\"messages\":[{\"role\":\"user\",\"content\":\"Bonjour\"}]}'
```

Si `localhost` ne passe pas : lancer avec `HOST=0.0.0.0`, récupérer l'IP WSL (`hostname -I`) et utiliser `http://<ip>:8082/v1`
(ou `networkingMode=mirrored` dans `%UserProfile%\.wslconfig`). Ne jamais exposer sans `API_KEY` hors de la machine.

## Tool-calling (agents)
Le champ OpenAI `tools` est supporté : les outils fournis par le client (ex. un agent Nod/n8n) sont décrits à Claude, qui répond par des `tool_calls` standard ; les messages `tool` renvoyés ensuite sont réinjectés dans la conversation. Ce sont les outils **du client** qui s'exécutent, pas ceux de Claude Code. Avec des outils, la réponse est renvoyée en un seul bloc (pas de streaming token par token).

## Limites
Pas d'images. Chaque requête lance un process `claude -p` sans état ; l'historique est renvoyé dans le prompt. Les logs (`docker compose logs -f`) affichent chaque requête et son résultat.
