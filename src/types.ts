/** Minimal subset of the pi RPC protocol that the daemon relies on. */

/** JSONL reply to a command sent over the pi RPC stdin pipe. */
export interface RpcResponse {
  id?: string;
  type: "response";
  command: string;
  success: boolean;
  data?: any;
  error?: string;
}

export interface PiSessionState {
  model?: { provider?: string; id?: string; name?: string };
  thinkingLevel?: string;
  isStreaming: boolean;
  isCompacting?: boolean;
  steeringMode?: string;
  followUpMode?: string;
  sessionFile?: string;
  sessionId: string;
  sessionName?: string;
  autoCompactionEnabled?: boolean;
  messageCount?: number;
  pendingMessageCount?: number;
}

export interface PiSessionStats {
  sessionFile?: string;
  sessionId?: string;
  userMessages?: number;
  assistantMessages?: number;
  toolCalls?: number;
  totalMessages?: number;
  tokens?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; total?: number };
  cost?: number;
  contextUsage?: { tokens: number | null; contextWindow: number; percent: number | null };
}

/** Any event emitted by a pi session. `type` decides how it is handled. */
export interface PiEvent {
  type: string;
  [key: string]: any;
}

type UiMethod = "select" | "confirm" | "input" | "editor" | "notify" | string;

/** A pi extension asking a human to answer. The daemon forwards these to Codex. */
export interface UiRequest {
  type: "extension_ui_request";
  id: string;
  method: UiMethod;
  title?: string;
  message?: string;
  options?: string[];
  placeholder?: string;
  prefill?: string;
  timeout?: number;
  [key: string]: any;
}

export interface UiResponse {
  type: "extension_ui_response";
  id: string;
  value?: string;
  confirmed?: boolean;
  cancelled?: boolean;
}


/** Classification Codex must give a delegated task; design/security must not be delegated. */
type TaskType = "mechanical" | "feature" | "refactor" | "debug" | "design" | "security";

/** Assigned work, not a measure of actual code contribution. */
export const WORKSTREAM_PURPOSES = ["implementation", "review", "investigation"] as const;
export type WorkstreamPurpose = typeof WORKSTREAM_PURPOSES[number];

/** Runner selection for a worker: the pinned pi CLI or an ACP agent. */
export interface WorkerRunnerSpec {
  kind: "pi" | "acp";
  /** ACP agent command (argv). Defaults to PI_COFFEE_ACP_COMMAND. */
  command?: string[];
  /** Extra non-secret environment for the runner. */
  env?: Record<string, string>;
}

/** One command in the verification chain, run sequentially in the merged candidate. */
export interface ValidatorSpec {
  /** Unique, stable id: lower-case letters/digits, `_` or `-`, max 64. Used for evidence folders. */
  id: string;
  /** Shell command executed in the candidate worktree. */
  command: string;
  /** A required failure blocks integration (default true). */
  required?: boolean;
  /** Per-validator timeout; defaults to PI_COFFEE_VALIDATOR_TIMEOUT_MS. */
  timeoutMs?: number;
  /** Worktree-relative glob patterns copied into the evidence bundle after the run. */
  artifacts?: string[];
  /** Extra environment variables for this validator only (non-secret values). */
  env?: Record<string, string>;
}

/** Structured delegation contract the coordinator hands to a worker. */
export interface DelegationSpec {
  /** Stable identifiers within one repository and coordination scope. */
  demand_id?: string;
  work_item?: string;
  /** One unambiguous sentence: what must be true when done. */
  goal: string;
  /** Worktree-relative paths/files the worker may touch. Everything else is out of scope. */
  scope: string[];
  /** Explicit non-goals / things not to touch. */
  non_goals?: string[];
  /** Interfaces, types, signatures, invariants to honor. */
  contracts?: string[];
  /** Constraints: no new deps, no public API changes, performance, style, etc. */
  constraints?: string[];
  /** Task classification. */
  task_type?: TaskType;
  /** Distinguish writing code from reviewing it or gathering evidence. Omitted history is unknown. */
  purpose?: WorkstreamPurpose;
  /** Hard requirements, authored by the coordinator and reviewed one by one. */
  requirements?: { id: string; text: string }[];
  /** Additional project validation definitions requiring review if existing bytes change. */
  validation_paths?: string[];
  /** Ordered verification chain; when present, `acceptance_command` must be omitted. */
  validators?: ValidatorSpec[];
  /** Requested execution backend. The daemon config must allow it or the spawn is refused. */
  isolation?: "worktree" | "docker";
  /** Worker runner; defaults to the daemon runner (pi). */
  runner?: WorkerRunnerSpec;
}
