# Conductor TypeScript — Documento Tecnico Dettagliato

> Descrizione approfondita di architettura, scelte implementative, flussi di esecuzione e design delle singole componenti.

---

## Indice

1. [Panoramica del sistema](#1-panoramica-del-sistema)
2. [Stack tecnologico](#2-stack-tecnologico)
3. [Struttura del progetto](#3-struttura-del-progetto)
4. [Tipi di dominio (`src/types.ts`)](#4-tipi-di-dominio-srctypests)
5. [Configurazione (`src/config.ts`)](#5-configurazione-srcconfigts)
6. [Workflow loader (`src/workflow-loader.ts`)](#6-workflow-loader-srcworkflow-loaderts)
7. [Linear client (`src/linear-client.ts`)](#7-linear-client-srclinear-clientts)
8. [Workspace manager (`src/workspace-manager.ts`)](#8-workspace-manager-srcworkspace-managerts)
9. [Agent runner (`src/agent-runner.ts`)](#9-agent-runner-srcagent-runnerts)
10. [Orchestratore (`src/orchestrator.ts`)](#10-orchestratore-srcorchestratorts)
11. [Server HTTP (`src/server.ts`)](#11-server-http-srcserverts)
12. [Entry point (`src/index.ts`)](#12-entry-point-srcindexts)
13. [Dashboard React](#13-dashboard-react)
14. [Test suite](#14-test-suite)
15. [Bug corretti](#15-bug-corretti)
16. [Decisioni di design](#16-decisioni-di-design)

---

## 1. Panoramica del sistema

Conductor è un demone long-running che:

1. **Polling di Linear**: ogni N secondi interroga le API GraphQL di Linear per ottenere le issue del ciclo attivo nel progetto configurato.
2. **Dispatch**: per ogni issue eleggibile avvia un processo `codex app-server` dedicato (un agente AI che opera sul workspace locale).
3. **Multi-turn**: ogni tentativo può eseguire più "turn" nella stessa sessione codex senza ricreare il processo, riutilizzando il medesimo `threadId`.
4. **Riconciliazione**: ad ogni tick verifica che le issue in esecuzione siano ancora valide (stato attivo, progetto corretto, ciclo corretto) e termina quelle non più eligibili.
5. **Retry con backoff**: i tentativi falliti vengono rischedulati con backoff esponenziale.
6. **Dashboard**: un server Fastify espone API REST + SSE per un'interfaccia React che mostra lo stato in tempo reale.

---

## 2. Stack tecnologico

| Livello | Tecnologia | Versione |
|---------|-----------|---------|
| Runtime | Node.js (ESM) | ≥ 22 |
| Linguaggio | TypeScript | ^5.5 |
| Transpiler (dev/test) | `tsx` | ^4.16 |
| HTTP server | Fastify | ^4.28 |
| Static file serving | `@fastify/static` | ^7.0 |
| CORS | `@fastify/cors` | ^9.0 |
| Template engine | LiquidJS | ^10.0 |
| File watching | chokidar | ^3.6 |
| YAML parsing | js-yaml | ^4.1 |
| Logging | pino | ^9.0 |
| Test runner | `node:test` (built-in) | — |
| Dashboard | React + Vite | — |

### Perché `node:test` e non Jest/Vitest?

- Zero dipendenze aggiuntive: il test runner è built-in in Node ≥ 18.
- Compatibilità nativa con ESM puro senza configurazioni speciali.
- `tsx` come loader (`--import tsx/esm`) permette di importare TypeScript direttamente senza build step.
- Sintassi familiare (`describe`, `it`, `assert`), sufficientemente potente per unit test.

### Perché LiquidJS in modalità strict?

`strictVariables: true, strictFilters: true` fa fallire il render se il template referenzia una variabile o un filtro non definito nel contesto. Questo trasforma errori di configurazione silenti (variabile sbagliata nel template) in errori espliciti che vengono catturati nel `buildPrompt` e trattati come errori fatali del tentativo.

---

## 3. Struttura del progetto

```
conductor-ts/
├── src/
│   ├── types.ts              # Tipi di dominio + monade Result
│   ├── config.ts             # Parsing YAML + validazione config
│   ├── workflow-loader.ts    # Loader WORKFLOW.md + watcher
│   ├── linear-client.ts      # Client GraphQL Linear
│   ├── workspace-manager.ts  # Gestione workspace per-issue
│   ├── agent-runner.ts       # Client JSON-RPC per codex app-server
│   ├── orchestrator.ts       # Loop di polling + dispatch + retry
│   ├── server.ts             # Server Fastify (API + SSE + dashboard)
│   ├── index.ts              # Entry point CLI
│   └── test/
│       ├── workflow-loader.test.ts
│       ├── config.test.ts
│       ├── workspace-manager.test.ts
│       ├── linear-client.test.ts
│       └── orchestrator-helpers.test.ts
├── dashboard/
│   └── src/
│       ├── api.ts
│       └── components/
│           ├── StatusHeader.tsx
│           ├── TaskBoard.tsx
│           └── LogViewer.tsx
├── WORKFLOW.md               # Template di configurazione
├── CHANGELOG.md              # Log delle sessioni di sviluppo
├── TECHNICAL_DESIGN.md       # Questo documento
└── package.json
```

---

## 4. Tipi di dominio (`src/types.ts`)

### Principi generali

Tutti i tipi sono **interfacce TypeScript pure** senza logica, usate come contratti tra i moduli. L'unica eccezione sono le enum e la monade `Result`.

### Monade `Result<T, E>`

```typescript
export type Result<T, E> = { ok: true; value: T } | { ok: false; error: E };

export function ok<T>(value: T): Result<T, never>
export function err<E>(error: E): Result<never, E>
```

Usata sistematicamente nel `LinearClient` per evitare eccezioni non tipizzate attraverso i confini di modulo. Ogni chiamata di rete restituisce `Result<T, TrackerError>` dove `TrackerError` ha un campo `kind` con valori enum espliciti (`team_not_found`, `linear_api_status`, ecc.).

**Vantaggio pratico**: il chiamante è costretto dal compilatore a controllare `result.ok` prima di accedere a `result.value`, eliminando una classe intera di errori runtime.

### `RunAttemptPhase`

Enum con 11 valori che descrive la fase corrente di un tentativo in esecuzione:

```
PreparingWorkspace → BuildingPrompt → LaunchingAgentProcess
  → InitializingSession → StreamingTurn → Finishing → Succeeded
                                         ↘ Failed / TimedOut / Stalled / CanceledByReconciliation
```

Questa fase è esposta nell'API REST e nel dashboard con colori diversi per permettere di diagnosticare visivamente dove un agente si è bloccato.

### `AgentRunnerEvent`

Enum dei 12 tipi di evento emessi dall'agent runner verso l'orchestratore. Include `TurnStarted` (aggiunto per supportare il multi-turn senza azzerare i contatori token — dettagli in §9).

### `LiveSession`

Struttura che rappresenta la sessione attiva di un agente codex:

- `session_id = threadId + "-" + turnId`: identificatore univoco per ogni coppia (thread, turn).
- `codex_app_server_pid`: PID del processo codex (per debug).
- Token separati tra `codex_*` (accumulati nella sessione) e `last_reported_*` (ultimo valore ricevuto, per calcolare delta tra messaggi successivi).
- `turn_count`: numero di turn completati nella sessione corrente.

### `OrchestratorState`

Struttura mutabile (non immutabile per motivi di performance) che rappresenta l'intero stato dell'orchestratore:

- `running: Map<issueId, RunningEntry>` — agenti attivi
- `claimed: Set<issueId>` — issue riservate (running + in retry queue)
- `retry_attempts: Map<issueId, RetryEntry>` — timer di retry attivi
- `completed: Set<issueId>` — issue completate nel tick corrente (anti-duplicate)
- `codex_totals` — token aggregati su tutti gli agenti
- `codex_rate_limits` — rate limit più recenti segnalati da codex

---

## 5. Configurazione (`src/config.ts`)

### Contratto

La configurazione viene letta dal **front matter YAML** di `WORKFLOW.md`. La funzione `parseConfig(workflow)` produce un `ServiceConfig` con tutti i default applicati.

### Risoluzione valori

Tre meccanismi di risoluzione, applicati in ordine:

1. **Valore letterale**: se `api_key: "lin_abc123"`, usato direttamente.
2. **Variabile d'ambiente `$VAR_NAME`**: se `api_key: "$LINEAR_API_KEY"`, viene espansa con `process.env`.
3. **Fallback a variabile d'ambiente globale**: se `api_key` è assente ma `LINEAR_API_KEY` è nell'ambiente, viene usata automaticamente.

### Espansione percorsi

`workspace.root` supporta `~/percorso` → viene espanso con `os.homedir()`. Tutti i percorsi assoluti vengono risolti con `path.resolve()` per normalizzare `.` e `..`.

### Defaults

| Campo | Default |
|-------|---------|
| `tracker.endpoint` | `https://api.linear.app/graphql` |
| `tracker.require_cycle` | `true` |
| `tracker.active_states` | `["Todo", "In Progress"]` |
| `tracker.terminal_states` | `["Closed", "Cancelled", "Canceled", "Duplicate", "Done"]` |
| `polling.interval_ms` | `30000` (30s) |
| `hooks.timeout_ms` | `60000` (1min) |
| `agent.max_concurrent_agents` | `10` |
| `agent.max_turns` | `20` |
| `agent.max_retry_backoff_ms` | `300000` (5min) |
| `codex.command` | `"codex app-server"` |
| `codex.approval_policy` | `"auto"` |
| `codex.thread_sandbox` | `"none"` |
| `codex.turn_sandbox_policy` | `"none"` |
| `codex.turn_timeout_ms` | `3600000` (1h) |
| `codex.read_timeout_ms` | `5000` (5s) |
| `codex.stall_timeout_ms` | `300000` (5min) |

### Validazione

Due funzioni distinte per due momenti diversi:

- `validateStartupConfig`: chiamata all'avvio. Verifica che `tracker.kind = "linear"`, `api_key`, `team_key`, `project_slug` e `codex.command` siano presenti. Errori qui bloccano il processo.
- `validatePerTickConfig`: chiamata ad ogni tick. Stesse verifiche di presenza (chiave API potrebbe essere revocata). Errori qui saltano il dispatch del tick.

---

## 6. Workflow loader (`src/workflow-loader.ts`)

### Formato `WORKFLOW.md`

```markdown
---
tracker:
  kind: linear
  team_key: ENG
  project_slug: my-project
  api_key: $LINEAR_API_KEY

agent:
  max_turns: 5

codex:
  command: codex app-server
---

# Prompt template (LiquidJS)

Stai lavorando su {{ issue.identifier }}: {{ issue.title }}.

Stato corrente: {{ issue.state }}
Ciclo: {{ cycle.name }}
```

### Parsing

`parseWorkflow(content)` separa il front matter YAML dal corpo Markdown con regex:

```
/^---\n([\s\S]*?)\n---\n([\s\S]*)$/
```

Se il front matter non è presente, il body è tutto il file e `config = {}`. Se il YAML non è una mappa, viene restituito `workflow_front_matter_not_a_map`. Se il YAML è malformato, `workflow_parse_error`.

### Hot reload

`watchWorkflow(path, callback)` usa chokidar con `stabilityThreshold: 200ms` per evitare chiamate multiple durante il salvataggio del file. Ad ogni cambio, ricarica e riparsa il file. L'orchestratore reagisce chiamando `updateConfig` con la nuova configurazione.

---

## 7. Linear client (`src/linear-client.ts`)

Il client è un wrapper tipizzato attorno a `fetch` per l'API GraphQL di Linear.

### `resolveActiveCycle(teamKey)`

Query `ACTIVE_CYCLE_QUERY`: recupera il ciclo attivo del team. Restituisce `Result<Cycle | null, TrackerError>`. Se il team non esiste in Linear, torna `{ kind: "team_not_found" }`.

### `fetchCandidateIssues(cycleId, projectSlug, activeStates)`

Query `CYCLE_PROJECT_ISSUES_QUERY`: recupera le issue **nel ciclo** AND **nel progetto** con stato tra `activeStates`. Questo è il **dual-scope filter**: un'issue deve essere sia nel ciclo attivo che nel progetto configurato per essere eleggibile.

Dettagli di normalizzazione:
- `labels`: array di stringhe lowercase (`.toLowerCase()`)
- `blocked_by`: solo relazioni con `type === "blocks"` (filtra duplicati, relates-to, ecc.)
- `priority`: se non è un intero, normalizzato a `null`
- `cycle_name`: se `cycle.name` è null, costruisce `"Cycle #N"` da `cycle.number`
- **Paginazione**: loop su `pageInfo.hasNextPage` / `endCursor`, 50 issue per pagina, con guard su `endCursor === null` con `hasNextPage === true` → `linear_missing_end_cursor`

### `fetchIssueStatesByIds(ids)`

Query `ISSUE_STATES_QUERY`: refresh batch degli stati di N issue. Usata dalla riconciliazione e dall'`onTurnCompleted` callback. Se `ids` è vuoto, ritorna immediatamente senza chiamare l'API.

### `fetchIssuesByStates(projectSlug, terminalStates)`

Query `PROJECT_ISSUES_BY_STATES_QUERY`: usata allo startup per trovare workspace da eliminare (issue già in stato terminale). Imposta `project_slug` sul risultato usando il parametro `projectSlug` (non da Linear, che non lo restituisce in questa query).

### Error mapping

Tutti gli errori di rete, HTTP e GraphQL vengono mappati a `TrackerError` con `kind` tipizzato:

| Condizione | `kind` |
|-----------|--------|
| `fetch` lancia eccezione | `linear_api_request` |
| HTTP status ≠ 200 | `linear_api_status` |
| Body contiene campo `errors` | `linear_graphql_errors` |
| `team` è null | `team_not_found` |
| `hasNextPage=true` ma `endCursor=null` | `linear_missing_end_cursor` |

---

## 8. Workspace manager (`src/workspace-manager.ts`)

### `sanitizeWorkspaceKey(identifier)`

Sostituisce tutti i caratteri non in `[A-Za-z0-9._-]` con `_`. Questo rende i path safe per il filesystem senza usare encoding URL o hash.

```
"ABC/123"   → "ABC_123"
"MY ISSUE"  → "MY_ISSUE"
"ABC@123"   → "ABC_123"
```

### `computeWorkspacePath(root, identifier)`

Applica `sanitizeWorkspaceKey` e poi `path.resolve(root, sanitized)`. Verifica che il path risultante inizi con `path.resolve(root)` — protezione da **path traversal**: un identifier come `".."` (che non viene modificato da `sanitize` perché `.` è permesso) risolverebbe fuori dalla root e viene bloccato con eccezione.

### `WorkspaceManager`

- `ensureWorkspace(identifier)`: crea la directory se non esiste (`fs.mkdir` con `recursive: true`). Restituisce `{ path, workspace_key, created_now }`.
- `cleanWorkspace(identifier, beforeRemoveHook)`: esegue l'hook `before_remove` se configurato, poi cancella la directory con `fs.rm({ recursive: true })`.
- `cleanupTerminalWorkspaces(identifiers, hook)`: pulisce in parallelo N workspace, ignorando quelli non esistenti.
- `runHook(command, cwd)`: esegue il comando via `child_process.exec` con timeout configurato. Lancia se il processo esce con codice ≠ 0.

### `runBeforeRunHook` e `runAfterRunHook`

Wrapper con semantica diversa:
- `runBeforeRunHook`: lancia l'errore (fatale — il tentativo non deve partire).
- `runAfterRunHook`: logga e ignora l'errore (best effort — non blocca il completamento).

---

## 9. Agent runner (`src/agent-runner.ts`)

### Protocollo codex app-server (JSON-RPC su stdio)

Il processo codex comunica tramite messaggi JSON delimitati da `\n` su stdin/stdout. Il protocollo ha tre fasi:

```
Client → Server: { id:1, method:"initialize", params:{...} }
Server → Client: { id:1, result:{...} }
Client → Server: { method:"initialized", params:{} }          ← notifica, no id

Client → Server: { id:2, method:"thread/start", params:{...} }
Server → Client: { id:2, result:{ threadId:"xxx" } }

Client → Server: { id:3, method:"turn/start", params:{ threadId, input, ... } }
Server → Client: { id:3, result:{ turnId:"yyy" } }

Server → Client: { method:"turn/completed", params:{...} }    ← notifica
  oppure: { method:"turn/failed", ... }
  oppure: { method:"notification", ... }
  oppure: { method:"tool/approvalRequired", ... }
  oppure: { method:"turn/inputRequired", ... }
```

### Architettura multi-turn

La funzione `runAgentSession` gestisce un'intera sessione (N turn) in un unico processo codex. L'estensione multi-turn richiede:

1. **Contatore ID dinamico** (`nextId`): invece di hardcodare id=1,2,3, un contatore incrementale. Necessario perché `turn/start` può essere chiamato più volte.
2. **`pendingTurnStartId`**: traccia l'ID del `turn/start` corrente che stiamo aspettando. Quando arriva la risposta con quell'ID, sappiamo che il turn è iniziato.
3. **`turnNumber`**: numero del turn corrente (1-based). Usato per distinguere il primo turn dai successivi.
4. **`onTurnCompleted` callback**: callback asincrono chiamato dopo ogni `turn/completed`. Restituisce `{ continue: boolean; nextPrompt?: string }`. Se `continue: true`, viene inviato un nuovo `turn/start` con lo stesso `threadId`.

### Differenza `SessionStarted` vs `TurnStarted`

- `SessionStarted`: emesso solo al primo turn. L'orchestratore inizializza la struttura `LiveSession` (contatori token a zero, PID, ecc.).
- `TurnStarted`: emesso per i turn successivi. L'orchestratore aggiorna `turn_id` e `session_id` **senza** azzerare i contatori token, che devono accumularsi su tutta la sessione.

### Gestione timeout

Due timeout separati:

- **Read timeout** (`readTimeoutMs`): attivo durante le fasi di handshake (startup). Se il server non risponde entro 5s, il tentativo fallisce.
- **Turn timeout** (`turnTimeoutMs`): attivo durante l'esecuzione di un turn. Si **resetta** ad ogni messaggio ricevuto dal server (comportamento stall-aware). Viene **cancellato** quando arriva `turn/completed` e **prima** di chiamare `onTurnCompleted` (perché quest'ultimo può fare I/O a sua volta).

### Terminazione graceful

```
turn/cancel { threadId, turnId }   ← solo se c'è un turn attivo
thread/stop { threadId }           ← sempre se il thread è stato creato
proc.kill("SIGTERM")
setTimeout(() => proc.kill("SIGKILL"), 2000)   ← force-kill se non risponde
```

### Auto-risposte

- `turn/inputRequired`: risposta automatica con un messaggio di continuazione.
- `tool/approvalRequired`: auto-approvazione di qualsiasi tool call (comportamento configurabile in futuro tramite `approval_policy`).

---

## 10. Orchestratore (`src/orchestrator.ts`)

L'orchestratore è il cuore del sistema. Estende `EventEmitter` per emettere `stateChanged` verso il server HTTP.

### Ciclo di vita di un tick

```
runTick()
  │
  ├─ resolveActiveCycle()          ← Step 1: ciclo attivo?
  │    ↓ error → reconcile + scheduleNextTick
  │    ↓ null + require_cycle=true → reconcile + scheduleNextTick
  │
  ├─ handleCycleRollover()         ← Step 2: cambio di ciclo?
  │
  ├─ reconcileRunningIssues()      ← Step 3: pulisci run invalide
  │    ├─ reconcileStalledRuns()   ← stall detection
  │    └─ fetchIssueStatesByIds()  ← refresh batch stati
  │
  ├─ validatePerTickConfig()       ← Step 4: config ancora valida?
  │
  ├─ fetchCandidateIssues()        ← Step 5: issue candidabili
  │
  ├─ sortIssuesForDispatch()       ← Step 6: ordinamento
  └─ dispatchIssue() × N           ← Step 6: dispatch se slot liberi
```

### `sortIssuesForDispatch`

Ordine deterministico a tre livelli:
1. **Priority ascending** (1=Urgent < 2=High < 3=Medium < 4=Low, null = ultimo)
2. **`created_at` ascending** (più vecchia prima), null = ultima
3. **`identifier` lexicographico** (tie-breaker deterministic)

L'array originale non viene mutato (`.sort()` su copia con spread).

### `computeRetryDelay`

```typescript
attempt <= 1  →  1000ms   (continuation retry: riesegui presto)
attempt = 2   →  10000 * 2^1 = 20000ms
attempt = 3   →  10000 * 2^2 = 40000ms
attempt = N   →  min(10000 * 2^(N-1), maxBackoffMs)
```

Attempt 0 e 1 hanno lo stesso delay (1s) per due ragioni diverse:
- Attempt 0 = primo avvio dopo un successful exit (continuation)
- Attempt 1 = primo retry dopo un failure (backoff non ancora exponential)

### Dispatch e concorrenza

```typescript
// Vincoli verificati prima del dispatch:
availableSlots() > 0                    // globale: max_concurrent_agents
availableSlotsByState(issue.state) > 0  // per-stato: max_concurrent_agents_by_state
!running.has(issue.id)                  // non già in esecuzione
!claimed.has(issue.id)                  // non già riservata (retry)
!isTerminal(issue.state)
isActive(issue.state)
issue.blocked_by: tutti i blockers terminati (per state="Todo")
```

Il `claimed` set serve da mutex in-memory: viene aggiunto **prima** che `dispatchIssue` sia async, garantendo che due tick concorrenti non dispatchino la stessa issue.

### Riconciliazione

Ad ogni tick vengono controllate le issue in esecuzione:

- **Stall detection**: se `last_codex_timestamp` (o `started_at` se la sessione non è ancora partita) è più vecchio di `stall_timeout_ms`, il run viene terminato e schedulato in retry.
- **Terminal state**: issue completata in Linear → termina run + pulisce workspace.
- **Project membership**: issue spostata in altro progetto → termina run, preserva workspace.
- **Cycle membership**: issue rimossa dal ciclo attivo → termina run, preserva workspace.
- **Stato né attivo né terminale**: anomalia → termina run, non pulisce.

### Cycle rollover

Quando l'ID del ciclo attivo cambia tra due tick:

1. Fetch delle issue nel nuovo ciclo (active + terminal states).
2. Tutti i run il cui `issue_id` non è nel nuovo ciclo vengono terminati (`abortController.abort()`).
3. Tutti i retry entry con `issue_id` non nel nuovo ciclo vengono cancellati.

### `onTurnCompleted` — verifica inter-turn

Prima di avviare il prossimo turn nella stessa sessione, l'orchestratore:

1. Verifica che l'`AbortController` non sia stato triggerato.
2. Chiama `fetchIssueStatesByIds([issueId])` per ottenere lo stato più recente.
3. Verifica che la issue sia ancora in stato attivo.
4. Verifica che la issue sia ancora nel progetto configurato.
5. Verifica che la issue sia ancora nel ciclo attivo.
6. Se tutte le verifiche passano, costruisce il prompt per il turn successivo.

Questo garantisce che un agente non continui a lavorare su una issue che nel frattempo è stata spostata, completata o rimossa dal ciclo.

---

## 11. Server HTTP (`src/server.ts`)

Costruito con Fastify. Serve sia l'API REST che la dashboard statica.

### Endpoint REST

| Metodo | Path | Descrizione |
|--------|------|-------------|
| GET | `/api/v1/state` | Snapshot completo dello stato (JSON) |
| GET | `/api/v1/:identifier` | Stato di un singolo agente |
| POST | `/api/v1/refresh` | Forza un tick immediato |
| GET | `/api/v1/events` | SSE: stream di state snapshot |
| GET | `/api/v1/logs` | SSE: stream di log lines |

### Serializzazione dello stato

`serializeState(state, config)` converte `OrchestratorState` (che usa `Map` e `Set` non serializzabili) in un oggetto JSON piano. Include `phase` per ogni `RunningEntry`.

### SSE events

**`/api/v1/events`**: invia un state snapshot completo ad ogni `stateChanged` + un heartbeat ogni 30s.

**`/api/v1/logs`**: si registra sul `LogBuffer` e invia ogni linea di log come evento SSE con campo `data`.

### Correzione listener leak

Bug originale: `orchestrator.on("stateChanged", cb)` restituisce `this` (l'EventEmitter), non la funzione di rimozione. Il codice buggy faceva:

```typescript
// BUGGY: unsubscribe era l'emitter, non il callback
const unsubscribe = orchestrator.on("stateChanged", cb);
req.raw.on("close", () => orchestrator.removeListener("stateChanged", unsubscribe));
```

Correzione: salvare esplicitamente il callback e usarlo in `removeListener`:

```typescript
const onStateChanged = (state) => { send(serializeState(state, config)); };
orchestrator.on("stateChanged", onStateChanged);
req.raw.on("close", () => orchestrator.removeListener("stateChanged", onStateChanged));
```

### Fallback SPA

`@fastify/static` serve la cartella `dashboard/dist` con `redirect: false`. Per le route non trovate, viene servito `index.html` (necessario per il routing client-side di React).

---

## 12. Entry point (`src/index.ts`)

### Argomenti CLI

| Flag | Default | Descrizione |
|------|---------|-------------|
| `--workflow` | `WORKFLOW.md` | Path del file di workflow |
| `--port` | config / `3000` | Porta del server HTTP |
| `--log-level` | `info` | Livello di log pino |

### Pino multi-stream

I log vengono scritti contemporaneamente su:
1. **stdout**: stream principale per terminale/systemd.
2. **`LogBuffer`**: buffer circolare in-memory (max 1000 linee) che alimenta il SSE `/api/v1/logs`.

```typescript
const streams = [
  { stream: process.stdout },
  { stream: logBuffer },
];
const logger = pino({ level }, pino.multistream(streams));
```

### Graceful shutdown

Su `SIGINT` / `SIGTERM`:

1. `orchestrator.stop()` — cancella tutti i timer, termina tutti gli agenti.
2. `server.close()` — chiude le connessioni HTTP.
3. `process.exit(0)`.

---

## 13. Dashboard React

### `api.ts`

Tipi TypeScript sincronizzati con il backend:

```typescript
interface RunningEntry {
  issue_identifier: string;
  phase: string;          // aggiunto per visualizzare RunAttemptPhase
  session: LiveSession | null;
  // ...
}
```

Tre funzioni:
- `fetchState()` → `GET /api/v1/state`
- `subscribeEvents(cb)` → `EventSource` su `/api/v1/events`, restituisce funzione di cleanup
- `subscribeLogs(cb)` → `EventSource` su `/api/v1/logs`, restituisce funzione di cleanup

### `StatusHeader`

Barra superiore con: project slug, ciclo attivo (numero, nome, date), contatori running/retrying, token totali (input/output/totale), runtime agenti in secondi, pulsante Refresh.

### `TaskBoard`

Due colonne:

- **Running agents**: card per ogni agente con identifier, titolo, stato, `phase` (con colore semantico), session ID, turn count, PID, token, timestamp avvio/ultima attività, ultimo messaggio codex.
- **Retry queue**: card con identifier, numero tentativo, tempo rimanente, ultimo errore.

`phaseColor(phase)` mappa le fasi a colori GitHub-style:
- Verde: `StreamingTurn`, `Succeeded`
- Rosso: `Failed`
- Giallo: `TimedOut`, `Stalled`
- Blu: `InitializingSession`, `LaunchingAgentProcess`
- Grigio: altri

### `LogViewer`

Pannello log in basso con:
- Stream SSE in tempo reale
- Filtro per livello (trace/debug/info/warn/error/fatal)
- Ricerca testo full-text
- Auto-scroll (si disabilita quando l'utente scrolla in su)
- Colori per livello (identici a GitHub: verde=info, giallo=warn, rosso=error, ecc.)

---

## 14. Test suite

### Approccio

Test unitari puri, senza dipendenze esterne. Il `fetch` globale viene sostituito per il `linear-client`. Il filesystem reale viene usato per il `workspace-manager` (tmp dir).

### `workflow-loader.test.ts` — 14 test

Copre `parseWorkflow` (funzione sincrona di parsing):
- Assenza di front matter → config vuota, body intero
- Front matter valido con YAML
- File vuoto → config vuota
- YAML senza `---` di chiusura → `missing_workflow_file` (loadWorkflow) o body intero (parseWorkflow)
- YAML invalido → `workflow_parse_error`
- YAML root non è un oggetto (array, scalare) → `workflow_front_matter_not_a_map`
- Trimming di spazi nel body

Copre `loadWorkflow` (funzione asincrona con I/O):
- File non esistente → `missing_workflow_file`
- File valido → parsing corretto
- File con YAML invalido → `workflow_parse_error`

### `config.test.ts` — 38 test

Copre `parseConfig`:
- Tutti i default applicati in assenza di config
- Valori espliciti nel YAML
- `$VAR_NAME` → risolto da `process.env`
- `~/path` → espanso con `os.homedir()`
- Valori non interi per campi numerici → fallback al default
- `max_concurrent_agents_by_state`: chiavi convertite in lowercase, valori non interi scartati
- Chiavi API non presenti → stringa vuota

Copre `validateStartupConfig` e `validatePerTickConfig`:
- Config completa → nessun errore
- Ogni campo mancante → errore con field corretto
- `tracker.kind` non supportato → errore specifico

### `workspace-manager.test.ts` — 15 test

Struttura: prima i test delle funzioni pure (senza I/O), poi i test della classe con `after()` per cleanup.

Critici:
- **Path traversal**: `computeWorkspacePath("/workspaces", "..")` → `path.resolve("/workspaces/..")` = `"/workspaces"` che non inizia con `path.resolve("/workspaces/")` (con slash) → eccezione. Il test usa `".."` (non `"../../etc/passwd"` che verrebbe sanitizzato a `.._.._etc_passwd`).
- **`runHook` con failing command**: `exit 1` deve lanciare `/Hook failed/`.

### `linear-client.test.ts` — 30 test

Il mock di `fetch` è implementato con un pattern classico:

```typescript
let mockFetchImpl: FetchFn | null = null;

before(() => { globalThis.fetch = (...args) => mockFetchImpl!(...args); });
after(() => { globalThis.fetch = originalFetch; });
beforeEach(() => { mockFetchImpl = null; });
```

Helper `mockSuccess(data)`, `mockGraphQLErrors(messages)`, `mockHttpError(status)`, `mockNetworkError(message)`.

Test notevoli:
- **Paginazione**: mock che risponde diversamente in base all'assenza/presenza di `cursor` nel body della richiesta. Verifica che vengano fatte esattamente 2 chiamate.
- **`fetchIssueStatesByIds([])` → zero fetch calls**: verifica con flag booleano che `fetch` non venga chiamato per array vuoto.
- **`cycle_name` da `cycle.number`**: quando `name === null`, il client costruisce `"Cycle #7"`.

### `orchestrator-helpers.test.ts` — 18 test

Testa le due funzioni pure esportate dall'orchestratore. Le funzioni erano già implementate internamente; l'unica modifica richiesta è stata aggiungere `export` ai loro dichiaratori.

Test notevole per `sortIssuesForDispatch`:
- Verifica **non-mutazione** dell'array originale (confronta `issues[0].id` prima e dopo la chiamata).

Test notevole per `computeRetryDelay`:
- Verifica **monotonicità non-decrescente** iterando da attempt=1 a 15 con `maxBackoffMs = MAX_SAFE_INTEGER`.

---

## 15. Bug corretti

### Bug 1: Listener leak SSE

**File**: `src/server.ts`

**Problema**: `EventEmitter.on()` restituisce `this` (l'emitter stesso), non la funzione callback. Il codice originale salvava l'emitter come `unsubscribe` e lo passava a `removeListener`, che non trovava il callback corrispondente e non rimuoveva nulla. Ogni connessione SSE chiusa lasciava un listener fantasma che continuava a inviare dati su socket chiusi.

**Fix**: salvare esplicitamente il callback in una variabile e usarlo come secondo argomento di `removeListener`.

### Bug 2: `project_slug` undefined in `fetchIssuesByStates`

**File**: `src/linear-client.ts` (originariamente)

**Problema**: il parametro della funzione si chiamava `projectSlug` (camelCase), ma nel corpo la normalizzazione usava `project_slug` (snake_case), che non era una variabile definita → `undefined` su tutti i risultati.

**Fix**: `project_slug: projectSlug`.

### Bug 3: `unknown` non assignabile a `ReactNode`

**File**: `dashboard/src/components/LogViewer.tsx`

**Problema**: `line["issue_identifier"]` ha tipo `unknown` (dall'accesso a indice su oggetto JSON). TypeScript non permette di rendere `unknown` come nodo React.

**Fix**: `{line["issue_identifier"] != null && <span>{String(line["issue_identifier"])}</span>}`.

---

## 16. Decisioni di design

### Multi-turn: callback vs OOP

**Alternativa scartata**: classe `AgentSession` con metodo `sendTurn()` e `stop()`, istanziata dall'orchestratore e gestita esternamente.

**Scelta**: funzione `runAgentSession` con callback `onTurnCompleted`. La sessione è completamente gestita internamente, l'orchestratore interagisce solo attraverso:
1. Il callback `onTurnCompleted` (chiamato al completamento di ogni turn).
2. `AbortController.signal` (per terminare in qualsiasi momento).
3. Il callback `onEvent` (per aggiornamenti di stato in tempo reale).

**Motivazione**: minimizza la superficie dell'interfaccia pubblica. Tutta la logica di protocollo (ID, timeout, retry del turn/start) rimane incapsulata. L'orchestratore non deve conoscere il protocollo codex per decidere se continuare.

### `Result<T, E>` vs eccezioni

Le eccezioni JavaScript non sono tipizzate: non c'è modo di sapere staticamente quali errori può lanciare una funzione. Il monad `Result` forza il chiamante a gestire esplicitamente gli errori e porta il tipo dell'errore nel sistema di tipi. Per i boundary di I/O (HTTP, filesystem), questo è particolarmente utile: un `Result<Cycle | null, TrackerError>` documenta esattamente le condizioni di errore possibili.

Le eccezioni vengono usate solo per errori programmatori (invarianti violate) che non devono essere gestiti nel flusso normale.

### Token accounting con delta

Codex riporta i token in modo cumulativo (il valore aumenta monotonicamente nel corso di un turn). Se si sommassero tutti i valori ricevuti si otterrebbe un conteggio gonfiato. L'approccio corretto è tenere traccia dell'ultimo valore ricevuto (`last_reported_*`) e aggiungere solo il delta positivo. Questo funziona sia all'interno di un turn che tra turn successivi nella stessa sessione.

### Workspace come directory per-issue

Ogni issue ha il suo workspace dedicato (`/workspaces/ENG-123/`). Questo permette:
- Git repository separato per issue.
- Artefatti persistenti tra attempt (stessa issue riprende dove aveva lasciato).
- Hook `after_create` per setup iniziale (es. `git clone`).
- Cleanup esplicito solo quando l'issue entra in stato terminale.

### `claimed` set come mutex

Il dispatch è asincrono (lancia una Promise che vive indipendentemente), ma il controllo dei duplicati deve essere sincrono. Il `claimed` set viene aggiornato **prima** di avviare la Promise, garantendo che il secondo tick che arriva mentre il dispatch è in corso non ri-dispatchi la stessa issue.
