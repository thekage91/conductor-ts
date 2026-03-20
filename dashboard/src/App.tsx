import { useState, useEffect, useRef } from "react";
import { subscribeEvents, subscribeLogs, triggerRefresh } from "./api.js";
import type { AppState, LogLine } from "./api.js";
import { StatusHeader } from "./components/StatusHeader.js";
import { TaskBoard } from "./components/TaskBoard.js";
import { LogViewer } from "./components/LogViewer.js";

const MAX_LOGS = 500;

export default function App() {
  const [state, setState] = useState<AppState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [logs, setLogs] = useState<LogLine[]>([]);
  const logsRef = useRef<LogLine[]>([]);

  useEffect(() => {
    // Subscribe to SSE state events
    const unsub = subscribeEvents((s) => {
      setState(s);
      setError(null);
    });

    return unsub;
  }, []);

  useEffect(() => {
    // Subscribe to log events
    const unsub = subscribeLogs((line) => {
      logsRef.current = [...logsRef.current, line].slice(-MAX_LOGS);
      setLogs([...logsRef.current]);
    });

    return unsub;
  }, []);

  const handleRefresh = () => {
    triggerRefresh().catch(() => {
      setError("Failed to trigger refresh");
    });
  };

  return (
    <div style={styles.app}>
      {/* Left column */}
      <div style={styles.leftCol}>
        <StatusHeader state={state} error={error} onRefresh={handleRefresh} />
        <TaskBoard
          running={state?.running ?? []}
          retrying={state?.retrying ?? []}
        />
      </div>

      {/* Right column */}
      <div style={styles.rightCol}>
        <LogViewer logs={logs} />
      </div>
    </div>
  );
}

const styles: Record<string, React.CSSProperties> = {
  app: {
    display: "flex",
    height: "100vh",
    overflow: "hidden",
  },
  leftCol: {
    display: "flex",
    flexDirection: "column",
    width: "55%",
    minWidth: "400px",
    height: "100%",
    borderRight: "1px solid #30363d",
    overflow: "hidden",
  },
  rightCol: {
    flex: 1,
    height: "100%",
    overflow: "hidden",
  },
};
