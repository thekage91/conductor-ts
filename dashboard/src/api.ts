// ============================================================
// Conductor Dashboard – API Client
// ============================================================

export interface TokenCounts {
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
}

export interface RunningEntry {
  issue_id: string;
  issue_identifier: string;
  project_slug: string;
  cycle_id: string;
  state: string;
  phase: string;
  session_id: string | null;
  turn_count: number;
  last_event: string | null;
  last_message: string;
  started_at: string;
  last_event_at: string | null;
  tokens: TokenCounts;
}

export interface RetryEntry {
  issue_id: string;
  issue_identifier: string;
  cycle_id: string;
  attempt: number;
  due_at: string;
  error: string | null;
}

export interface Cycle {
  id: string;
  number: number;
  name: string | null;
  starts_at: string;
  ends_at: string;
  is_active: boolean;
}

export interface CodexTotals {
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  seconds_running: number;
}

export interface AppState {
  generated_at: string;
  project: { slug: string; name: string };
  current_cycle: Cycle | null;
  counts: { running: number; retrying: number };
  running: RunningEntry[];
  retrying: RetryEntry[];
  codex_totals: CodexTotals;
  rate_limits: unknown;
}

export interface LogLine {
  level: string;
  time: number;
  msg: string;
  [key: string]: unknown;
}

export async function fetchState(): Promise<AppState> {
  const res = await fetch("/api/v1/state");
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json() as Promise<AppState>;
}

export function subscribeEvents(
  callback: (state: AppState) => void
): () => void {
  const es = new EventSource("/api/v1/events");
  es.onmessage = (e) => {
    try {
      const data = JSON.parse(e.data as string) as AppState;
      callback(data);
    } catch {
      // ignore parse errors
    }
  };
  es.onerror = () => {
    // Reconnect is automatic with EventSource
  };
  return () => es.close();
}

export function subscribeLogs(callback: (line: LogLine) => void): () => void {
  const es = new EventSource("/api/v1/logs");
  es.onmessage = (e) => {
    try {
      const line = JSON.parse(e.data as string) as LogLine;
      callback(line);
    } catch {
      // ignore parse errors
    }
  };
  return () => es.close();
}

export async function triggerRefresh(): Promise<void> {
  await fetch("/api/v1/refresh", { method: "POST" });
}
