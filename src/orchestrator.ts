// ============================================================
// Conductor TypeScript – Orchestrator
// ============================================================

import { EventEmitter } from "node:events";
import { Liquid } from "liquidjs";
import type { Logger } from "pino";
import type {
  Issue,
  Cycle,
  OrchestratorState,
  RunningEntry,
  RetryEntry,
  ServiceConfig,
  AgentEventPayload,
  LiveSession,
} from "./types.js";
import { RunAttemptPhase, AgentRunnerEvent } from "./types.js";
import { LinearClient } from "./linear-client.js";
import { WorkspaceManager } from "./workspace-manager.js";
import { runAgentSession } from "./agent-runner.js";

// --------------- Helpers ---------------

function nowIso(): string {
  return new Date().toISOString();
}

function isStateActive(state: string, config: ServiceConfig): boolean {
  return config.tracker.active_states
    .map((s) => s.toLowerCase())
    .includes(state.toLowerCase());
}

function isStateTerminal(state: string, config: ServiceConfig): boolean {
  return config.tracker.terminal_states
    .map((s) => s.toLowerCase())
    .includes(state.toLowerCase());
}

export function sortIssuesForDispatch(issues: Issue[]): Issue[] {
  return [...issues].sort((a, b) => {
    // Priority ascending (null sorts last)
    if (a.priority !== b.priority) {
      if (a.priority === null) return 1;
      if (b.priority === null) return -1;
      return a.priority - b.priority;
    }
    // Oldest created_at first
    if (a.created_at !== b.created_at) {
      if (!a.created_at) return 1;
      if (!b.created_at) return -1;
      return a.created_at.localeCompare(b.created_at);
    }
    // Identifier lexicographic tie-breaker
    return a.identifier.localeCompare(b.identifier);
  });
}

export function computeRetryDelay(attempt: number, maxBackoffMs: number): number {
  if (attempt <= 1) return 1000; // continuation retry
  return Math.min(10000 * Math.pow(2, attempt - 1), maxBackoffMs);
}

// --------------- Orchestrator ---------------

export interface OrchestratorEvents {
  stateChanged: [OrchestratorState];
}

export class Orchestrator extends EventEmitter {
  private state: OrchestratorState;
  private config: ServiceConfig;
  private linearClient: LinearClient;
  private workspaceManager: WorkspaceManager;
  private logger: Logger;
  private liquid: Liquid;
  private promptTemplate: string;
  private tickHandle: ReturnType<typeof setTimeout> | null = null;
  private immediateTickHandle: ReturnType<typeof setImmediate> | null = null;
  private stopped = false;

  constructor(
    config: ServiceConfig,
    promptTemplate: string,
    logger: Logger
  ) {
    super();
    this.config = config;
    this.promptTemplate = promptTemplate;
    this.logger = logger;
    this.liquid = new Liquid({ strictVariables: true, strictFilters: true });

    this.linearClient = new LinearClient(
      config.tracker.endpoint,
      config.tracker.api_key
    );

    this.workspaceManager = new WorkspaceManager(
      config.workspace.root,
      config.hooks.timeout_ms,
      logger
    );

    this.state = {
      poll_interval_ms: config.polling.interval_ms,
      max_concurrent_agents: config.agent.max_concurrent_agents,
      current_cycle: null,
      running: new Map(),
      claimed: new Set(),
      retry_attempts: new Map(),
      completed: new Set(),
      codex_totals: {
        input_tokens: 0,
        output_tokens: 0,
        total_tokens: 0,
        seconds_running: 0,
      },
      codex_rate_limits: null,
    };
  }

  // --------------- Config update ---------------

  updateConfig(config: ServiceConfig, promptTemplate: string): void {
    this.config = config;
    this.promptTemplate = promptTemplate;
    this.state.poll_interval_ms = config.polling.interval_ms;
    this.state.max_concurrent_agents = config.agent.max_concurrent_agents;

    // Update linear client if credentials changed
    this.linearClient = new LinearClient(
      config.tracker.endpoint,
      config.tracker.api_key
    );

    this.logger.info("Config reloaded and applied");
  }

  // --------------- Startup ---------------

  async start(): Promise<void> {
    this.logger.info("Orchestrator starting");

    // Startup terminal workspace cleanup
    await this.startupCleanup();

    // Schedule immediate first tick
    this.scheduleImmediateTick();
  }

  private async startupCleanup(): Promise<void> {
    try {
      const result = await this.linearClient.fetchIssuesByStates(
        this.config.tracker.project_slug,
        this.config.tracker.terminal_states
      );

      if (!result.ok) {
        this.logger.warn(
          { error: result.error },
          "Startup terminal cleanup: failed to fetch terminal issues"
        );
        return;
      }

      const identifiers = result.value.map((i) => i.identifier);
      if (identifiers.length > 0) {
        this.logger.info(
          { count: identifiers.length },
          "Startup cleanup: removing terminal workspaces"
        );
        await this.workspaceManager.cleanupTerminalWorkspaces(
          identifiers,
          this.config.hooks.before_remove
        );
      }
    } catch (error) {
      this.logger.warn(
        { error: (error as Error).message },
        "Startup terminal cleanup failed, continuing"
      );
    }
  }

  // --------------- Tick scheduling ---------------

  private scheduleImmediateTick(): void {
    if (this.stopped) return;
    if (this.immediateTickHandle) return;
    this.immediateTickHandle = setImmediate(() => {
      this.immediateTickHandle = null;
      this.runTick().catch((err) => {
        this.logger.error({ err }, "Unexpected error in tick");
      });
    });
  }

  private scheduleNextTick(): void {
    if (this.stopped) return;
    if (this.tickHandle) clearTimeout(this.tickHandle);
    this.tickHandle = setTimeout(() => {
      this.tickHandle = null;
      this.runTick().catch((err) => {
        this.logger.error({ err }, "Unexpected error in tick");
      });
    }, this.state.poll_interval_ms);
  }

  queueImmediateTick(): void {
    if (this.stopped) return;
    // Cancel pending scheduled tick and run immediately
    if (this.tickHandle) {
      clearTimeout(this.tickHandle);
      this.tickHandle = null;
    }
    this.scheduleImmediateTick();
  }

  // --------------- Main tick ---------------

  private async runTick(): Promise<void> {
    this.logger.debug("Poll tick starting");

    // Step 1: Resolve active cycle
    const cycleResult = await this.linearClient.resolveActiveCycle(
      this.config.tracker.team_key
    );

    if (!cycleResult.ok) {
      this.logger.error(
        { error: cycleResult.error },
        "Failed to resolve active cycle, skipping dispatch"
      );
      await this.reconcileRunningIssues();
      this.notifyObservers();
      this.scheduleNextTick();
      return;
    }

    const activeCycle = cycleResult.value;

    if (activeCycle === null && this.config.tracker.require_cycle) {
      this.logger.warn(
        { team_key: this.config.tracker.team_key },
        "No active cycle for team, dispatch skipped"
      );
      await this.reconcileRunningIssues();
      this.notifyObservers();
      this.scheduleNextTick();
      return;
    }

    // Step 2: Detect cycle rollover
    if (
      this.state.current_cycle !== null &&
      activeCycle !== null &&
      this.state.current_cycle.id !== activeCycle.id
    ) {
      await this.handleCycleRollover(activeCycle);
    }

    this.state.current_cycle = activeCycle;

    // Step 3: Reconcile running issues
    await this.reconcileRunningIssues();

    // Step 4: Validate per-tick config
    if (!this.config.tracker.api_key || !this.config.tracker.team_key || !this.config.tracker.project_slug) {
      this.logger.error("Per-tick config validation failed, skipping dispatch");
      this.notifyObservers();
      this.scheduleNextTick();
      return;
    }

    // Can't dispatch without an active cycle
    if (activeCycle === null) {
      this.notifyObservers();
      this.scheduleNextTick();
      return;
    }

    // Step 5: Fetch candidates
    const candidatesResult = await this.linearClient.fetchCandidateIssues(
      activeCycle.id,
      this.config.tracker.project_slug,
      this.config.tracker.active_states
    );

    if (!candidatesResult.ok) {
      this.logger.error(
        { error: candidatesResult.error },
        "Failed to fetch candidate issues"
      );
      this.notifyObservers();
      this.scheduleNextTick();
      return;
    }

    const candidates = candidatesResult.value;
    this.logger.debug(
      { count: candidates.length, cycle_id: activeCycle.id },
      "Fetched candidate issues"
    );

    // Step 6: Sort and dispatch
    const sorted = sortIssuesForDispatch(candidates);
    for (const issue of sorted) {
      if (this.availableSlots() <= 0) break;
      if (this.shouldDispatch(issue)) {
        this.dispatchIssue(issue, null);
      }
    }

    this.notifyObservers();
    this.scheduleNextTick();
  }

  // --------------- Dispatch eligibility ---------------

  private availableSlots(): number {
    return Math.max(
      this.state.max_concurrent_agents - this.state.running.size,
      0
    );
  }

  private availableSlotsByState(state: string): number {
    const key = state.toLowerCase();
    const limit = this.config.agent.max_concurrent_agents_by_state[key];
    if (limit === undefined) return this.availableSlots();

    const currentByState = Array.from(this.state.running.values()).filter(
      (e) => e.issue.state.toLowerCase() === key
    ).length;

    return Math.max(limit - currentByState, 0);
  }

  private shouldDispatch(issue: Issue): boolean {
    // Must have required fields
    if (!issue.id || !issue.identifier || !issue.title || !issue.state)
      return false;

    // State checks
    if (!isStateActive(issue.state, this.config)) return false;
    if (isStateTerminal(issue.state, this.config)) return false;

    // Not already running or claimed
    if (this.state.running.has(issue.id)) return false;
    if (this.state.claimed.has(issue.id)) return false;

    // Global slots
    if (this.availableSlots() <= 0) return false;

    // Per-state slots
    if (this.availableSlotsByState(issue.state) <= 0) return false;

    // Blocker rule for Todo state
    if (issue.state.toLowerCase() === "todo") {
      const hasNonTerminalBlocker = issue.blocked_by.some(
        (blocker) =>
          blocker.state !== null &&
          !isStateTerminal(blocker.state, this.config)
      );
      if (hasNonTerminalBlocker) return false;
    }

    return true;
  }

  // --------------- Dispatch ---------------

  private dispatchIssue(issue: Issue, attempt: number | null): void {
    if (this.state.current_cycle === null) {
      this.logger.warn(
        { issue_id: issue.id, identifier: issue.identifier },
        "Cannot dispatch: no active cycle"
      );
      return;
    }

    if (this.state.claimed.has(issue.id)) return;

    const cycle = this.state.current_cycle;

    // Claim immediately (synchronous)
    this.state.claimed.add(issue.id);

    // Remove from retry queue if present
    const existingRetry = this.state.retry_attempts.get(issue.id);
    if (existingRetry) {
      clearTimeout(existingRetry.timer_handle);
      this.state.retry_attempts.delete(issue.id);
    }

    const abortController = new AbortController();
    const entry: RunningEntry = {
      issue_id: issue.id,
      issue_identifier: issue.identifier,
      issue,
      cycle_id: cycle.id,
      attempt,
      workspace_path: this.workspaceManager.getWorkspacePath(issue.identifier),
      started_at: nowIso(),
      phase: RunAttemptPhase.PreparingWorkspace,
      session: null,
      abortController,
    };

    this.state.running.set(issue.id, entry);

    this.logger.info(
      {
        issue_id: issue.id,
        issue_identifier: issue.identifier,
        project_slug: issue.project_slug,
        cycle_id: cycle.id,
        cycle_number: cycle.number,
        attempt,
      },
      "Dispatching issue"
    );

    // Run the agent attempt asynchronously
    this.runAgentAttempt(issue, cycle, attempt, abortController).catch(
      (error) => {
        this.logger.error(
          {
            issue_id: issue.id,
            issue_identifier: issue.identifier,
            error: (error as Error).message,
          },
          "Unhandled error in agent attempt"
        );
      }
    );
  }

  // --------------- Agent Attempt ---------------

  private async runAgentAttempt(
    issue: Issue,
    cycle: Cycle,
    attempt: number | null,
    abortController: AbortController
  ): Promise<void> {
    const issueId = issue.id;
    const log = this.logger.child({
      issue_id: issueId,
      issue_identifier: issue.identifier,
      project_slug: issue.project_slug ?? this.config.tracker.project_slug,
      cycle_id: cycle.id,
      cycle_number: cycle.number,
    });

    const startedAt = Date.now();

    const updatePhase = (phase: RunAttemptPhase) => {
      const entry = this.state.running.get(issueId);
      if (entry) entry.phase = phase;
    };

    try {
      // Step 1: Prepare workspace
      updatePhase(RunAttemptPhase.PreparingWorkspace);
      const workspace = await this.workspaceManager.ensureWorkspace(
        issue.identifier
      );

      if (workspace.created_now && this.config.hooks.after_create) {
        log.info("Running after_create hook (new workspace)");
        try {
          await this.workspaceManager.runHook(
            this.config.hooks.after_create,
            workspace.path
          );
        } catch (hookError) {
          log.error(
            { error: (hookError as Error).message },
            "after_create hook failed (fatal)"
          );
          await this.handleWorkerExit(issueId, issue.identifier, cycle, attempt, true, "after_create hook failed");
          return;
        }
      }

      if (abortController.signal.aborted) {
        this.handleWorkerCancelled(issueId);
        return;
      }

      // Run before_run hook
      if (this.config.hooks.before_run) {
        updatePhase(RunAttemptPhase.BuildingPrompt);
        try {
          await this.workspaceManager.runBeforeRunHook(
            this.config.hooks.before_run,
            workspace.path
          );
        } catch (hookError) {
          log.error(
            { error: (hookError as Error).message },
            "before_run hook failed (fatal)"
          );
          await this.workspaceManager.runAfterRunHook(
            this.config.hooks.after_run,
            workspace.path,
            log
          );
          await this.handleWorkerExit(issueId, issue.identifier, cycle, attempt, true, "before_run hook failed");
          return;
        }
      }

      if (abortController.signal.aborted) {
        this.handleWorkerCancelled(issueId);
        return;
      }

      // Step 2: Build prompt
      updatePhase(RunAttemptPhase.BuildingPrompt);
      let prompt: string;
      try {
        prompt = await this.buildPrompt(issue, cycle, attempt);
      } catch (renderError) {
        log.error(
          { error: (renderError as Error).message },
          "Prompt rendering failed (fatal)"
        );
        await this.workspaceManager.runAfterRunHook(
          this.config.hooks.after_run,
          workspace.path,
          log
        );
        await this.handleWorkerExit(issueId, issue.identifier, cycle, attempt, true, "prompt render failed");
        return;
      }

      if (abortController.signal.aborted) {
        this.handleWorkerCancelled(issueId);
        return;
      }

      // Step 3: Launch agent
      updatePhase(RunAttemptPhase.LaunchingAgentProcess);
      const title = `${issue.identifier}: ${issue.title} [${issue.project_slug ?? this.config.tracker.project_slug}] (Cycle #${cycle.number})`;

      log.info({ title }, "Launching agent session");

      updatePhase(RunAttemptPhase.InitializingSession);

      let normalExit = true;
      let exitError: string | null = null;

      try {
        await runAgentSession({
          command: this.config.codex.command,
          workspacePath: workspace.path,
          prompt,
          identifier: issue.identifier,
          title,
          readTimeoutMs: this.config.codex.read_timeout_ms,
          turnTimeoutMs: this.config.codex.turn_timeout_ms,
          maxTurns: this.config.agent.max_turns,
          approvalPolicy: this.config.codex.approval_policy,
          sandboxPolicy: this.config.codex.turn_sandbox_policy,
          logger: log,
          onEvent: (payload) => {
            this.handleAgentEvent(payload);
          },
          issueId,
          abortSignal: abortController.signal,
          onTurnCompleted: async (turnNumber) => {
            if (abortController.signal.aborted) {
              return { continue: false };
            }

            // Fetch latest issue state from Linear
            const refreshResult = await this.linearClient.fetchIssueStatesByIds([issueId]);
            if (!refreshResult.ok) {
              log.warn({ error: refreshResult.error }, "Turn completed: failed to refresh issue state, stopping");
              return { continue: false };
            }

            const refreshed = refreshResult.value.find((i) => i.id === issueId);
            if (!refreshed) {
              log.info("Turn completed: issue not found in refresh, stopping");
              return { continue: false };
            }

            // Update the in-memory issue snapshot
            const entry = this.state.running.get(issueId);
            if (entry) entry.issue = { ...entry.issue, state: refreshed.state };

            // Check active state
            if (!isStateActive(refreshed.state, this.config)) {
              log.info({ state: refreshed.state, turn: turnNumber }, "Turn completed: issue no longer active, stopping");
              return { continue: false };
            }

            // Check project membership
            if (
              refreshed.project_slug !== null &&
              refreshed.project_slug !== this.config.tracker.project_slug
            ) {
              log.warn(
                { new_project: refreshed.project_slug, turn: turnNumber },
                "Turn completed: issue moved to different project, stopping"
              );
              return { continue: false };
            }

            // Check cycle membership
            if (
              this.state.current_cycle !== null &&
              refreshed.cycle_id !== "" &&
              refreshed.cycle_id !== this.state.current_cycle.id
            ) {
              log.info(
                { issue_cycle: refreshed.cycle_id, current_cycle: this.state.current_cycle.id, turn: turnNumber },
                "Turn completed: issue no longer in active cycle, stopping"
              );
              return { continue: false };
            }

            // Build prompt for the next turn
            try {
              const nextPrompt = await this.buildPrompt(issue, cycle, attempt);
              return { continue: true, nextPrompt };
            } catch (renderError) {
              log.error({ error: (renderError as Error).message, turn: turnNumber }, "Turn completed: prompt render failed, stopping");
              return { continue: false };
            }
          },
        });
        updatePhase(RunAttemptPhase.Finishing);
      } catch (sessionError) {
        normalExit = false;
        exitError = (sessionError as Error).message;
        updatePhase(RunAttemptPhase.Failed);
      }

      // Run after_run hook (best effort)
      await this.workspaceManager.runAfterRunHook(
        this.config.hooks.after_run,
        workspace.path,
        log
      );

      const elapsed = (Date.now() - startedAt) / 1000;
      this.state.codex_totals.seconds_running += elapsed;

      if (abortController.signal.aborted) {
        this.handleWorkerCancelled(issueId);
        return;
      }

      await this.handleWorkerExit(issueId, issue.identifier, cycle, attempt, !normalExit, exitError ?? undefined);
    } catch (error) {
      const elapsed = (Date.now() - startedAt) / 1000;
      this.state.codex_totals.seconds_running += elapsed;
      log.error({ error: (error as Error).message }, "Worker attempt failed");
      await this.handleWorkerExit(issueId, issue.identifier, cycle, attempt, true, (error as Error).message);
    }
  }

  // --------------- Worker Exit Handling ---------------

  private async handleWorkerExit(
    issueId: string,
    identifier: string,
    cycle: Cycle,
    attempt: number | null,
    abnormal: boolean,
    error?: string
  ): Promise<void> {
    const entry = this.state.running.get(issueId);
    if (entry) {
      entry.phase = abnormal ? RunAttemptPhase.Failed : RunAttemptPhase.Succeeded;
    }

    // Remove from running
    this.state.running.delete(issueId);
    this.state.completed.add(issueId);

    if (abnormal) {
      const nextAttempt = (attempt ?? 0) + 1;
      this.scheduleRetry(issueId, identifier, cycle, nextAttempt, error ?? "unknown error", true);
    } else {
      // Normal exit: schedule continuation retry (attempt 1) with 1000ms delay
      const nextAttempt = 1;
      this.scheduleRetry(issueId, identifier, cycle, nextAttempt, undefined, false);
    }

    this.notifyObservers();
  }

  private handleWorkerCancelled(issueId: string): void {
    this.state.running.delete(issueId);
    this.state.claimed.delete(issueId);
    this.notifyObservers();
  }

  // --------------- Retry Scheduling ---------------

  private scheduleRetry(
    issueId: string,
    identifier: string,
    cycle: Cycle,
    attempt: number,
    error: string | undefined,
    exponential: boolean
  ): void {
    // Cancel existing retry timer
    const existing = this.state.retry_attempts.get(issueId);
    if (existing) {
      clearTimeout(existing.timer_handle);
      this.state.retry_attempts.delete(issueId);
    }

    const delay = exponential
      ? computeRetryDelay(attempt, this.config.agent.max_retry_backoff_ms)
      : 1000;

    const due_at_ms = Date.now() + delay;

    this.logger.info(
      {
        issue_id: issueId,
        identifier,
        attempt,
        delay_ms: delay,
        error,
        cycle_id: cycle.id,
      },
      "Scheduling retry"
    );

    const timer_handle = setTimeout(() => {
      this.onRetryTimer(issueId).catch((err) => {
        this.logger.error({ err, issue_id: issueId }, "Error in retry timer");
      });
    }, delay);

    const entry: RetryEntry = {
      issue_id: issueId,
      identifier,
      cycle_id: cycle.id,
      attempt,
      due_at_ms,
      timer_handle,
      error: error ?? null,
    };

    this.state.retry_attempts.set(issueId, entry);
    // Keep in claimed set
    this.state.claimed.add(issueId);
    this.notifyObservers();
  }

  // --------------- Retry Timer Handler ---------------

  private async onRetryTimer(issueId: string): Promise<void> {
    const retryEntry = this.state.retry_attempts.get(issueId);
    if (!retryEntry) {
      this.logger.debug({ issue_id: issueId }, "Retry timer fired but no entry found");
      return;
    }

    this.state.retry_attempts.delete(issueId);

    this.logger.info(
      {
        issue_id: issueId,
        identifier: retryEntry.identifier,
        attempt: retryEntry.attempt,
        cycle_id: retryEntry.cycle_id,
      },
      "Retry timer fired"
    );

    // Verify cycle still matches
    if (
      this.state.current_cycle === null ||
      retryEntry.cycle_id !== this.state.current_cycle.id
    ) {
      this.logger.info(
        { issue_id: issueId, identifier: retryEntry.identifier },
        "Retry: cycle mismatch, releasing claim"
      );
      this.state.claimed.delete(issueId);
      this.notifyObservers();
      return;
    }

    const cycle = this.state.current_cycle;

    // Fetch candidates from active cycle
    const candidatesResult = await this.linearClient.fetchCandidateIssues(
      cycle.id,
      this.config.tracker.project_slug,
      this.config.tracker.active_states
    );

    if (!candidatesResult.ok) {
      this.logger.warn(
        { issue_id: issueId, error: candidatesResult.error },
        "Retry: candidate fetch failed, requeuing"
      );
      const nextEntry: RetryEntry = {
        ...retryEntry,
        attempt: retryEntry.attempt + 1,
        error: "retry poll failed",
        due_at_ms: Date.now() + computeRetryDelay(retryEntry.attempt + 1, this.config.agent.max_retry_backoff_ms),
        timer_handle: setTimeout(() => {
          this.onRetryTimer(issueId).catch((err) => {
            this.logger.error({ err, issue_id: issueId }, "Error in retry timer");
          });
        }, computeRetryDelay(retryEntry.attempt + 1, this.config.agent.max_retry_backoff_ms)),
      };
      this.state.retry_attempts.set(issueId, nextEntry);
      this.notifyObservers();
      return;
    }

    const issue = candidatesResult.value.find((i) => i.id === issueId);

    if (!issue) {
      this.logger.info(
        { issue_id: issueId, identifier: retryEntry.identifier },
        "Retry: issue not found in active candidates, releasing claim"
      );
      this.state.claimed.delete(issueId);
      this.notifyObservers();
      return;
    }

    // Check slots
    if (this.availableSlots() <= 0) {
      this.logger.info(
        { issue_id: issueId, identifier: retryEntry.identifier },
        "Retry: no available slots, requeuing"
      );
      this.scheduleRetry(
        issueId,
        issue.identifier,
        cycle,
        retryEntry.attempt + 1,
        "no available orchestrator slots",
        true
      );
      this.notifyObservers();
      return;
    }

    // Re-claim has already been removed from retry, so claimed is still set
    // Dispatch the issue
    this.state.claimed.delete(issueId); // will be re-added in dispatchIssue
    this.dispatchIssue(issue, retryEntry.attempt);
  }

  // --------------- Cycle Rollover ---------------

  private async handleCycleRollover(newCycle: Cycle): Promise<void> {
    const oldId = this.state.current_cycle?.id ?? "null";
    this.logger.info(
      { previous_cycle_id: oldId, new_cycle_id: newCycle.id },
      "Cycle rollover detected"
    );

    // Fetch issue IDs in the new cycle to check which running issues carry over
    const candidatesResult = await this.linearClient.fetchCandidateIssues(
      newCycle.id,
      this.config.tracker.project_slug,
      [...this.config.tracker.active_states, ...this.config.tracker.terminal_states]
    );

    const newCycleIssueIds = new Set<string>();
    if (candidatesResult.ok) {
      for (const issue of candidatesResult.value) {
        newCycleIssueIds.add(issue.id);
      }
    }

    // Terminate running issues not in new cycle
    for (const [issueId, entry] of this.state.running) {
      if (!newCycleIssueIds.has(issueId)) {
        this.logger.info(
          {
            issue_id: issueId,
            identifier: entry.issue_identifier,
            old_cycle_id: oldId,
            new_cycle_id: newCycle.id,
          },
          "Cycle rollover: terminating run (issue not in new cycle)"
        );
        entry.abortController.abort();
        this.state.running.delete(issueId);
        this.state.claimed.delete(issueId);
      }
    }

    // Cancel retries for issues not in new cycle
    for (const [issueId, retryEntry] of this.state.retry_attempts) {
      if (!newCycleIssueIds.has(issueId)) {
        clearTimeout(retryEntry.timer_handle);
        this.state.retry_attempts.delete(issueId);
        this.state.claimed.delete(issueId);
        this.logger.info(
          { issue_id: issueId, identifier: retryEntry.identifier },
          "Cycle rollover: cancelled retry (issue not in new cycle)"
        );
      }
    }
  }

  // --------------- Reconciliation ---------------

  private async reconcileRunningIssues(): Promise<void> {
    // Part A: Stall detection
    this.reconcileStalledRuns();

    // Part B + C: State refresh
    const runningIds = Array.from(this.state.running.keys());
    if (runningIds.length === 0) return;

    const refreshResult = await this.linearClient.fetchIssueStatesByIds(
      runningIds
    );

    if (!refreshResult.ok) {
      this.logger.debug(
        { error: refreshResult.error },
        "Reconciliation: state refresh failed, keeping workers running"
      );
      return;
    }

    for (const issue of refreshResult.value) {
      const entry = this.state.running.get(issue.id);
      if (!entry) continue;

      const state = issue.state;

      if (isStateTerminal(state, this.config)) {
        // Terminal: terminate + clean workspace
        this.logger.info(
          {
            issue_id: issue.id,
            identifier: issue.identifier,
            state,
            project_slug: issue.project_slug,
            cycle_id: issue.cycle_id,
            cycle_number: this.state.current_cycle?.number,
          },
          "Reconciliation: issue in terminal state, terminating run"
        );
        entry.abortController.abort();
        this.state.running.delete(issue.id);
        this.state.claimed.delete(issue.id);
        // Clean workspace asynchronously
        this.workspaceManager
          .cleanWorkspace(entry.issue_identifier, this.config.hooks.before_remove)
          .catch((err) => {
            this.logger.warn(
              { issue_id: issue.id, err },
              "Failed to clean workspace"
            );
          });
      } else if (isStateActive(state, this.config)) {
        // Active: check project membership (hard boundary)
        if (
          issue.project_slug !== null &&
          issue.project_slug !== this.config.tracker.project_slug
        ) {
          this.logger.warn(
            {
              issue_id: issue.id,
              identifier: issue.identifier,
              new_project: issue.project_slug,
              project_slug: issue.project_slug,
              cycle_id: issue.cycle_id,
              cycle_number: this.state.current_cycle?.number,
            },
            `issue ${issue.identifier} moved to project ${issue.project_slug}, terminating run`
          );
          entry.abortController.abort();
          this.state.running.delete(issue.id);
          this.state.claimed.delete(issue.id);
          // Preserve workspace
        } else if (
          this.state.current_cycle !== null &&
          issue.cycle_id !== "" &&
          issue.cycle_id !== this.state.current_cycle.id
        ) {
          // Cycle changed
          this.logger.info(
            {
              issue_id: issue.id,
              identifier: issue.identifier,
              issue_cycle_id: issue.cycle_id,
              current_cycle_id: this.state.current_cycle.id,
            },
            "Reconciliation: issue no longer in active cycle, terminating run"
          );
          entry.abortController.abort();
          this.state.running.delete(issue.id);
          this.state.claimed.delete(issue.id);
          // Preserve workspace (issue not terminal)
        } else {
          // Update snapshot
          entry.issue = { ...entry.issue, state };
        }
      } else {
        // Neither active nor terminal: terminate, no cleanup
        this.logger.info(
          {
            issue_id: issue.id,
            identifier: issue.identifier,
            state,
          },
          "Reconciliation: issue state neither active nor terminal, terminating run"
        );
        entry.abortController.abort();
        this.state.running.delete(issue.id);
        this.state.claimed.delete(issue.id);
      }
    }
  }

  private reconcileStalledRuns(): void {
    const stall = this.config.codex.stall_timeout_ms;
    if (stall <= 0) return;

    const now = Date.now();

    for (const [issueId, entry] of this.state.running) {
      const lastEvent = entry.session?.last_codex_timestamp;
      const lastEventMs = lastEvent ? new Date(lastEvent).getTime() : new Date(entry.started_at).getTime();
      const elapsed = now - lastEventMs;

      if (elapsed > stall) {
        this.logger.warn(
          {
            issue_id: issueId,
            identifier: entry.issue_identifier,
            elapsed_ms: elapsed,
            stall_timeout_ms: stall,
          },
          "Stall detected, terminating run and scheduling retry"
        );
        entry.abortController.abort();
        this.state.running.delete(issueId);
        // Schedule retry
        if (this.state.current_cycle) {
          this.scheduleRetry(
            issueId,
            entry.issue_identifier,
            this.state.current_cycle,
            (entry.attempt ?? 0) + 1,
            "stall timeout",
            true
          );
        } else {
          this.state.claimed.delete(issueId);
        }
      }
    }
  }

  // --------------- Agent Event Handling ---------------

  private handleAgentEvent(payload: AgentEventPayload): void {
    const entry = this.state.running.get(payload.issue_id);
    if (!entry) return;

    const now = nowIso();

    // Initialize or update session
    if (payload.event === AgentRunnerEvent.SessionStarted) {
      const session_id = payload.session_id ?? "";
      const thread_id = payload.thread_id ?? "";
      const turn_id = payload.turn_id ?? "";
      entry.session = {
        session_id,
        thread_id,
        turn_id,
        codex_app_server_pid: payload.pid ?? null,
        last_codex_event: payload.event,
        last_codex_timestamp: now,
        last_codex_message: payload.data,
        codex_input_tokens: 0,
        codex_output_tokens: 0,
        codex_total_tokens: 0,
        last_reported_input_tokens: 0,
        last_reported_output_tokens: 0,
        last_reported_total_tokens: 0,
        turn_count: 0,
      };
      entry.phase = RunAttemptPhase.StreamingTurn;
    }

    // Continuation turn started: update IDs without resetting token counters
    if (payload.event === AgentRunnerEvent.TurnStarted && entry.session) {
      entry.session.turn_id = payload.turn_id ?? entry.session.turn_id;
      entry.session.session_id = payload.session_id ?? entry.session.session_id;
      entry.session.last_codex_event = payload.event;
      entry.session.last_codex_timestamp = now;
      entry.phase = RunAttemptPhase.StreamingTurn;
    }

    if (entry.session) {
      entry.session.last_codex_event = payload.event;
      entry.session.last_codex_timestamp = now;
      entry.session.last_codex_message = payload.data;

      // Token accounting (accumulate)
      if (payload.input_tokens) {
        const delta = payload.input_tokens - entry.session.last_reported_input_tokens;
        if (delta > 0) {
          entry.session.codex_input_tokens += delta;
          entry.session.codex_total_tokens += delta;
          this.state.codex_totals.input_tokens += delta;
          this.state.codex_totals.total_tokens += delta;
        }
        entry.session.last_reported_input_tokens = payload.input_tokens;
      }
      if (payload.output_tokens) {
        const delta = payload.output_tokens - entry.session.last_reported_output_tokens;
        if (delta > 0) {
          entry.session.codex_output_tokens += delta;
          entry.session.codex_total_tokens += delta;
          this.state.codex_totals.output_tokens += delta;
          this.state.codex_totals.total_tokens += delta;
        }
        entry.session.last_reported_output_tokens = payload.output_tokens;
      }

      if (payload.rate_limits) {
        this.state.codex_rate_limits = payload.rate_limits;
      }

      if (payload.event === AgentRunnerEvent.TurnCompleted) {
        entry.session.turn_count += 1;
      }
    }

    this.notifyObservers();
  }

  // --------------- Prompt Building ---------------

  private async buildPrompt(
    issue: Issue,
    cycle: Cycle,
    attempt: number | null
  ): Promise<string> {
    let template = this.promptTemplate;

    if (!template) {
      template = `You are working on an issue from the current Linear cycle in project ${this.config.tracker.project_slug}.`;
    }

    const context = {
      issue: {
        id: issue.id,
        identifier: issue.identifier,
        title: issue.title,
        description: issue.description ?? "",
        priority: issue.priority,
        state: issue.state,
        branch_name: issue.branch_name ?? "",
        url: issue.url ?? "",
        labels: issue.labels,
        project_id: issue.project_id ?? "",
        project_slug: issue.project_slug ?? this.config.tracker.project_slug,
        cycle_id: issue.cycle_id,
        cycle_name: issue.cycle_name ?? "",
        blocked_by: issue.blocked_by,
        created_at: issue.created_at ?? "",
        updated_at: issue.updated_at ?? "",
      },
      project: {
        slug: this.config.tracker.project_slug,
        name: this.config.tracker.project_slug,
      },
      cycle: {
        id: cycle.id,
        number: cycle.number,
        name: cycle.name ?? `Cycle #${cycle.number}`,
        starts_at: cycle.starts_at,
        ends_at: cycle.ends_at,
      },
      attempt: attempt ?? null,
    };

    try {
      return await this.liquid.parseAndRender(template, context);
    } catch (error) {
      throw new Error(
        `Template render failed: ${(error as Error).message}`
      );
    }
  }

  // --------------- Observability ---------------

  private notifyObservers(): void {
    this.emit("stateChanged", this.state);
  }

  getState(): OrchestratorState {
    return this.state;
  }

  // --------------- Shutdown ---------------

  async stop(): Promise<void> {
    this.stopped = true;
    this.logger.info("Orchestrator stopping");

    // Cancel tick timers
    if (this.tickHandle) clearTimeout(this.tickHandle);
    if (this.immediateTickHandle) clearImmediate(this.immediateTickHandle);

    // Terminate all running agents
    for (const entry of this.state.running.values()) {
      entry.abortController.abort();
    }

    // Cancel all retry timers
    for (const retryEntry of this.state.retry_attempts.values()) {
      clearTimeout(retryEntry.timer_handle);
    }

    this.state.running.clear();
    this.state.retry_attempts.clear();

    this.logger.info("Orchestrator stopped");
  }
}
