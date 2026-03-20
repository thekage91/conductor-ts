import type { AppState } from "../api.js";

interface StatusHeaderProps {
  state: AppState | null;
  error: string | null;
  onRefresh: () => void;
}

function formatDate(iso: string): string {
  try {
    return new Date(iso).toLocaleDateString(undefined, {
      month: "short",
      day: "numeric",
      year: "numeric",
    });
  } catch {
    return iso;
  }
}

export function StatusHeader({ state, error, onRefresh }: StatusHeaderProps) {
  const hasActiveCycle = state?.current_cycle != null;
  const statusColor = error
    ? "#f85149"
    : !hasActiveCycle
    ? "#d29922"
    : "#3fb950";
  const statusLabel = error ? "Error" : !hasActiveCycle ? "No Cycle" : "Running";

  return (
    <div style={styles.header}>
      <div style={styles.titleRow}>
        <div style={styles.titleGroup}>
          <span style={styles.title}>Conductor</span>
          <span
            style={{ ...styles.statusDot, backgroundColor: statusColor }}
            title={statusLabel}
          />
          <span style={{ ...styles.statusLabel, color: statusColor }}>
            {statusLabel}
          </span>
        </div>
        <button onClick={onRefresh} style={styles.refreshBtn} title="Force refresh">
          ↻ Refresh
        </button>
      </div>

      {state && (
        <div style={styles.meta}>
          <div style={styles.metaItem}>
            <span style={styles.metaLabel}>Project</span>
            <span style={styles.metaValue}>
              {state.project.name}{" "}
              <code style={styles.code}>{state.project.slug}</code>
            </span>
          </div>

          {state.current_cycle && (
            <div style={styles.metaItem}>
              <span style={styles.metaLabel}>Cycle</span>
              <span style={styles.metaValue}>
                #{state.current_cycle.number}{" "}
                {state.current_cycle.name
                  ? `— ${state.current_cycle.name} `
                  : ""}
                <span style={styles.dates}>
                  ({formatDate(state.current_cycle.starts_at)} →{" "}
                  {formatDate(state.current_cycle.ends_at)})
                </span>
              </span>
            </div>
          )}

          <div style={styles.countsRow}>
            <div style={styles.countBadge}>
              <span style={styles.countNum}>{state.counts.running}</span>
              <span style={styles.countLbl}>running</span>
            </div>
            <div style={styles.countBadge}>
              <span style={styles.countNum}>{state.counts.retrying}</span>
              <span style={styles.countLbl}>retrying</span>
            </div>
            <div style={styles.countBadge}>
              <span style={styles.countNum}>
                {state.codex_totals.total_tokens.toLocaleString()}
              </span>
              <span style={styles.countLbl}>tokens</span>
            </div>
            <div style={styles.countBadge}>
              <span style={styles.countNum}>
                {Math.round(state.codex_totals.seconds_running)}s
              </span>
              <span style={styles.countLbl}>agent time</span>
            </div>
          </div>
        </div>
      )}

      {error && (
        <div style={styles.errorBanner}>
          {error}
        </div>
      )}
    </div>
  );
}

const styles: Record<string, React.CSSProperties> = {
  header: {
    background: "#161b22",
    borderBottom: "1px solid #30363d",
    padding: "16px 20px",
    flexShrink: 0,
  },
  titleRow: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    marginBottom: "10px",
  },
  titleGroup: {
    display: "flex",
    alignItems: "center",
    gap: "10px",
  },
  title: {
    fontSize: "20px",
    fontWeight: "700",
    color: "#e6edf3",
  },
  statusDot: {
    width: "10px",
    height: "10px",
    borderRadius: "50%",
    display: "inline-block",
  },
  statusLabel: {
    fontSize: "13px",
    fontWeight: "500",
  },
  refreshBtn: {
    background: "#21262d",
    border: "1px solid #30363d",
    color: "#8b949e",
    padding: "4px 12px",
    borderRadius: "6px",
    cursor: "pointer",
    fontSize: "13px",
  },
  meta: {
    display: "flex",
    flexDirection: "column",
    gap: "6px",
  },
  metaItem: {
    display: "flex",
    alignItems: "baseline",
    gap: "8px",
    fontSize: "13px",
  },
  metaLabel: {
    color: "#8b949e",
    minWidth: "55px",
    fontSize: "12px",
    textTransform: "uppercase",
    letterSpacing: "0.05em",
  },
  metaValue: {
    color: "#e6edf3",
  },
  code: {
    background: "#0d1117",
    padding: "1px 6px",
    borderRadius: "4px",
    fontSize: "12px",
    color: "#79c0ff",
    fontFamily: "monospace",
  },
  dates: {
    color: "#8b949e",
    fontSize: "12px",
  },
  countsRow: {
    display: "flex",
    gap: "16px",
    marginTop: "4px",
  },
  countBadge: {
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    background: "#0d1117",
    border: "1px solid #30363d",
    borderRadius: "6px",
    padding: "4px 12px",
    minWidth: "70px",
  },
  countNum: {
    fontSize: "18px",
    fontWeight: "700",
    color: "#e6edf3",
    lineHeight: 1,
  },
  countLbl: {
    fontSize: "10px",
    color: "#8b949e",
    textTransform: "uppercase",
    letterSpacing: "0.05em",
    marginTop: "2px",
  },
  errorBanner: {
    marginTop: "8px",
    background: "#3d1f1f",
    border: "1px solid #f85149",
    borderRadius: "6px",
    padding: "8px 12px",
    color: "#f85149",
    fontSize: "13px",
  },
};
