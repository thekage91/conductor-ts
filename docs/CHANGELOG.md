# Conductor TypeScript — Development Log

## Sessione corrente

### Cosa è stato implementato

#### Core backend (tutti i moduli)

| Modulo | Descrizione |
|--------|-------------|
| `src/types.ts` | Tutti i tipi di dominio: `Issue`, `Cycle`, `WorkflowDefinition`, `ServiceConfig`, `OrchestratorState`, `RunningEntry`, `RetryEntry`, `LiveSession`, enum `RunAttemptPhase`, enum `AgentRunnerEvent`, monade `Result<T,E>` |
| `src/config.ts` | Parsing YAML front matter → `ServiceConfig`, risoluzione variabili `$VAR_NAME`, espansione `~/`, defaults per tutti i campi, `validateStartupConfig`, `validatePerTickConfig` |
| `src/workflow-loader.ts` | Loader asincrono di `WORKFLOW.md`, parser sincrono con separazione front matter / prompt body, watcher `chokidar` con debounce 200ms per hot reload |
| `src/linear-client.ts` | Client GraphQL Linear con le 4 operazioni richieste dalla spec: `resolveActiveCycle`, `fetchCandidateIssues` (dual-scoped: ciclo + progetto), `fetchIssueStatesByIds` (riconciliazione), `fetchIssuesByStates` (cleanup startup). Paginazione da 50, timeout 30s, error mapping tipizzato |
| `src/workspace-manager.ts` | Creazione workspace per-issue con chiave sanitizzata, hook lifecycle (`after_create`, `before_run`, `after_run`, `before_remove`), protezione path traversal, cleanup workspace |
| `src/agent-runner.ts` | Client JSON-RPC per codex app-server su stdio con **supporto multi-turn** (N turn per sessione, stesso `threadId`), callback `onTurnCompleted`, dynamic request IDs, timeout separati per startup/turn, auto-risposta a `turn/inputRequired`, auto-approvazione `tool/approvalRequired` |
| `src/orchestrator.ts` | Loop di polling con risoluzione ciclo attivo, dispatch dual-scoped, gestione concorrenza globale e per-stato, retry queue con backoff esponenziale, riconciliazione (stall, project membership, cycle membership, tracker state), cycle rollover, shutdown graceful |
| `src/server.ts` | Server Fastify con `GET /api/v1/state`, `GET /api/v1/:identifier`, `POST /api/v1/refresh`, SSE `/api/v1/events` (state snapshot), SSE `/api/v1/logs` (log stream), serving dashboard statico con fallback SPA |
| `src/index.ts` | Entry point CLI con `--workflow`, `--port`, `--log-level`, pino multi-stream (stdout + `LogBuffer`), hot reload WORKFLOW.md, shutdown graceful su SIGINT/SIGTERM |

#### Dashboard React (Vite)

| Componente | Descrizione |
|------------|-------------|
| `StatusHeader` | Project slug, ciclo attivo (numero, nome, date), contatori running/retrying, token totali, runtime agenti, pulsante refresh |
| `TaskBoard` | Card per ogni agente running (identifier, stato, **phase**, session ID, turn count, last event, token in/out/total, started/last activity, last message snippet) e card retry queue (identifier, attempt, due time, errore) |
| `LogViewer` | Log SSE in tempo reale con filtro per livello, ricerca testo, auto-scroll, colori per livello |
| `api.ts` | Tipi TypeScript sincronizzati con il backend, `fetchState`, `subscribeEvents` (SSE), `subscribeLogs` (SSE), `triggerRefresh` |

#### Bug fix applicati

- **Listener leak SSE** (`server.ts`): `orchestrator.on("stateChanged", cb)` restituisce `this` (l'emitter), non una funzione di rimozione. Corretto salvando il callback e usando `removeListener` nel handler `close`
- **`project_slug` undefined** (`linear-client.ts`): variabile di scope `projectSlug` referenziata come `project_slug` in `fetchIssuesByStates`
- **`issue_identifier` non renderable** (`LogViewer.tsx`): `unknown` non assegnabile a `ReactNode` — corretto con `String()`

#### Feature: supporto multi-turn

La spec (§16.6) richiede che ogni *attempt* dell'agente esegua potenzialmente N turn nella stessa sessione codex (stesso processo, stesso `threadId`). L'implementazione precedente eseguiva un solo turn poi schedulava un retry.

Modifiche:
- `agent-runner.ts` accetta `maxTurns`, `approvalPolicy`, `sandboxPolicy`, `onTurnCompleted`
- Dopo ogni `turn/completed`, chiama `onTurnCompleted(turnNumber)` → `{ continue, nextPrompt }`
- Se `continue: true`, invia un nuovo `turn/start` con lo stesso `threadId` e il prompt aggiornato
- `orchestrator.ts` implementa `onTurnCompleted` che verifica stato issue, project membership e cycle membership tra un turn e l'altro
- Nuovo evento `AgentRunnerEvent.TurnStarted` per aggiornare `turn_id`/`session_id` senza azzerare i contatori token

#### Config usata correttamente

`codex.approval_policy`, `codex.thread_sandbox`, `codex.turn_sandbox_policy` ora passati dall'orchestratore all'agent-runner (prima hardcoded a `"auto"` / `"none"`).

#### Osservabilità

`phase` (es. `StreamingTurn`, `BuildingPrompt`) ora incluso nel payload `/api/v1/state` e nel dashboard con colori per fase.

#### Test suite (115 test, 0 fallimenti)

```
npm test
```

| File | N. test | Cosa copre |
|------|---------|------------|
| `src/test/workflow-loader.test.ts` | 14 | `parseWorkflow` (front matter, body, errori YAML), `loadWorkflow` (file assente, file valido, YAML invalido) |
| `src/test/config.test.ts` | 38 | `parseConfig` defaults, valori espliciti, risoluzione `$VAR`, espansione `~`, `validateStartupConfig`, `validatePerTickConfig` |
| `src/test/workspace-manager.test.ts` | 15 | `sanitizeWorkspaceKey`, `computeWorkspacePath` (path traversal), `WorkspaceManager` (create, reuse, clean, hooks) |
| `src/test/linear-client.test.ts` | 30 | `resolveActiveCycle`, `fetchCandidateIssues` (normalizzazione, paginazione, blockers, labels), `fetchIssueStatesByIds`, `fetchIssuesByStates`, error mapping |
| `src/test/orchestrator-helpers.test.ts` | 18 | `sortIssuesForDispatch` (priority, created_at, identifier, null handling), `computeRetryDelay` (backoff, cap, monotonicità) |

---

## Task mancanti (conformance alla spec)

Elementi richiesti dalla spec non ancora implementati o incompleti.

### Priorità alta

- **`require_cycle: false` fallback** — La spec §5.3.1 dice che quando `require_cycle` è `false` il servizio deve fare il fetch di tutte le issue del team in stati attivi (senza filtro ciclo). Attualmente il dispatch viene saltato se non c'è un ciclo attivo, indipendentemente dal valore di `require_cycle`

- **Validazione per-tick completa** — §6.3 richiede di verificare su ogni tick che il team esista in Linear e che il progetto esista (con cache dopo il primo successo). L'orchestratore fa solo il check locale dei campi config, non chiama Linear per verificare l'esistenza

- **`agent.max_turns` nella sessione vs nel retry** — Il comportamento attuale è: ogni attempt esegue fino a `max_turns` turn, poi esce normalmente e schedula un continuation retry (attempt 1, delay 1s). Questo crea un loop potenzialmente infinito finché l'issue è attiva. Serve un limite al numero totale di attempt per issue o una logica di terminazione basata sullo stato dell'issue post-turn

- **Template prompt: variabili `turn_number` / `max_turns`** — §16.6 passa `turn_number` e `max_turns` al template. Attualmente non inclusi nel context LiquidJS

### Priorità media

- **`linear_graphql` tool extension** (§10.5) — Extension opzionale che espone uno strumento `linear_graphql` all'agente codex per eseguire query GraphQL raw contro Linear usando le credenziali di Conductor. Utile per aggiornare stato ticket, aggiungere commenti, ecc.

- **`GET /api/v1/health`** — Endpoint di health check standard (status del servizio, uptime, ciclo attivo, contatori). Non richiesto dalla spec ma utile operativamente

- **Metriche aggregate `codex_rate_limits` nel dashboard** — Oggetto `rate_limits` è incluso nel payload API ma non mostrato nel dashboard

- **Phase `TimedOut` e `Stalled`** — I valori dell'enum esistono ma lo stall detection imposta `Failed` invece di `Stalled` prima di fare il retry. La transizione verso `TimedOut` non è usata

### Priorità bassa

- **Persistenza retry queue al restart** — §18.2 lo indica come TODO. Al restart tutti i retry timer vengono persi; il servizio ricomincia da zero (comportamento documentato ma migliorabile)

- **HTTP endpoint `POST /api/v1/refresh` con body** — Attualmente accetta qualsiasi body. Potrebbe accettare `{ issue_identifier }` per forzare il re-dispatch di una issue specifica

---

## Sviluppi futuri

### Stabilità e operatività

- **Circuit breaker per Linear API** — Dopo N errori consecutivi, smettere di interrogare Linear per un periodo e riprendere con backoff. Evita di sovraccaricare Linear in caso di problemi di rete o rate limit
- **Metriche Prometheus** — Endpoint `/metrics` con contatori `conductor_agents_running`, `conductor_retries_total`, `conductor_tokens_total`, `conductor_cycle_rollovers_total`
- **Distributed tracing** — Aggiunta di `trace_id` nei log per correlare eventi di uno stesso issue/sessione attraverso le fasi (dispatch → workspace → agent → reconciliation)
- **Alerting** — Hook configurabile su eventi critici (stall, errori ripetuti, cycle rollover) verso Slack/webhook

### Estensioni architetturali

- **Multi-team support** — §18.2 TODO. Supportare più `team_key` con risoluzione ciclo indipendente per ciascuno, ognuno con il proprio progetto e pool di agenti
- **Multi-project support** — §18.2 TODO. Più `project_slug` con isolamento per-progetto e dispatch separato
- **Pluggable tracker adapters** — §18.2 TODO. Astrarre il `LinearClient` dietro un'interfaccia `IssueTracker` per supportare GitHub Issues, Jira, ecc.
- **SSH worker extension** — §Appendix C. Eseguire gli agenti su macchine remote via SSH anziché localmente

### Developer experience

- **`npm run test:watch`** — Già definito nello script, basato su `--watch` flag di `node:test`. Utile durante lo sviluppo
- **Integration test profile** — §17.8 raccomanda test con credenziali Linear reali. Script separato `npm run test:integration` con `LINEAR_API_KEY` e team/progetto di staging
- **Docker image** — `Dockerfile` + `docker-compose.yml` per deploy containerizzato con variabili d'ambiente e volume per workspaces
- **GitHub Actions CI** — Workflow per lint + test su ogni PR, build dashboard, pubblicazione immagine Docker
- **`WORKFLOW.md` schema validation** — Validazione JSON Schema del front matter con errori user-friendly invece di accettare silenziosamente chiavi sconosciute

### Dashboard

- **Cancellazione agente dalla UI** — Pulsante per terminare un agente in esecuzione (chiama un endpoint `DELETE /api/v1/:identifier`)
- **Dettaglio issue** — Click su una card per vedere log completi, workspace path, tutti gli eventi della sessione, diffs prodotti
- **Storico sessioni** — Lista degli attempt completati per issue con timestamp, durata, token usati, esito
- **Dark/light theme toggle** — Attualmente hardcoded dark (GitHub dark)
- **Riconnessione SSE con backoff** — Il client SSE (EventSource) si riconnette automaticamente ma senza backoff; aggiungere logica di retry con jitter per evitare thundering herd
