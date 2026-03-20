// ============================================================
// Conductor TypeScript – Agent Runner (Codex App-Server JSON-RPC)
// ============================================================

import { spawn } from "node:child_process";
import type { Logger } from "pino";
import type { AgentEventPayload, RateLimits } from "./types.js";
import { AgentRunnerEvent } from "./types.js";

export interface TurnContinuation {
  continue: boolean;
  nextPrompt?: string;
}

interface AgentRunnerOptions {
  command: string;
  workspacePath: string;
  prompt: string;
  identifier: string;
  title: string;
  readTimeoutMs: number;
  turnTimeoutMs: number;
  maxTurns: number;
  approvalPolicy: string;
  sandboxPolicy: string;
  logger: Logger;
  onEvent: (payload: AgentEventPayload) => void;
  issueId: string;
  abortSignal: AbortSignal;
  /**
   * Called after each turn/completed. Return { continue: true, nextPrompt } to run
   * another turn in the same session. Return { continue: false } to stop.
   * Omitting this callback stops after the first turn.
   */
  onTurnCompleted?: (turnNumber: number) => Promise<TurnContinuation>;
}

interface JsonRpcResponse {
  id?: number;
  method?: string;
  result?: unknown;
  error?: { code: number; message: string };
  params?: unknown;
}

/**
 * Parse token usage from a message object.
 */
function extractTokens(msg: Record<string, unknown>): {
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
} {
  const usage = msg["usage"] as Record<string, unknown> | null | undefined;
  if (!usage) return { input_tokens: 0, output_tokens: 0, total_tokens: 0 };
  return {
    input_tokens: (usage["input_tokens"] as number) ?? 0,
    output_tokens: (usage["output_tokens"] as number) ?? 0,
    total_tokens: (usage["total_tokens"] as number) ?? 0,
  };
}

function extractRateLimits(msg: Record<string, unknown>): RateLimits | null {
  const rl = msg["rateLimits"] as Record<string, unknown> | null | undefined;
  if (!rl) return null;
  return {
    requests_limit: (rl["requestsLimit"] as number | null) ?? null,
    requests_remaining: (rl["requestsRemaining"] as number | null) ?? null,
    requests_reset: (rl["requestsReset"] as string | null) ?? null,
    tokens_limit: (rl["tokensLimit"] as number | null) ?? null,
    tokens_remaining: (rl["tokensRemaining"] as number | null) ?? null,
    tokens_reset: (rl["tokensReset"] as string | null) ?? null,
  };
}

/**
 * Run a codex app-server session for one issue attempt.
 * Supports multiple turns within the same session via the onTurnCompleted callback.
 * Resolves when all turns complete or the session ends (turn_completed/failed/cancelled).
 */
export async function runAgentSession(
  opts: AgentRunnerOptions
): Promise<void> {
  const {
    command,
    workspacePath,
    title,
    readTimeoutMs,
    turnTimeoutMs,
    maxTurns,
    approvalPolicy,
    sandboxPolicy,
    logger,
    onEvent,
    issueId,
    abortSignal,
  } = opts;

  return new Promise<void>((resolve, reject) => {
    if (abortSignal.aborted) {
      reject(new Error("Aborted before start"));
      return;
    }

    let proc: ReturnType<typeof spawn>;
    try {
      proc = spawn("bash", ["-lc", command], {
        cwd: workspacePath,
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env },
      });
    } catch (spawnError) {
      onEvent({
        event: AgentRunnerEvent.StartupFailed,
        issue_id: issueId,
        data: null,
        error: `Failed to spawn: ${(spawnError as Error).message}`,
      });
      reject(spawnError);
      return;
    }

    const pid = proc.pid;

    // Session state
    let threadId: string | null = null;
    let turnId: string | null = null;
    let sessionId: string | null = null;

    // Startup handshake flags
    let initResponseReceived = false;
    let threadStartReceived = false;

    // Multi-turn tracking
    let turnNumber = 0;            // 1-based, incremented when each turn/start is confirmed
    let pendingTurnStartId: number | null = null;  // ID of the current turn/start request awaiting response

    // Request ID counter (1=init, 2=thread/start, 3=first turn/start, 4+=continuation)
    let nextId = 1;

    let done = false;

    // Line buffer for stdout
    let stdoutBuffer = "";

    // Timeouts
    let readTimeoutHandle: ReturnType<typeof setTimeout> | null = null;
    let turnTimeoutHandle: ReturnType<typeof setTimeout> | null = null;

    const clearAllTimeouts = () => {
      if (readTimeoutHandle) { clearTimeout(readTimeoutHandle); readTimeoutHandle = null; }
      if (turnTimeoutHandle) { clearTimeout(turnTimeoutHandle); turnTimeoutHandle = null; }
    };

    const abort = (reason: string) => {
      if (done) return;
      done = true;
      clearAllTimeouts();
      try {
        if (threadId && turnId) {
          sendMessage({ id: nextId++, method: "turn/cancel", params: { threadId, turnId } });
        }
        if (threadId) {
          sendMessage({ id: nextId++, method: "thread/stop", params: { threadId } });
        }
        proc.kill("SIGTERM");
        setTimeout(() => { if (!proc.killed) proc.kill("SIGKILL"); }, 2000);
      } catch {
        // ignore
      }
      reject(new Error(reason));
    };

    const succeed = () => {
      if (done) return;
      done = true;
      clearAllTimeouts();
      try {
        if (threadId) {
          sendMessage({ id: nextId++, method: "thread/stop", params: { threadId } });
        }
        proc.kill("SIGTERM");
        setTimeout(() => { if (!proc.killed) proc.kill("SIGKILL"); }, 2000);
      } catch {
        // ignore
      }
      resolve();
    };

    // Abort signal listener
    const abortListener = () => abort("Aborted by orchestrator");
    abortSignal.addEventListener("abort", abortListener);

    const sendMessage = (msg: object) => {
      try {
        proc.stdin?.write(JSON.stringify(msg) + "\n");
      } catch {
        // ignore write errors after process exits
      }
    };

    const startReadTimeout = () => {
      if (readTimeoutHandle) clearTimeout(readTimeoutHandle);
      readTimeoutHandle = setTimeout(() => {
        readTimeoutHandle = null;
        logger.error({ issue_id: issueId }, "Read timeout during startup");
        onEvent({
          event: AgentRunnerEvent.StartupFailed,
          issue_id: issueId,
          data: null,
          error: "Read timeout during startup",
        });
        abort("Read timeout");
      }, readTimeoutMs);
    };

    const startTurnTimeout = () => {
      if (readTimeoutHandle) { clearTimeout(readTimeoutHandle); readTimeoutHandle = null; }
      if (turnTimeoutHandle) { clearTimeout(turnTimeoutHandle); }
      turnTimeoutHandle = setTimeout(() => {
        turnTimeoutHandle = null;
        logger.error({ issue_id: issueId, turn: turnNumber }, "Turn timeout exceeded");
        onEvent({
          event: AgentRunnerEvent.TurnFailed,
          issue_id: issueId,
          data: null,
          error: "Turn timeout",
        });
        abort("Turn timeout");
      }, turnTimeoutMs);
    };

    /**
     * Send the next turn/start for the given prompt, updating pendingTurnStartId.
     */
    const sendNextTurn = (prompt: string) => {
      const id = nextId++;
      pendingTurnStartId = id;
      startReadTimeout();
      sendMessage({
        id,
        method: "turn/start",
        params: {
          threadId,
          input: [{ type: "text", text: prompt }],
          cwd: workspacePath,
          title,
          approvalPolicy,
          sandboxPolicy: { type: sandboxPolicy },
        },
      });
    };

    /**
     * Handle turn/completed: decide whether to continue or succeed.
     * This is async because the onTurnCompleted callback may do I/O.
     */
    const handleTurnCompleted = async (params: Record<string, unknown>, tokens: { input_tokens: number; output_tokens: number; total_tokens: number }, rateLimits: RateLimits | null) => {
      // Clear turn timeout while we decide whether to continue
      if (turnTimeoutHandle) { clearTimeout(turnTimeoutHandle); turnTimeoutHandle = null; }

      onEvent({
        event: AgentRunnerEvent.TurnCompleted,
        issue_id: issueId,
        data: params,
        session_id: sessionId ?? undefined,
        input_tokens: tokens.input_tokens,
        output_tokens: tokens.output_tokens,
        total_tokens: tokens.total_tokens,
        rate_limits: rateLimits ?? undefined,
      });

      if (done) return;

      const canContinue = opts.onTurnCompleted && turnNumber < maxTurns;

      if (!canContinue) {
        succeed();
        return;
      }

      let continuation: TurnContinuation;
      try {
        continuation = await opts.onTurnCompleted!(turnNumber);
      } catch (cbErr) {
        logger.warn({ issue_id: issueId, err: (cbErr as Error).message }, "onTurnCompleted callback threw, stopping session");
        succeed();
        return;
      }

      if (done) return;

      if (!continuation.continue || !continuation.nextPrompt) {
        succeed();
        return;
      }

      // Start the next turn with same threadId
      logger.debug({ issue_id: issueId, turn: turnNumber + 1 }, "Starting continuation turn");
      sendNextTurn(continuation.nextPrompt);
    };

    // Send startup messages
    startReadTimeout();
    sendMessage({
      id: nextId++,   // id=1
      method: "initialize",
      params: {
        clientInfo: { name: "conductor-cycle", version: "1.0" },
        capabilities: {},
      },
    });

    const processLine = (line: string) => {
      if (!line.trim()) return;

      let msg: JsonRpcResponse;
      try {
        msg = JSON.parse(line) as JsonRpcResponse;
      } catch {
        onEvent({
          event: AgentRunnerEvent.Malformed,
          issue_id: issueId,
          data: line,
          error: "Failed to parse JSON line",
        });
        return;
      }

      const msgRecord = msg as Record<string, unknown>;
      const tokens = extractTokens(msgRecord);
      const rateLimits = extractRateLimits(msgRecord);

      // --------------- Startup handshake ---------------

      // initialize response (id=1)
      if (msg.id === 1 && msg.result !== undefined) {
        if (initResponseReceived) return;
        initResponseReceived = true;
        if (readTimeoutHandle) { clearTimeout(readTimeoutHandle); readTimeoutHandle = null; }

        sendMessage({ method: "initialized", params: {} });

        // thread/start (id=2)
        startReadTimeout();
        sendMessage({
          id: nextId++,   // id=2
          method: "thread/start",
          params: {
            approvalPolicy,
            sandbox: sandboxPolicy,
            cwd: workspacePath,
          },
        });
        return;
      }

      // thread/start response (id=2)
      if (msg.id === 2 && msg.result !== undefined) {
        if (threadStartReceived) return;
        threadStartReceived = true;
        if (readTimeoutHandle) { clearTimeout(readTimeoutHandle); readTimeoutHandle = null; }

        const result = msg.result as Record<string, unknown>;
        threadId = result["threadId"] as string;

        if (!threadId) {
          logger.error({ issue_id: issueId }, "No threadId in thread/start response");
          onEvent({
            event: AgentRunnerEvent.StartupFailed,
            issue_id: issueId,
            data: msg.result,
            error: "No threadId in thread/start response",
          });
          abort("No threadId");
          return;
        }

        // Send first turn/start (id=3)
        sendNextTurn(opts.prompt);
        return;
      }

      // turn/start response (matches current pending turn/start ID)
      if (
        pendingTurnStartId !== null &&
        msg.id === pendingTurnStartId &&
        msg.result !== undefined
      ) {
        const prevPendingId = pendingTurnStartId;
        pendingTurnStartId = null;

        if (readTimeoutHandle) { clearTimeout(readTimeoutHandle); readTimeoutHandle = null; }

        const result = msg.result as Record<string, unknown>;
        const newTurnId = result["turnId"] as string;

        if (!newTurnId) {
          logger.error({ issue_id: issueId, request_id: prevPendingId }, "No turnId in turn/start response");
          onEvent({
            event: AgentRunnerEvent.StartupFailed,
            issue_id: issueId,
            data: msg.result,
            error: "No turnId in turn/start response",
          });
          abort("No turnId");
          return;
        }

        turnId = newTurnId;
        sessionId = `${threadId}-${turnId}`;
        turnNumber++;

        if (turnNumber === 1) {
          // First turn: emit SessionStarted (initializes session + token counters)
          onEvent({
            event: AgentRunnerEvent.SessionStarted,
            issue_id: issueId,
            data: msg.result,
            session_id: sessionId,
            thread_id: threadId!,
            turn_id: turnId,
            pid,
          });
        } else {
          // Continuation turn: emit TurnStarted (updates session IDs without resetting counters)
          onEvent({
            event: AgentRunnerEvent.TurnStarted,
            issue_id: issueId,
            data: msg.result,
            session_id: sessionId,
            thread_id: threadId!,
            turn_id: turnId,
          });
        }

        // Start turn timeout for the active turn
        startTurnTimeout();
        return;
      }

      // --------------- Error responses ---------------

      if (msg.id !== undefined && msg.error !== undefined) {
        const errorMsg = `RPC error for id=${msg.id}: ${msg.error.message}`;
        logger.error({ issue_id: issueId, rpc_error: msg.error }, errorMsg);
        if (turnNumber === 0) {
          // Still in startup phase
          onEvent({
            event: AgentRunnerEvent.StartupFailed,
            issue_id: issueId,
            data: msg.error,
            error: errorMsg,
          });
          abort(errorMsg);
        } else {
          onEvent({
            event: AgentRunnerEvent.TurnEndedWithError,
            issue_id: issueId,
            data: msg.error,
            session_id: sessionId ?? undefined,
            error: errorMsg,
          });
        }
        return;
      }

      // --------------- Streaming messages (method-based notifications) ---------------

      if (msg.method) {
        const params = (msg.params ?? {}) as Record<string, unknown>;

        // Reset turn timeout on any activity during an active turn
        if (turnNumber > 0 && pendingTurnStartId === null && !done) {
          startTurnTimeout();
        }

        onEvent({
          event: AgentRunnerEvent.OtherMessage,
          issue_id: issueId,
          data: msg,
          session_id: sessionId ?? undefined,
          input_tokens: tokens.input_tokens,
          output_tokens: tokens.output_tokens,
          total_tokens: tokens.total_tokens,
          rate_limits: rateLimits ?? undefined,
        });

        switch (msg.method) {
          case "turn/completed": {
            // async path — must not call succeed() synchronously here
            handleTurnCompleted(params, tokens, rateLimits).catch((err) => {
              logger.error({ issue_id: issueId, err }, "Error handling turn/completed");
              if (!done) abort("Internal error in turn/completed handler");
            });
            break;
          }

          case "turn/failed": {
            const errorStr =
              typeof params["error"] === "string"
                ? params["error"]
                : JSON.stringify(params["error"] ?? "turn/failed");
            onEvent({
              event: AgentRunnerEvent.TurnFailed,
              issue_id: issueId,
              data: params,
              session_id: sessionId ?? undefined,
              error: errorStr,
            });
            abort(errorStr);
            break;
          }

          case "turn/cancelled": {
            onEvent({
              event: AgentRunnerEvent.TurnCancelled,
              issue_id: issueId,
              data: params,
              session_id: sessionId ?? undefined,
            });
            abort("Turn cancelled");
            break;
          }

          case "turn/inputRequired": {
            // Auto-respond to avoid stalling
            onEvent({
              event: AgentRunnerEvent.TurnInputRequired,
              issue_id: issueId,
              data: params,
              session_id: sessionId ?? undefined,
              message: "Auto-responding to input required",
            });
            if (threadId && turnId) {
              sendMessage({
                id: nextId++,
                method: "turn/input",
                params: {
                  threadId,
                  turnId,
                  input: [
                    {
                      type: "text",
                      text: "Please continue with the task. Use your best judgment to proceed.",
                    },
                  ],
                },
              });
            }
            break;
          }

          case "tool/approvalRequired": {
            // Auto-approve tool calls
            const approvalId = params["approvalId"] as string | undefined;
            onEvent({
              event: AgentRunnerEvent.ApprovalAutoApproved,
              issue_id: issueId,
              data: params,
              session_id: sessionId ?? undefined,
            });
            if (approvalId && threadId) {
              sendMessage({
                id: nextId++,
                method: "tool/approvalResponse",
                params: {
                  threadId,
                  approvalId,
                  approved: true,
                },
              });
            }
            break;
          }

          case "notification": {
            onEvent({
              event: AgentRunnerEvent.Notification,
              issue_id: issueId,
              data: params,
              session_id: sessionId ?? undefined,
              message: typeof params["message"] === "string" ? params["message"] : undefined,
            });
            break;
          }

          default: {
            // Already emitted OtherMessage above
            break;
          }
        }
      }
    };

    // Stdout processing
    proc.stdout?.on("data", (chunk: Buffer) => {
      stdoutBuffer += chunk.toString("utf-8");
      const lines = stdoutBuffer.split("\n");
      stdoutBuffer = lines.pop() ?? "";
      for (const line of lines) {
        processLine(line);
      }
    });

    proc.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf-8").trim();
      if (text) {
        logger.debug({ issue_id: issueId, stderr: text }, "Codex stderr");
      }
    });

    proc.on("error", (error) => {
      logger.error({ issue_id: issueId, error: error.message }, "Process error");
      if (!done) {
        onEvent({
          event: AgentRunnerEvent.StartupFailed,
          issue_id: issueId,
          data: null,
          error: error.message,
        });
        abort(`Process error: ${error.message}`);
      }
    });

    proc.on("close", (code) => {
      abortSignal.removeEventListener("abort", abortListener);
      clearAllTimeouts();

      // Process any remaining buffer
      if (stdoutBuffer.trim()) {
        processLine(stdoutBuffer);
        stdoutBuffer = "";
      }

      if (!done) {
        done = true;
        const reason = `Process exited with code ${code ?? "null"}`;
        logger.warn({ issue_id: issueId, exit_code: code }, reason);
        reject(new Error(reason));
      }
    });
  });
}

/**
 * Stop a running session gracefully by signaling the abort controller.
 */
export class AgentSessionHandle {
  private abortController: AbortController;
  readonly signal: AbortSignal;

  constructor() {
    this.abortController = new AbortController();
    this.signal = this.abortController.signal;
  }

  stop(): void {
    this.abortController.abort();
  }

  get aborted(): boolean {
    return this.abortController.signal.aborted;
  }
}

export { AgentRunnerEvent };
