import { useState, useEffect } from "react";
import type { RunningEntry, RetryEntry } from "../api.js";

interface TaskBoardProps {
  running: RunningEntry[];
  retrying: RetryEntry[];
}

function timeAgo(iso: string): string {
  const diff = (Date.now() - new Date(iso).getTime()) / 1000;
  if (diff < 60) return `${Math.round(diff)}s ago`;
  if (diff < 3600) return `${Math.round(diff / 60)}m ago`;
  return `${Math.round(diff / 3600)}h ago`;
}

function timeUntil(iso: string): string {
  const diff = (new Date(iso).getTime() - Date.now()) / 1000;
  if (diff <= 0) return "now";
  if (diff < 60) return `in ${Math.round(diff)}s`;
  if (diff < 3600) return `in ${Math.round(diff / 60)}m`;
  return `in ${Math.round(diff / 3600)}h`;
}

function phaseColor(phase: string): string {
  if (phase === "StreamingTurn") return "#3fb950";
  if (phase === "Succeeded") return "#3fb950";
  if (phase === "Failed") return "#f85149";
  if (phase === "TimedOut" || phase === "Stalled") return "#d29922";
  if (phase === "InitializingSession" || phase === "LaunchingAgentProcess") return "#388bfd";
  return "#8b949e";
}

function stateBadgeColor(state: string): string {
  const s = state.toLowerCase();
  if (s.includes("progress")) return "#388bfd";
  if (s === "todo") return "#8b949e";
  if (s === "done") return "#3fb950";
  return "#8b949e";
}

function RunningCard({ entry }: { entry: RunningEntry }) {
  const [, forceUpdate] = useState(0);
  useEffect(() => {
    const t = setInterval(() => forceUpdate((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, []);

  return (
    <div style={styles.card}>
      <div style={styles.cardHeader}>
        <span style={styles.identifierBadge}>{entry.issue_identifier}</span>
        <span
          style={{
            ...styles.stateBadge,
            backgroundColor: stateBadgeColor(entry.state) + "22",
            color: stateBadgeColor(entry.state),
            borderColor: stateBadgeColor(entry.state) + "55",
          }}
        >
          {entry.state}
        </span>
      </div>

      <div style={styles.cardMeta}>
        <span style={styles.metaChip}>
          <span style={styles.metaChipLabel}>project</span> {entry.project_slug}
        </span>
        <span style={styles.metaChip}>
          <span style={styles.metaChipLabel}>cycle</span>{" "}
          {entry.cycle_id.slice(0, 8)}...
        </span>
      </div>

      <div style={styles.cardRow}>
        <span style={styles.fieldLabel}>Phase</span>
        <span style={{ ...styles.fieldValue, color: phaseColor(entry.phase) }}>{entry.phase}</span>
      </div>

      {entry.session_id && (
        <div style={styles.cardRow}>
          <span style={styles.fieldLabel}>Session</span>
          <code style={styles.fieldCode}>{entry.session_id}</code>
        </div>
      )}

      <div style={styles.cardRow}>
        <span style={styles.fieldLabel}>Turns</span>
        <span style={styles.fieldValue}>{entry.turn_count}</span>
        <span style={styles.fieldSep} />
        <span style={styles.fieldLabel}>Last event</span>
        <span style={styles.fieldValue}>{entry.last_event ?? "—"}</span>
      </div>

      <div style={styles.cardRow}>
        <span style={styles.fieldLabel}>Tokens</span>
        <span style={styles.fieldValue}>
          {entry.tokens.input_tokens.toLocaleString()} in /{" "}
          {entry.tokens.output_tokens.toLocaleString()} out /{" "}
          {entry.tokens.total_tokens.toLocaleString()} total
        </span>
      </div>

      <div style={styles.cardRow}>
        <span style={styles.fieldLabel}>Started</span>
        <span style={styles.fieldValue}>{timeAgo(entry.started_at)}</span>
        {entry.last_event_at && (
          <>
            <span style={styles.fieldSep} />
            <span style={styles.fieldLabel}>Last activity</span>
            <span style={styles.fieldValue}>{timeAgo(entry.last_event_at)}</span>
          </>
        )}
      </div>

      {entry.last_message && (
        <div style={styles.lastMessage}>{entry.last_message.slice(0, 200)}</div>
      )}
    </div>
  );
}

function RetryCard({ entry }: { entry: RetryEntry }) {
  const [, forceUpdate] = useState(0);
  useEffect(() => {
    const t = setInterval(() => forceUpdate((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, []);

  return (
    <div style={{ ...styles.card, ...styles.retryCard }}>
      <div style={styles.cardHeader}>
        <span style={styles.identifierBadge}>{entry.issue_identifier}</span>
        <span style={styles.attemptBadge}>attempt #{entry.attempt}</span>
        <span style={styles.dueBadge}>{timeUntil(entry.due_at)}</span>
      </div>
      {entry.error && (
        <div style={styles.retryError}>{entry.error}</div>
      )}
    </div>
  );
}

export function TaskBoard({ running, retrying }: TaskBoardProps) {
  return (
    <div style={styles.board}>
      <section style={styles.section}>
        <div style={styles.sectionHeader}>
          <span style={styles.sectionTitle}>Running</span>
          <span style={styles.sectionCount}>{running.length}</span>
        </div>
        {running.length === 0 ? (
          <div style={styles.empty}>No agents running</div>
        ) : (
          running.map((entry) => (
            <RunningCard key={entry.issue_id} entry={entry} />
          ))
        )}
      </section>

      <section style={styles.section}>
        <div style={styles.sectionHeader}>
          <span style={styles.sectionTitle}>Retry Queue</span>
          <span style={styles.sectionCount}>{retrying.length}</span>
        </div>
        {retrying.length === 0 ? (
          <div style={styles.empty}>No retries scheduled</div>
        ) : (
          retrying.map((entry) => (
            <RetryCard key={entry.issue_id} entry={entry} />
          ))
        )}
      </section>
    </div>
  );
}

const styles: Record<string, React.CSSProperties> = {
  board: {
    flex: 1,
    overflowY: "auto",
    padding: "12px 16px",
  },
  section: {
    marginBottom: "20px",
  },
  sectionHeader: {
    display: "flex",
    alignItems: "center",
    gap: "8px",
    marginBottom: "10px",
  },
  sectionTitle: {
    fontSize: "12px",
    fontWeight: "600",
    textTransform: "uppercase",
    letterSpacing: "0.06em",
    color: "#8b949e",
  },
  sectionCount: {
    background: "#21262d",
    border: "1px solid #30363d",
    borderRadius: "10px",
    padding: "1px 7px",
    fontSize: "11px",
    color: "#8b949e",
  },
  card: {
    background: "#161b22",
    border: "1px solid #30363d",
    borderRadius: "8px",
    padding: "12px 14px",
    marginBottom: "8px",
  },
  retryCard: {
    borderColor: "#d2992255",
  },
  cardHeader: {
    display: "flex",
    alignItems: "center",
    gap: "8px",
    marginBottom: "8px",
    flexWrap: "wrap",
  },
  identifierBadge: {
    background: "#388bfd22",
    border: "1px solid #388bfd55",
    color: "#79c0ff",
    borderRadius: "4px",
    padding: "1px 8px",
    fontSize: "12px",
    fontWeight: "600",
    fontFamily: "monospace",
  },
  stateBadge: {
    borderRadius: "4px",
    padding: "1px 8px",
    fontSize: "11px",
    border: "1px solid",
    fontWeight: "500",
  },
  attemptBadge: {
    background: "#21262d",
    border: "1px solid #30363d",
    color: "#8b949e",
    borderRadius: "4px",
    padding: "1px 8px",
    fontSize: "11px",
  },
  dueBadge: {
    background: "#d2992222",
    border: "1px solid #d2992255",
    color: "#d29922",
    borderRadius: "4px",
    padding: "1px 8px",
    fontSize: "11px",
    marginLeft: "auto",
  },
  cardMeta: {
    display: "flex",
    gap: "8px",
    marginBottom: "6px",
    flexWrap: "wrap",
  },
  metaChip: {
    background: "#0d1117",
    border: "1px solid #21262d",
    borderRadius: "4px",
    padding: "1px 8px",
    fontSize: "11px",
    color: "#8b949e",
    fontFamily: "monospace",
  },
  metaChipLabel: {
    color: "#6e7681",
    marginRight: "3px",
  },
  cardRow: {
    display: "flex",
    alignItems: "center",
    gap: "6px",
    marginBottom: "4px",
    fontSize: "12px",
    flexWrap: "wrap",
  },
  fieldLabel: {
    color: "#6e7681",
    fontSize: "11px",
    textTransform: "uppercase",
    letterSpacing: "0.04em",
  },
  fieldValue: {
    color: "#c9d1d9",
    fontSize: "12px",
  },
  fieldCode: {
    color: "#79c0ff",
    fontSize: "11px",
    fontFamily: "monospace",
    background: "#0d1117",
    padding: "1px 5px",
    borderRadius: "3px",
  },
  fieldSep: {
    width: "1px",
    height: "12px",
    background: "#30363d",
    margin: "0 4px",
  },
  lastMessage: {
    marginTop: "8px",
    padding: "8px 10px",
    background: "#0d1117",
    borderRadius: "4px",
    fontSize: "11px",
    color: "#8b949e",
    fontFamily: "monospace",
    wordBreak: "break-word",
    maxHeight: "80px",
    overflowY: "auto",
  },
  retryError: {
    background: "#3d1f1f",
    borderRadius: "4px",
    padding: "6px 10px",
    fontSize: "12px",
    color: "#f85149",
    fontFamily: "monospace",
    wordBreak: "break-word",
  },
  empty: {
    color: "#6e7681",
    fontSize: "13px",
    padding: "12px 4px",
    fontStyle: "italic",
  },
};
