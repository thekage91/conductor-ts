// ============================================================
// Conductor TypeScript – Core Domain Types
// ============================================================

// --------------- Blocker Ref ---------------
export interface BlockerRef {
  id: string | null;
  identifier: string | null;
  state: string | null;
}

// --------------- Issue ---------------
export interface Issue {
  id: string;
  identifier: string;
  title: string;
  description: string | null;
  priority: number | null;
  state: string;
  branch_name: string | null;
  url: string | null;
  labels: string[];
  project_id: string | null;
  project_slug: string | null;
  cycle_id: string;
  cycle_name: string | null;
  blocked_by: BlockerRef[];
  created_at: string | null;
  updated_at: string | null;
}

// --------------- Cycle ---------------
export interface Cycle {
  id: string;
  number: number;
  name: string | null;
  starts_at: string;
  ends_at: string;
  is_active: boolean;
}

// --------------- Workflow Definition ---------------
export interface WorkflowDefinition {
  config: Record<string, unknown>;
  prompt_template: string;
}

// --------------- Service Config ---------------
export interface ServiceConfig {
  tracker: {
    kind: string;
    endpoint: string;
    api_key: string;
    team_key: string;
    project_slug: string;
    require_cycle: boolean;
    active_states: string[];
    terminal_states: string[];
  };
  polling: {
    interval_ms: number;
  };
  workspace: {
    root: string;
  };
  hooks: {
    after_create: string | null;
    before_run: string | null;
    after_run: string | null;
    before_remove: string | null;
    timeout_ms: number;
  };
  agent: {
    max_concurrent_agents: number;
    max_turns: number;
    max_retry_backoff_ms: number;
    max_concurrent_agents_by_state: Record<string, number>;
  };
  codex: {
    command: string;
    approval_policy: string;
    thread_sandbox: string;
    turn_sandbox_policy: string;
    turn_timeout_ms: number;
    read_timeout_ms: number;
    stall_timeout_ms: number;
  };
  server: {
    port: number | null;
  };
}

// --------------- Workspace ---------------
export interface Workspace {
  path: string;
  workspace_key: string;
  created_now: boolean;
}

// --------------- Run Attempt Phases ---------------
export enum RunAttemptPhase {
  PreparingWorkspace = "PreparingWorkspace",
  BuildingPrompt = "BuildingPrompt",
  LaunchingAgentProcess = "LaunchingAgentProcess",
  InitializingSession = "InitializingSession",
  StreamingTurn = "StreamingTurn",
  Finishing = "Finishing",
  Succeeded = "Succeeded",
  Failed = "Failed",
  TimedOut = "TimedOut",
  Stalled = "Stalled",
  CanceledByReconciliation = "CanceledByReconciliation",
}

// --------------- Live Session ---------------
export interface LiveSession {
  session_id: string;
  thread_id: string;
  turn_id: string;
  codex_app_server_pid: number | null;
  last_codex_event: string | null;
  last_codex_timestamp: string | null;
  last_codex_message: unknown;
  codex_input_tokens: number;
  codex_output_tokens: number;
  codex_total_tokens: number;
  last_reported_input_tokens: number;
  last_reported_output_tokens: number;
  last_reported_total_tokens: number;
  turn_count: number;
}

// --------------- Running Entry ---------------
export interface RunningEntry {
  issue_id: string;
  issue_identifier: string;
  issue: Issue;
  cycle_id: string;
  attempt: number | null;
  workspace_path: string;
  started_at: string;
  phase: RunAttemptPhase;
  session: LiveSession | null;
  // internal: AbortController for termination
  abortController: AbortController;
}

// --------------- Retry Entry ---------------
export interface RetryEntry {
  issue_id: string;
  identifier: string;
  cycle_id: string;
  attempt: number;
  due_at_ms: number;
  timer_handle: ReturnType<typeof setTimeout>;
  error: string | null;
}

// --------------- Codex Totals ---------------
export interface CodexTotals {
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  seconds_running: number;
}

// --------------- Rate Limits ---------------
export interface RateLimits {
  requests_limit: number | null;
  requests_remaining: number | null;
  requests_reset: string | null;
  tokens_limit: number | null;
  tokens_remaining: number | null;
  tokens_reset: string | null;
}

// --------------- Orchestrator State ---------------
export interface OrchestratorState {
  poll_interval_ms: number;
  max_concurrent_agents: number;
  current_cycle: Cycle | null;
  running: Map<string, RunningEntry>;
  claimed: Set<string>;
  retry_attempts: Map<string, RetryEntry>;
  completed: Set<string>;
  codex_totals: CodexTotals;
  codex_rate_limits: RateLimits | null;
}

// --------------- Agent Runner Events ---------------
export enum AgentRunnerEvent {
  SessionStarted = "session_started",
  TurnStarted = "turn_started",
  StartupFailed = "startup_failed",
  TurnCompleted = "turn_completed",
  TurnFailed = "turn_failed",
  TurnCancelled = "turn_cancelled",
  TurnEndedWithError = "turn_ended_with_error",
  TurnInputRequired = "turn_input_required",
  ApprovalAutoApproved = "approval_auto_approved",
  UnsupportedToolCall = "unsupported_tool_call",
  Notification = "notification",
  OtherMessage = "other_message",
  Malformed = "malformed",
}

export interface AgentEventPayload {
  event: AgentRunnerEvent;
  issue_id: string;
  data: unknown;
  session_id?: string;
  thread_id?: string;
  turn_id?: string;
  pid?: number;
  input_tokens?: number;
  output_tokens?: number;
  total_tokens?: number;
  rate_limits?: RateLimits;
  message?: string;
  error?: string;
}

// --------------- Workflow Error Types ---------------
export type WorkflowErrorKind =
  | "missing_workflow_file"
  | "workflow_parse_error"
  | "workflow_front_matter_not_a_map"
  | "template_parse_error"
  | "template_render_error";

export interface WorkflowError {
  kind: WorkflowErrorKind;
  message: string;
  cause?: unknown;
}

// --------------- Tracker Error Types ---------------
export type TrackerErrorKind =
  | "unsupported_tracker_kind"
  | "missing_tracker_api_key"
  | "missing_tracker_team_key"
  | "missing_tracker_project_slug"
  | "team_not_found"
  | "project_not_found"
  | "no_active_cycle"
  | "linear_api_request"
  | "linear_api_status"
  | "linear_graphql_errors"
  | "linear_unknown_payload"
  | "linear_missing_end_cursor";

export interface TrackerError {
  kind: TrackerErrorKind;
  message: string;
  cause?: unknown;
}

// --------------- Config Validation Error ---------------
export interface ConfigValidationError {
  field: string;
  message: string;
}

// --------------- Result types ---------------
export type Result<T, E> = { ok: true; value: T } | { ok: false; error: E };

export function ok<T>(value: T): Result<T, never> {
  return { ok: true, value };
}

export function err<E>(error: E): Result<never, E> {
  return { ok: false, error };
}
