# claude-code-proxy

API locale compatible OpenAI qui expose Claude Code (installé dans WSL2) à un agent IA tournant sous Windows.

## Prérequis (dans WSL2)
- Node 18+ et Claude Code installé et connecté (`claude` fonctionne, `claude -p "salut"` répond).

## Lancer
```bash
API_KEY=mon-secret node server.js
```

Variables : `PORT` (8082), `HOST` (127.0.0.1), `API_KEY` (auth Bearer, vide = aucune), `CLAUDE_CWD` (dossier de travail),
`CLAUDE_TOOLS` (vide = chat sans outils ; `Read,Edit,Bash` ; `default` = tous les outils), `DEFAULT_MODEL`, `MODELS`.

## Côté Windows
WSL2 redirige `localhost` vers Windows par défaut. L'agent se configure avec :
- Base URL : `http://localhost:8082/v1`
- API key : la valeur de `API_KEY` (ou n'importe quoi si non définie)
- Modèle : `sonnet`, `opus` ou `haiku`

Test (PowerShell) :
```powershell
curl http://localhost:8082/v1/chat/completions -H "Content-Type: application/json" -H "Authorization: Bearer mon-secret" -d '{\"model\":\"sonnet\",\"messages\":[{\"role\":\"user\",\"content\":\"Bonjour\"}]}'
```

Si `localhost` ne passe pas : lancer avec `HOST=0.0.0.0`, récupérer l'IP WSL (`hostname -I`) et utiliser `http://<ip>:8082/v1`
(ou `networkingMode=mirrored` dans `%UserProfile%\.wslconfig`). Ne jamais exposer sans `API_KEY` hors de la machine.

## Limites
Texte uniquement (pas de tool-calling OpenAI ni d'images). Chaque requête lance un process `claude -p` sans état ; l'historique est renvoyé dans le prompt.
