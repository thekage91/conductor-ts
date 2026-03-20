import { useState, useEffect, useRef } from "react";
import type { LogLine } from "../api.js";

interface LogViewerProps {
  logs: LogLine[];
}

const LEVEL_COLORS: Record<string, string> = {
  trace: "#6e7681",
  debug: "#8b949e",
  info: "#58a6ff",
  warn: "#d29922",
  error: "#f85149",
  fatal: "#ff7b72",
};

const LEVEL_BG: Record<string, string> = {
  trace: "transparent",
  debug: "transparent",
  info: "transparent",
  warn: "#d2992211",
  error: "#f8514911",
  fatal: "#ff7b7211",
};

function formatTime(ts: number): string {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

const LEVELS = ["trace", "debug", "info", "warn", "error", "fatal"];

export function LogViewer({ logs }: LogViewerProps) {
  const [minLevel, setMinLevel] = useState("info");
  const [search, setSearch] = useState("");
  const [autoScroll, setAutoScroll] = useState(true);
  const bottomRef = useRef<HTMLDivElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  const levelOrder = LEVELS.indexOf(minLevel);
  const filtered = logs.filter((line) => {
    const order = LEVELS.indexOf(line.level);
    if (order < levelOrder) return false;
    if (search && !line.msg.toLowerCase().includes(search.toLowerCase()))
      return false;
    return true;
  });

  useEffect(() => {
    if (autoScroll && bottomRef.current) {
      bottomRef.current.scrollIntoView({ behavior: "smooth" });
    }
  }, [filtered.length, autoScroll]);

  const handleScroll = () => {
    const el = containerRef.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
    setAutoScroll(atBottom);
  };

  return (
    <div style={styles.container}>
      <div style={styles.toolbar}>
        <span style={styles.toolbarTitle}>Logs</span>
        <div style={styles.levelFilter}>
          {LEVELS.map((lvl) => (
            <button
              key={lvl}
              onClick={() => setMinLevel(lvl)}
              style={{
                ...styles.levelBtn,
                ...(minLevel === lvl
                  ? {
                      background: LEVEL_COLORS[lvl] + "33",
                      border: `1px solid ${LEVEL_COLORS[lvl]}66`,
                      color: LEVEL_COLORS[lvl],
                    }
                  : {}),
              }}
            >
              {lvl}
            </button>
          ))}
        </div>
        <input
          type="text"
          placeholder="Search..."
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          style={styles.searchInput}
        />
        <span style={styles.autoScrollLabel}>
          {autoScroll ? "↓ Auto" : "⏸ Paused"}
        </span>
      </div>

      <div
        ref={containerRef}
        style={styles.logContainer}
        onScroll={handleScroll}
      >
        {filtered.length === 0 && (
          <div style={styles.empty}>No log lines</div>
        )}
        {filtered.map((line, idx) => (
          <div
            key={idx}
            style={{
              ...styles.logLine,
              background: LEVEL_BG[line.level] ?? "transparent",
            }}
          >
            <span style={styles.timestamp}>{formatTime(line.time)}</span>
            <span
              style={{
                ...styles.levelTag,
                color: LEVEL_COLORS[line.level] ?? "#8b949e",
              }}
            >
              {line.level.toUpperCase().padEnd(5)}
            </span>
            <span style={styles.msg}>{line.msg}</span>
            {line["issue_identifier"] != null && (
              <span style={styles.tag}>{String(line["issue_identifier"])}</span>
            )}
          </div>
        ))}
        <div ref={bottomRef} />
      </div>
    </div>
  );
}

const styles: Record<string, React.CSSProperties> = {
  container: {
    display: "flex",
    flexDirection: "column",
    height: "100%",
    background: "#0d1117",
    borderLeft: "1px solid #30363d",
  },
  toolbar: {
    display: "flex",
    alignItems: "center",
    gap: "8px",
    padding: "8px 12px",
    background: "#161b22",
    borderBottom: "1px solid #30363d",
    flexShrink: 0,
    flexWrap: "wrap",
  },
  toolbarTitle: {
    fontSize: "12px",
    fontWeight: "600",
    textTransform: "uppercase",
    letterSpacing: "0.06em",
    color: "#8b949e",
    marginRight: "4px",
  },
  levelFilter: {
    display: "flex",
    gap: "3px",
  },
  levelBtn: {
    background: "transparent",
    border: "1px solid #30363d",
    color: "#8b949e",
    padding: "2px 8px",
    borderRadius: "4px",
    cursor: "pointer",
    fontSize: "11px",
    fontFamily: "monospace",
  },
  searchInput: {
    background: "#0d1117",
    border: "1px solid #30363d",
    color: "#e6edf3",
    padding: "3px 10px",
    borderRadius: "4px",
    fontSize: "12px",
    outline: "none",
    flex: 1,
    minWidth: "80px",
  },
  autoScrollLabel: {
    fontSize: "11px",
    color: "#8b949e",
    marginLeft: "auto",
    whiteSpace: "nowrap",
  },
  logContainer: {
    flex: 1,
    overflowY: "auto",
    fontFamily: "monospace",
    fontSize: "11.5px",
    padding: "4px 0",
  },
  logLine: {
    display: "flex",
    alignItems: "baseline",
    gap: "8px",
    padding: "1.5px 12px",
    lineHeight: "1.6",
    minHeight: "20px",
    wordBreak: "break-word",
  },
  timestamp: {
    color: "#484f58",
    flexShrink: 0,
    fontSize: "11px",
  },
  levelTag: {
    flexShrink: 0,
    fontWeight: "700",
    letterSpacing: "0.02em",
    fontSize: "10.5px",
    minWidth: "40px",
  },
  msg: {
    color: "#c9d1d9",
    flex: 1,
  },
  tag: {
    background: "#388bfd22",
    border: "1px solid #388bfd44",
    color: "#79c0ff",
    borderRadius: "3px",
    padding: "0 5px",
    fontSize: "10px",
    flexShrink: 0,
  },
  empty: {
    color: "#6e7681",
    padding: "12px",
    fontSize: "12px",
    fontStyle: "italic",
    fontFamily: "sans-serif",
  },
};
