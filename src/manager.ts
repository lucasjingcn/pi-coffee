import { unsafeSearch, searchWarning } from "./search-scope.js";
import { sampleWorkers, testEnv, type ResourceView, type WorkerLoad } from "./resources.js";
import { JobStore, hasBudget, budgetReason, classifyFailure, digest, scheduleSchema, type Schedule } from "./scheduler.js";
import { observeCi, type CiWatch } from "./ci-watch.js";
import { spawn } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, createReadStream, readdirSync, statSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { createInterface } from "node:readline";
import { acceptancePath, writeAcceptanceFile } from "./acceptance.js";
import type { Config } from "./config.js";
import { Board, Mailbox, boardSha256, mailboxSha256, type BoardEntry, type MailMessage, type MessageKind } from "./mailbox.js";
import { LockManager, type ClaimResult, type LockMode, type Lock } from "./locks.js";
import { resolveRepoIdentity } from "./lock-repo.js";
import { captureWorkerProcess, stopOwnedWorker, type WorkerProcessIdentity } from "./worker-process.js";
import { ControlVault } from "./control-vault.js";
import { assertGroup, batchRef, checkedBatch, checkLanding, checkMembers, demandKey, freezeBatch,
  parseBatch, verifyBatch, type Batch } from "./batch.js";
import { demandReport } from "./demand.js";
import { StateStore } from "./state-store.js";
import { acceptanceHashes, checkChanges, IntegrationGate, normalizedScope, reviewDiffBase, type Verification, type IntegrationRecord } from "./integration.js";
import { captureProof, proofState, type HistoryProof } from "./history-proof.js";
import { workerPricing, type CostSource, summarizeCostEvidence, validateCostRecord, type OrchestratorCostRecord } from "./cost-evidence.js";
import { PiRpcClient } from "./rpc-client.js";
import { prepareWorkerAgentDir } from "./worker-agent-dir.js";
import type { DelegationSpec, PiEvent, UiRequest, UiResponse } from "./types.js";
import { WORKSTREAM_PURPOSES, type WorkstreamPurpose } from "./types.js";
import { validateReviewSpec, validateCandidateReview, type CandidateReview, type CandidateReviewInput } from "./candidate-review.js";
import { appendWorkerEvent, logLine, type WorkerEventKind } from "./log.js";
import { AuditLog } from "./audit.js";
import { applySecretPolicy } from "./secrets.js";
import { evidenceDir, listEvidenceBundles, pruneEvidence, readEvidenceManifest, verifyEvidenceBundle } from "./evidence.js";
import { DockerSandbox, WORKER_EXTENSION, WORKER_SESSION_DIR, buildWorkerDockerPrefix } from "./sandbox.js";
import { AcpClient } from "./runner-acp.js";
import { checkedPr, observeLanding, type TrackedPr } from "./remote-delivery.js";
import { githubClient, resolveRoute, routedClient } from "./routing.js";
import { planTask, type AutomationOptions } from "./automation.js";
import { GiteaClient } from "./gitea.js";
import type { ForgeClient } from "./forge.js";
import type { WorkerTransport } from "./runner.js";
import {
  git,
  commitAll,
  createWorktree,
  currentBranch,
  deleteMergedBranch,
  isWorktreeClean,
  mergeBranch,
  pruneWorktrees,
  pushBranch,
  removeWorktree,
  resolveRef,
  worktreeDiff,
  type DiffSummary,
  type MergeResult,
  type WorktreeInfo,
} from "./worktree.js";

/**
 * Temporary lock owner used to precheck acceptance reservations. LockManager
 * skips locks whose owner matches the claimant, so claiming acceptance files
 * under the shared "codex" owner would silently ignore another Codex-owned
 * acceptance reservation; a distinct sentinel surfaces it.
 */
const ACCEPTANCE_PRECHECK_OWNER = "__acceptance_precheck__";

/** Workstream outcomes whose branches are eligible for safe cleanup once proven merged. */
const FINISHED_OUTCOMES: ReadonlySet<Outcome> = new Set<Outcome>(["success_first", "success_second", "taken_over"]);

/**
 * Bulk evidence kept for a session that can no longer be resumed. A session whose
 * worktree and transcript are both gone cannot be re-verified, re-merged or
 * resumed, so its long strings only make state.json grow: keep a tail for context.
 */
const RECLAIM_LAST_TEXT_CHARS = 500;
const RECLAIM_OUTPUT_CHARS = 2_000;

/** Retention for a stopped worker's transcript directory (48 hours). */
const SESSION_DIR_TTL_MS = 48 * 60 * 60 * 1000;

/** Minimum interval between mid-run turns/tokens refreshes for one worker. */
const STATS_REFRESH_THROTTLE_MS = 15_000;

/**
 * Tool-result text a coordinator-guarded tool call reports when the worker
 * extension blocks it. Every marker comes from the extension's block reasons;
 * a guard block is counted apart from the tool's own errors.
 */
const GUARD_BLOCK_MARKERS = [
  "Write target must be inside the worker worktree",
  "Recognized shell write target escapes the worker worktree",
  "File is claimed by another worker",
  "Coordinator could not authorize the write",
] as const;

/** Flatten a transcript `toolResult` message into searchable text. */
function toolResultText(message: any): string {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => (part && typeof part.text === "string" ? part.text : "")).join("\n");
}

/** True when a failed toolResult is the coordination guard blocking a write. */
function isGuardBlock(message: any): boolean {
  const text = toolResultText(message);
  return GUARD_BLOCK_MARKERS.some((marker) => text.includes(marker));
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type SessionStatus = "starting" | "idle" | "working" | "error" | "stopping" | "stopped";

export type Outcome = "handed_off" | "success_first" | "success_second" | "taken_over" | "abandoned";

export const HANDOFF_KINDS = ["budget_exhausted", "provider_wait", "provider_timeout", "provider_error", "worker_exited", "shutdown_failed", "recovery_failed", "awaiting_acceptance", "owner_timeout"] as const;
interface WorkerHandoff {
  id: string;
  kind: typeof HANDOFF_KINDS[number];
  at: number;
  safeToTakeOver: boolean;
  locksReleased: boolean;
  action: "wait_or_stop" | "accept_and_finish" | "take_over" | "resolve_shutdown";
}

export interface SessionMeta {
  schedule?: Schedule;
  failureClass?: ReturnType<typeof classifyFailure> | "timeout" | "budget" | "shutdown" | "process";
  resources?: ResourceView;
  budgetStop?: string;
  retryCount?: number;
  ranTool?: boolean;
  ci?: CiWatch;
  id: string;
  name: string;
  repo: string;
  worktree: string;
  branch: string;
  cwd: string;
  baseRef: string;
  status: SessionStatus;
  createdAt: number;
  lastActivity: number;
  lastText?: string;
  lastEntryId?: string;
  cost?: number;
  costSource?: CostSource;
  costReference?: string;
  costRecordId?: string;
  historyProof?: HistoryProof;
  tokens?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; total?: number };
  context?: { tokens: number | null; contextWindow: number; percent: number | null };
  provider?: string;
  model?: string;
  /** pi thinking level the worker is running at; resume reuses it unless overridden. */
  thinking?: string;
  pendingQuestions: UiRequest[];
  error?: string;
  turns?: number;
  /** When turns/tokens were last read from the worker; absent/null means never. */
  statsAt?: number;
  /** Number of instructions Codex has sent to this session (initial + corrections). */
  instructionsSent?: number;
  demandRepo?: string;
  outcome?: Outcome;
  outcomeNote?: string;
  /**
   * Set once a session that can no longer be resumed has had its control credential
   * deleted and its bulk evidence trimmed, so the sweeper never repeats the work.
   */
  reclaimed?: { at: number; credential: boolean; fields: string[] };
  /** Whether the acceptance test was authored/owned by Codex (spec-derived) rather than the worker. */
  testsOwnedByCodex?: boolean;
  /** Coordinator-authored acceptance files written into the worktree before the worker starts. */
  acceptance?: { files: string[]; command?: string; hashes?: Record<string, string> };
  verification?: Verification;
  integration?: IntegrationRecord;
  /** Orchestrator acceptance of a settled, unchanged read-only review/investigation. */
  reviewAcceptance?: { acceptedAt: number; workerSha: string; note: string };
  /** Structured orchestrator review bound to one exact verification candidate. */
  candidateReview?: CandidateReview;
  spec?: DelegationSpec;
  /** Effective execution backend recorded at spawn (docker when the daemon sandbox is on). */
  sandbox?: { kind: "worktree" | "docker"; image?: string; imageDigest?: string; network?: "bridge" | "none" };
  runner?: { kind: "pi" | "acp"; command?: string[] };
  /** Pull request created by pi_pr (idempotently reused by later calls). */
  pr?: TrackedPr;
  blockedBy?: string[];
  /** Characters Codex sent to this worker through the daemon (lower bound on orchestrator output). */
  orchestratorChars?: number;
  extension?: boolean;
  extensionAt?: number;
  handoff?: WorkerHandoff;
  /** True until the owned process group/tree is proven stopped. Survives daemon crashes. */
  shutdownUnconfirmed?: boolean;
  workerProcess?: WorkerProcessIdentity;
  lockRepoIdentity?: string;
  heldLocks?: Lock[];
  /** SHA-256 of the control key; credentials remain separate from reports/history. */
  controlKeyHash?: string;
  /** Shared scope capability hash for workers intentionally grouped by one chat. */
  scopeKeyHash?: string;
}

interface Runtime {
  lastProgressAt?: number;
  activeTools?: Set<string>;
  toolStarts?: Map<string,number>;
  load?: WorkerLoad;
  providerFailed?: boolean;
  cancelRecovery?: boolean;
  recovering?: boolean;
  stopping?: Promise<void>;
  meta: SessionMeta;
  client: WorkerTransport;
  lastNotifiedQuestionIds: Set<string>;
  acceptanceReserved?: boolean;
  /** Throttle clock for mid-run stats refreshes triggered by message_end. */
  lastStatsRefreshAt?: number;
  /** Canonical repository identity this session's locks are namespaced under. */
  repoIdentity: string;
}

export interface TailResult {
  entries: any[];
  /** Newest leaf observed in the underlying transcript. */
  leafId: string | null;
  /** Safe cursor for the next incremental call; unchanged when there are no new entries. */
  lastEntryId: string | null;
  nextCursor: string | null;
  /** True when more entries remain after the returned page. */
  hasMore: boolean;
  /** True when a first call without `since` omitted older entries to return the newest tail. */
  truncatedBefore: boolean;
}

export interface SpawnOptions {
  reservedId?: string;
  schedule?: Schedule;
  task?: string;
  repo?: string;
  name?: string;
  baseRef?: string;
  branch?: string;
  provider?: string;
  model?: string;
  thinking?: string;
  prompt?: string;
  initialMessage?: string;
  /** Spec-derived acceptance test files (path is relative to the worktree) written before start. */
  acceptanceFiles?: { path: string; content: string }[];
  acceptanceCommand?: string;
  /** Structured task spec (goal/scope/contracts/...). Rendered into the worker prompt. */
  spec?: DelegationSpec;
  blocked_by?: string[];
  controlKeyHash?: string;
  scopeKeyHash?: string;
  controlKey?: string;
  scopeKey?: string;
}

interface ResumeOptions {
  prompt?: string;
  /** Override the recorded/last-known model; defaults to the session's own model, then the daemon default. */
  provider?: string;
  model?: string;
  thinking?: string;
}

interface WaitResult {
  sessions: SessionMeta[];
  timedOut: boolean;
}

/** Drain mode blocks new spawns/resumes while a restart is being prepared. */
interface DrainState {
  draining: boolean;
  /** When the current drain started; null when not draining. */
  startedAt: number | null;
  /** Free-text operator reason, never credentials. */
  reason: string | null;
  /** Workers still occupying a concurrency slot: zero is the safe restart point. */
  active: number;
  /** Ids of those active workers, so an operator can see what is still running. */
  activeSessions: string[];
}

/** Result of the startup auto-recovery pass over sessions active at an unclean shutdown. */
interface RecoveryReport {
  recovered: { id: string; status: SessionStatus }[];
  skipped: { id: string; reason: string }[];
  failed: { id: string; reason: string }[];
}

/** Why one uncleanly-shutdown session was or was not auto-resumed at startup. */
interface RecoveryCheck {
  /** Set when the session must not be resumed; the text is the operator-facing reason. */
  blocker?: string;
  /** True when a live old worker may still own the worktree: fail closed with a handoff. */
  failClosed?: boolean;
}

// ---------------------------------------------------------------------------
// Coordinator
// ---------------------------------------------------------------------------

class DispatchBusy extends Error {}

export class Coordinator {
  readonly config: Config;
  /** Append-only, hash-chained record of coordinator actions. */
  readonly audit: AuditLog;
  /** Docker sandbox backend when PI_COFFEE_SANDBOX=docker. */
  private readonly sandbox?: DockerSandbox;
  /** Selected code-forge client for PR and merge-queue operations. */
  private readonly gh: ForgeClient;

  private runtimes = new Map<string, Runtime>();
  private locks = new LockManager();
  private mailbox = new Mailbox();
  private board = new Board();
  private counter = 0;
  private history: SessionMeta[] = [];
  private workerTokens = new Map<string, string>();
  private saveTimer: NodeJS.Timeout | null = null;
  private sweeper: NodeJS.Timeout | null = null;
  private healthTimer: NodeJS.Timeout | null = null;
  private healthChecking = false;
  private vault: ControlVault;
  private waiters = new Set<() => void>();
  /** Concurrency slots reserved by in-flight spawns that have not yet registered a runtime. */
  private reserved = 0;
  /** Serializes state writes so concurrent saves cannot interleave temp files/renames. */
  private saveChain: Promise<void> = Promise.resolve();
  /** Validated primary/backup store: atomic writes, corruption recovery, contextual errors. */
  private store: StateStore;
  private integrationGate: IntegrationGate;
  private busyRepos = new Set<string>();
  private dispatchingRepos = new Map<string, number>();
  private batches: Batch[] = [];
  private orchestratorCosts: OrchestratorCostRecord[] = [];
  /**
   * Ids the persisted state recorded as active (starting/idle/working) when the
   * daemon died. `load()` rewrites their statuses, so the original activity is
   * captured here to find what a restart may bring back.
   */
  private activeAtShutdown = new Set<string>();
  /** Planned startup auto-resumes, decided once in `init()` before any sweep runs. */
  private startupRecovery: { id: string; reason?: string; failClosed?: boolean }[] = [];
  /** Sessions about to be auto-resumed: their evidence must survive startup sweeps. */
  private pendingRecovery = new Set<string>();
  /** Drain mode: new spawns/resumes are rejected until it is cancelled. */
  private draining = false;
  /** Successful worker creations since this daemon started (Prometheus counter). */
  private spawnCount = 0;
  /** Successful verifications since this daemon started (monotonic Prometheus counter). */
  private verificationCount = 0;
  /** Successful merges since this daemon started (monotonic Prometheus counter). */
  private mergeCount = 0;
  private drainStartedAt: number | undefined;
  private drainReason: string | undefined;

  constructor(config: Config) {
    this.config = config;
    this.queue = new JobStore(config.dataDir);
    this.vault = new ControlVault(config.dataDir);
    this.store = new StateStore(join(config.dataDir, "state.json"));
    this.audit = new AuditLog({ dir: join(config.dataDir, "audit"), maxBytes: config.auditMaxMb * 1024 * 1024 });
    this.gh = config.forge === "gitea"
      ? new GiteaClient({ baseUrl: config.giteaUrl, token: config.giteaToken, remote: config.giteaRemote })
      : githubClient(config);
    if (config.sandbox === "docker") {
      this.sandbox = new DockerSandbox(
        { kind: "docker", image: config.sandboxImage, network: config.sandboxNetwork,
          envAllow: config.sandboxEnvAllow, dockerBin: config.dockerBin, user: config.sandboxUser },
        (command, cwd, timeoutMs) => runCommand(command, cwd, timeoutMs),
      );
    }
    this.integrationGate = new IntegrationGate({
      dataDir: config.dataDir,
      tmpDir: config.verifyTmpDir,
      secretPolicy: config.secretPolicy,
      maxFileBytes: config.evidenceMaxFileMb * 1024 * 1024,
      maxTotalBytes: config.evidenceMaxMb * 1024 * 1024,
      validatorTimeoutMs: config.validatorTimeoutMs,
      verifyTimeoutMs: config.verifyTimeoutMs,
      sandbox: () => this.sandbox?.record(),
    });
  }

  /**
   * Audit a guarded action. The append is part of the action: when the log cannot
   * be written the action fails instead of proceeding unrecorded.
   */
  private async auditStrict(actor: string, action: string, target: string, detail?: Record<string, unknown>): Promise<void> {
    await this.audit.append(actor, action, target, detail);
  }

  /** Cleanup/operator actions stay available even when audit persistence fails. */
  private auditBestEffort(actor: string, action: string, target: string, detail?: Record<string, unknown>): void {
    void this.audit.append(actor, action, target, detail).catch((error) => {
      logLine("pi-coffee", "audit append failed", action, error instanceof Error ? error.message : String(error));
    });
  }

  /** Enforce the configured secret policy on a durable coordination value. */
  private scrubSecrets(text: string, context: string): string {
    return applySecretPolicy(text, this.config.secretPolicy, context).text;
  }

  async init(): Promise<void> {
    await mkdir(this.config.dataDir, { recursive: true });
    await mkdir(join(this.config.dataDir, "sessions"), { recursive: true });
    await mkdir(this.config.workspaceRoot, { recursive: true });
    await this.load();
    this.queue.load(new Set(this.history.map(m => m.id)));
    for (const job of this.queue.jobs.values()) this.counter = Math.max(this.counter, Number(job.id.slice(1)));
    // Decide the auto-recovery set before any sweep: a session that is about to
    // come back must not have its worktree or transcript cleaned underneath it.
    await this.planStartupRecovery();
    // Sessions never survive a daemon restart, so any leftover worktree is an orphan.
    await this.sweepOnStartup();
    this.startSweeper();
    this.healthTimer = setInterval(() => void this.checkWorkerHealth().catch(() => {}),
      Math.min(5000, this.config.workerWarnMs));
    this.healthTimer.unref?.();
  }

  // -------------------------------------------------------------------------
  // Worktree cleanup
  // -------------------------------------------------------------------------

  /** Remove finished workers' worktrees left over from a previous run (branches are kept). */
  private async sweepOnStartup(): Promise<void> {
    if (!this.config.autoClean) return;

    const ttlMs = Math.max(1, this.config.worktreeTtlMin) * 60_000;
    const now = Date.now();
    const repos = new Set<string>();
    for (const entry of this.history) {
      if (!entry.repo) continue;
      repos.add(entry.repo);
      // A restart (for example `npm run upgrade`) must not shorten retention:
      // the periodic sweeper waits for the TTL before touching finished workers.
      if (now - (entry.lastActivity ?? 0) < ttlMs) continue;
      await this.cleanMeta(entry).catch(() => {});
      await this.cleanSessionDir(entry).catch(() => {});
    }
    for (const repo of repos) await pruneWorktrees(repo).catch(() => {});
    await this.sweepFinalRetention().catch(() => {});
    await this.reclaimStale().catch(() => {});
  }

  private startSweeper(): void {
    if (this.sweeper) return;
    this.sweeper = setInterval(() => void this.sweep().catch(() => {}), 60_000);
    this.sweeper.unref?.();
  }

  /** Periodically stop+clean finished workers that have been idle past the TTL, and evict them. */
  private async sweep(): Promise<void> {
    if (!this.config.autoClean) return;

    const ttlMs = Math.max(1, this.config.worktreeTtlMin) * 60_000;
    const now = Date.now();

    for (const [id, rt] of [...this.runtimes]) {
      if (now - rt.meta.lastActivity < ttlMs) continue;

      const finished = rt.meta.outcome !== undefined && FINISHED_OUTCOMES.has(rt.meta.outcome);
      if (finished && (rt.meta.status === "idle" || rt.meta.status === "working")) {
        await this.stop(id).catch(() => {});
      } else if (rt.meta.status === "stopped") {
        await this.cleanMeta(rt.meta).catch(() => {});
        await this.cleanSessionDir(rt.meta).catch(() => {});
        // Only drop the registration this sweep decided about: a resume may have
        // replaced it with a live runtime while the cleanups above were awaited.
        if (this.runtimes.get(id) === rt) this.runtimes.delete(id); // already archived at stop(); report uses history
        this.notifyWaiters();
      }
    }
    // Sessions archived by a restart have no runtime, so the loop above never
    // sees them: without this pass a worktree deferred at shutdown (or left when
    // a cleanup threw) would outlive its TTL for the whole daemon lifetime.
    for (const entry of [...this.history]) {
      if (this.runtimes.has(entry.id)) continue;
      if (now - (entry.lastActivity ?? 0) < ttlMs) continue;
      await this.cleanMeta(entry).catch(() => {});
      await this.cleanSessionDir(entry).catch(() => {});
    }
    await this.sweepFinalRetention(now).catch(() => {});
    await this.reclaimStale().catch(() => {});
    await this.sweepSessionDirs(now).catch(() => {});
    await this.sweepEvidence().catch(() => {});
  }

  /** Evidence retention follows the same autoClean lifecycle as worktree cleanup. */
  private async sweepEvidence(): Promise<void> {
    if (!this.config.autoClean) return;
    await pruneEvidence(this.config.dataDir, {
      ttlDays: this.config.evidenceTtlDays,
      keepPerSession: this.config.evidenceKeepPerSession,
    });
  }

  /** An abandoned branch with no commit beyond its dispatch base has no worker code to retain. */
  private async emptyAbandoned(meta: SessionMeta): Promise<boolean> {
    if (meta.outcome !== "abandoned" || !/^[a-f0-9]{40,64}$/.test(meta.baseRef)) return false;
    try {
      return await resolveRef(meta.repo, `refs/heads/${meta.branch}`) === meta.baseRef;
    } catch {
      return false;
    }
  }

  /**
   * True when a session has a runtime that is not stopped. Reclamation paths read
   * history as well, and a resumed session's history copy must never authorize
   * removing the worktree or transcript of the worker that is running again.
   */
  private isLive(id: string): boolean {
    // A session the daemon is about to auto-resume counts as live for cleanup: its
    // worktree and transcript are the evidence the resume needs.
    if (this.pendingRecovery.has(id)) return true;
    const rt = this.runtimes.get(id);
    return rt !== undefined && rt.meta.status !== "stopped";
  }

  /**
   * Remove a stopped, clean worktree only after success or a proven empty abandonment.
   * Dirty or unrecorded work remains available for recovery. Branch deletion is gc-only.
   */
  private async cleanMeta(meta: SessionMeta): Promise<boolean> {
    if (this.isLive(meta.id)) return false;
    if (meta.handoff && meta.handoff.kind !== "awaiting_acceptance") return false;
    const isFinished = meta.outcome !== undefined && (FINISHED_OUTCOMES.has(meta.outcome) ||
      (meta.outcome==="handed_off" && this.batches.some(b=>b.receipt &&
        b.members.some(m=>m.session_id===meta.id && m.adoption==="full" && m.workerSha===meta.verification?.workerSha))));
    if ((!isFinished && !(await this.emptyAbandoned(meta))) || meta.status !== "stopped"
      || !meta.worktree || !existsSync(meta.worktree)) return false;
    if (!(await isWorktreeClean(meta.worktree))) return false;

    await removeWorktree(meta.repo, meta.worktree).catch(() => {});
    if (existsSync(meta.worktree)) throw new Error(`worktree cleanup failed: ${meta.worktree}`);
    return true;
  }

  /**
   * Remove the pi transcript directory for a finished, stopped session whose
   * retention has lapsed. Tied to the same autoClean lifecycle as the worktree;
   * lastText/lastEntryId live in state, so no report or resume data is lost.
   * This path only touches finished sessions; the reclaimStale sweep also removes
   * the transcript of an unfinished session whose work is beyond recovery (no
   * worktree and no live branch), but leaves a live-branch transcript alone.
   */
  private async cleanSessionDir(meta: SessionMeta): Promise<boolean> {
    if (this.isLive(meta.id)) return false;
    if (meta.status !== "stopped") return false;
    const finished = meta.outcome !== undefined && FINISHED_OUTCOMES.has(meta.outcome);
    if (!finished) return false;
    const dir = join(this.config.dataDir, "sessions", meta.id);
    if (!existsSync(dir)) return false;
    try {
      await rm(dir, { recursive: true, force: true });
    } catch {
      return false;
    }
    this.logWorkerEvent(meta.id, "reclaim", { transcript: true, reason: "clean" });
    return true;
  }

  /**
   * Delete transcript directories of stopped sessions past the retention TTL.
   *
   * Eligibility requires the session to be stopped and beyond recovery
   * (`dead()`): its worktree is gone and either it already has an outcome or its
   * worker branch is gone. A stopped-but-unfinished session with a live branch or
   * an existing worktree is never reclaimed here, because its transcript is what
   * `pi_resume` still needs. The reference time is the later of the recorded last
   * activity and the directory mtime, so a worker that just stopped after a long
   * run is not mistaken for an abandoned one. Directories with no state entry are
   * left alone: nothing here knows whether they are still wanted.
   */
  private async sweepSessionDirs(now = Date.now()): Promise<number> {
    const sessionsRoot = join(this.config.dataDir, "sessions");
    if (!existsSync(sessionsRoot)) return 0;
    let names: string[];
    try {
      names = readdirSync(sessionsRoot);
    } catch {
      return 0;
    }
    let removed = 0;
    for (const name of names) {
      if (this.pendingRecovery.has(name)) continue;
      const meta = this.runtimes.get(name)?.meta ?? this.history.find((entry) => entry.id === name);
      if (!meta || meta.status !== "stopped") continue;
      const dir = join(sessionsRoot, name);
      let mtimeMs: number;
      try {
        mtimeMs = statSync(dir).mtimeMs;
      } catch {
        continue;
      }
      if (now - Math.max(meta.lastActivity ?? 0, mtimeMs) <= SESSION_DIR_TTL_MS) continue;
      if (!(await this.dead(meta))) continue;
      try {
        await rm(dir, { recursive: true, force: true });
      } catch {
        continue; // retry on the next sweep
      }
      removed += 1;
      this.logWorkerEvent(name, "reclaim", { transcript: true, reason: "ttl" });
    }
    return removed;
  }

  /**
   * Drop clean worktrees of unfinished (None/abandoned) stopped sessions past the
   * final retention. Dirty trees are preserved; branches are always kept, so no
   * committed work is lost. Bounds disk growth from worktrees the normal sweep
   * must never auto-remove.
   */
  private async sweepFinalRetention(now = Date.now()): Promise<void> {
    const finalTtlMs = this.config.worktreeFinalTtlMin <= 0 ? 0 : this.config.worktreeFinalTtlMin * 60_000;
    if (finalTtlMs <= 0) return;
    for (const meta of this.history) {
      if (meta.status !== "stopped") continue;
      if (meta.outcome !== undefined && FINISHED_OUTCOMES.has(meta.outcome)) continue;
      if (this.batches.some(b=>!b.cancelledAt && !b.receipt && b.members.some(m=>m.session_id===meta.id))) continue;
      if (now - (meta.lastActivity ?? 0) < finalTtlMs) continue;
      await this.cleanUnfinishedWorktree(meta).catch(() => {});
    }
  }

  /** Remove a clean worktree for an unfinished (None/abandoned) stopped session. */
  private async cleanUnfinishedWorktree(meta: SessionMeta): Promise<boolean> {
    const dir = meta.worktree;
    if (this.isLive(meta.id)) return false;
    if (!dir || meta.status !== "stopped" || !existsSync(dir)) return false;
    if (!(await isWorktreeClean(dir))) return false;
    await removeWorktree(meta.repo, dir).catch(() => {});
    if (existsSync(dir)) return false;
    return true;
  }

  /**
   * True once a session's work is beyond recovery: its worktree is gone and it either
   * already has an outcome, or its worker branch is gone so there is no committed work
   * left to resurrect. Only then are its transcript, control credential and history
   * bulk dead weight. An unrecorded session with a live branch is kept, because the
   * branch could still be checked out to continue the work.
   */
  private async dead(meta: SessionMeta): Promise<boolean> {
    if (this.isLive(meta.id)) return false;
    // An unconfirmed shutdown still has an open ownership question to resolve.
    if (meta.shutdownUnconfirmed) return false;
    if (meta.worktree && existsSync(meta.worktree)) return false;
    if (meta.outcome !== undefined) return true;
    // No outcome: keep the transcript only while a live branch could still be checked out.
    if (!meta.repo || !existsSync(meta.repo) || !meta.branch) return true;
    try {
      await resolveRef(meta.repo, `refs/heads/${meta.branch}`);
      return false;
    } catch {
      return true;
    }
  }

  // -------------------------------------------------------------------------
  // Worker lifecycle events
  // -------------------------------------------------------------------------

  /** Append one lifecycle event; diagnostics never throw into a worker path. */
  private logWorkerEvent(id: string, event: WorkerEventKind, fields: Record<string, unknown> = {}): void {
    appendWorkerEvent(join(this.config.dataDir, "logs", "workers.jsonl"), {
      ts: new Date().toISOString(),
      id,
      event,
      ...fields,
    });
  }

  /**
   * Best-effort guard/tool error counters from the worker's own transcripts.
   *
   * Only top-level `*.jsonl` files are the worker's conversation (`agent/` holds
   * pi's internal run history). A missing, unreadable or partially corrupted
   * transcript yields null instead of a misleading zero, and never throws: a
   * finish event must not fail because diagnostics could not be derived.
   */
  private async countWorkerToolErrors(id: string): Promise<{ guard_blocks: number; tool_errors: number } | null> {
    const dir = join(this.config.dataDir, "sessions", id);
    let files: string[];
    try {
      files = readdirSync(dir).filter((name) => name.endsWith(".jsonl"));
    } catch {
      return null;
    }
    if (!files.length) return null;

    let guardBlocks = 0;
    let toolErrors = 0;
    try {
      for (const name of files) {
        const lines = createInterface({ input: createReadStream(join(dir, name), { encoding: "utf8" }), crlfDelay: Infinity });
        for await (const line of lines) {
          if (!line.trim()) continue;
          let entry: any;
          try { entry = JSON.parse(line); } catch { continue; } // tolerate a torn tail
          const message = entry?.message;
          if (message?.role !== "toolResult" || message.isError !== true) continue;
          if (isGuardBlock(message)) guardBlocks += 1;
          else toolErrors += 1;
        }
      }
    } catch {
      return null;
    }
    return { guard_blocks: guardBlocks, tool_errors: toolErrors };
  }

  /** Record the final disposition of a workstream with what its evidence still shows. */
  private async emitFinishEvent(meta: SessionMeta, outcome: Outcome): Promise<void> {
    const counts = await this.countWorkerToolErrors(meta.id);
    let dirty: boolean | null = null;
    if (meta.worktree && existsSync(meta.worktree)) {
      try { dirty = !(await isWorktreeClean(meta.worktree)); } catch { dirty = null; }
    }
    this.logWorkerEvent(meta.id, "finish", {
      outcome,
      turns: typeof meta.turns === "number" ? meta.turns : null,
      cost: workerPricing(meta).amount,
      cost_source: workerPricing(meta).source,
      guard_blocks: counts?.guard_blocks ?? null,
      tool_errors: counts?.tool_errors ?? null,
      dirty,
    });
  }

  /**
   * Trim what only a recoverable session needs, keeping every field the scoreboard
   * reads (outcome, purpose, cost, tokens, counters, review records) and every field
   * the state validator enforces (requirements, validation paths, candidate review).
   * Returns the field names that changed.
   */
  private compactStale(meta: SessionMeta): string[] {
    const fields: string[] = [];
    // Trim to the limit exactly and keep the strings clean: the audit trail of what
    // was reclaimed lives in `meta.reclaimed.fields`, so a second pass finds nothing
    // left to cut and never re-trims its own output.
    const tail = (text: string, limit: number) => text.slice(-limit);

    if (meta.lastText && meta.lastText.length > RECLAIM_LAST_TEXT_CHARS) {
      meta.lastText = tail(meta.lastText, RECLAIM_LAST_TEXT_CHARS);
      fields.push("lastText");
    }

    const result = meta.verification?.result;
    if (result && !result.compacted
      && (result.stdout.length > RECLAIM_OUTPUT_CHARS || result.stderr.length > RECLAIM_OUTPUT_CHARS)) {
      result.stdout = tail(result.stdout, RECLAIM_OUTPUT_CHARS);
      result.stderr = tail(result.stderr, RECLAIM_OUTPUT_CHARS);
      result.compacted = true;
      fields.push("verification.result");
    }

    // Free-text contract fields are never validated on reload; requirements and
    // validation paths must stay, because the candidate review verdicts bind to them.
    if (meta.spec) {
      const bulk = meta.spec.goal || meta.spec.contracts?.length || meta.spec.constraints?.length || meta.spec.non_goals?.length;
      if (bulk) {
        meta.spec = { ...meta.spec, goal: "", contracts: undefined, constraints: undefined, non_goals: undefined };
        fields.push("spec");
      }
    }

    if (meta.acceptance?.hashes && Object.keys(meta.acceptance.hashes).length) {
      meta.acceptance = { ...meta.acceptance, hashes: {} };
      fields.push("acceptance.hashes");
    }

    if (meta.heldLocks?.length) {
      meta.heldLocks = [];
      fields.push("heldLocks");
    }

    if (meta.workerProcess) {
      // Nothing owns this pid any more, and it must not stay kill-authority.
      meta.workerProcess = undefined;
      fields.push("workerProcess");
    }

    return fields;
  }

  /**
   * Reclaim what sessions beyond recovery still hold: their control credential, their
   * transcript directory and the bulk evidence in their history entry. Runs from the
   * sweeper under the same autoClean lifecycle as worktree cleanup, and on demand from
   * pi_gc (which reports the counts).
   */
  private async reclaimStale(selected?: Set<string>): Promise<{ credentials: number; compacted: number; transcripts: number; slimmed: number }> {
    // One bucket per session: the archived history copy and, when it still exists, the
    // runtime meta. The runtime wins in persisted state and the copy takes over once
    // the sweeper evicts it, so both are compacted and neither can resurrect the bulk.
    const byId = new Map<string, SessionMeta[]>();
    const add = (meta: SessionMeta) => {
      if (selected && !selected.has(meta.id)) return;
      const bucket = byId.get(meta.id);
      if (bucket) {
        if (!bucket.includes(meta)) bucket.push(meta);
      } else byId.set(meta.id, [meta]);
    };
    for (const meta of this.history) add(meta);
    for (const rt of this.runtimes.values()) add(rt.meta);

    let credentials = 0;
    let compacted = 0;
    let transcripts = 0;
    let slimmed = 0;
    for (const [id, metas] of byId) {
      const stale: SessionMeta[] = [];
      for (const meta of metas) if (await this.dead(meta)) stale.push(meta);
      if (!stale.length) continue;

      const sessionDir = join(this.config.dataDir, "sessions", id);
      let transcriptRemoved = false;
      if (existsSync(sessionDir)) {
        try { await rm(sessionDir, { recursive: true, force: true }); transcriptRemoved = true; transcripts += 1; }
        catch { /* retry on the next sweep */ }
      }
      const removedFields = transcriptRemoved ? ["transcript"] : [];

      let credentialRemoved = false;
      if (stale.some((meta) => !(meta.reclaimed?.credential ?? false))) {
        if (await this.vault.remove(id)) { credentials += 1; credentialRemoved = true; }
        for (const meta of stale) meta.reclaimed = this.reclaimedMarker(meta, true, removedFields);
      }

      // Record the transcript removal even when the credential and bulk were already
      // reclaimed in a prior pass (e.g. a transcript that could only be removed now):
      // otherwise the marker would silently claim nothing was trimmed. This must run
      // after the credential branch, or the premature credential flag would stop the
      // real credential removal above.
      if (transcriptRemoved && !stale.some((meta) => meta.reclaimed?.fields.includes("transcript"))) {
        stale[0].reclaimed = this.reclaimedMarker(stale[0], true, ["transcript"]);
      }

      const trimmed = stale
        .map((meta) => [meta, this.compactStale(meta)] as const)
        .filter(([, fields]) => fields.length > 0);
      for (const [meta, fields] of trimmed) meta.reclaimed = this.reclaimedMarker(meta, true, [...fields, ...removedFields]);
      if (trimmed.length) compacted += 1;

      // Old dead entries stop paying rent in state.json: keep identity + cost
      // evidence, drop the narrative/verification payloads (PI_COFFEE_HISTORY_SLIM_DAYS).
      let slimmedHere = 0;
      for (const meta of stale) if (this.slimOld(meta)) slimmedHere += 1;
      slimmed += slimmedHere;

      if (transcriptRemoved || credentialRemoved || trimmed.length || slimmedHere) {
        this.logWorkerEvent(id, "reclaim", {
          transcript: transcriptRemoved,
          credential: credentialRemoved,
          fields: [...new Set([...(transcriptRemoved ? ["transcript"] : []), ...trimmed.flatMap(([, names]) => names), ...(slimmedHere ? ["slimmed"] : [])])],
        });
      }
    }

    if (credentials || compacted || transcripts || slimmed) {
      this.scheduleSave();
      logLine("pi-coffee", `reclaimed ${credentials} credential(s), ${transcripts} transcript(s), compacted ${compacted} history entr${compacted === 1 ? "y" : "ies"}, slimmed ${slimmed} entr${slimmed === 1 ? "y" : "ies"}`);
    }
    return { credentials, compacted, transcripts, slimmed };
  }

  /**
   * Reduce an old dead entry to identity + cost evidence. The narrative and
   * verification payloads (transcript text, acceptance files, review verdicts,
   * integration record, process ownership) stop paying rent in state.json once the
   * session is far enough in the past, while cost, tokens, outcome, counters and
   * branch metadata — everything the scoreboard, cost evidence and the session
   * list read — stay. `PI_COFFEE_HISTORY_SLIM_DAYS=0` disables it.
   */
  private slimOld(meta: SessionMeta, now = Date.now()): boolean {
    const days = this.config.historySlimDays;
    if (days <= 0) return false;
    const reference = meta.lastActivity ?? meta.createdAt;
    if (now - reference <= days * 86_400_000) return false;
    const facts = captureProof(meta);
    let trimmed = false;
    for (const field of ["lastText", "lastEntryId", "context", "acceptance", "verification",
      "integration", "candidateReview", "reviewAcceptance", "handoff", "workerProcess",
      "lockRepoIdentity", "heldLocks", "shutdownUnconfirmed"] as const) {
      if (meta[field] !== undefined) {
        meta[field] = undefined;
        trimmed = true;
      }
    }
    if (meta.spec?.requirements?.length) {
      meta.spec = { ...meta.spec, requirements: undefined };
      trimmed = true;
    }
    if (!trimmed) return false;
    if (!meta.reclaimed?.fields.includes("slimmed")) meta.historyProof = facts;
    meta.reclaimed = this.reclaimedMarker(meta, true, ["slimmed"]);
    return true;
  }

  private reclaimedMarker(meta: SessionMeta, credential: boolean, fields: string[]): NonNullable<SessionMeta["reclaimed"]> {
    return {
      at: Date.now(),
      credential: credential || Boolean(meta.reclaimed?.credential),
      fields: [...new Set([...(meta.reclaimed?.fields ?? []), ...fields])],
    };
  }

  /**
   * Manual cleanup: stop+clean every finished, non-running worker and evict it
   * from memory, then safely delete branches for finished workstreams (including
   * historical ones whose worktree is already gone) whose tip is an ancestor of
   * the repo's current HEAD. Branches are deduplicated per repo+branch and
   * retained when any session for them is unfinished, active, or has a dirty
   * worktree. Nothing here depends on the legacy `deleteBranches` force setting.
   */
  async gc(sessionIds?: string[]): Promise<Record<string, unknown>> {
    const selected = sessionIds === undefined ? undefined : new Set(sessionIds);
    let cleaned = 0;
    let evicted = 0;
    const cleanupErrors: { session_id: string; reason: string }[] = [];

    for (const [id, rt] of [...this.runtimes]) {
      if (selected && !selected.has(id)) continue;
      if (!rt.meta.outcome || rt.meta.status === "working" || rt.meta.status === "starting") continue;

      const hadWorktree = !!rt.meta.worktree && existsSync(rt.meta.worktree);
      try {
        if (rt.meta.status !== "stopped") await this.stop(id);
        await this.cleanMeta(rt.meta);
      } catch (error) {
        cleanupErrors.push({ session_id: id, reason: error instanceof Error ? error.message : String(error) });
        if (rt.meta.status !== "stopped") continue;
      }

      if (hadWorktree && !existsSync(rt.meta.worktree)) cleaned++;
      if (this.runtimes.get(id) === rt) this.runtimes.delete(id);
      evicted++;
    }

    // Restarted workers are in history, not runtimes. They still need safe
    // worktree cleanup; otherwise an empty abandoned review survives forever.
    for (const meta of this.history) {
      if (selected && !selected.has(meta.id)) continue;
      if (this.runtimes.has(meta.id) || meta.status !== "stopped") continue;
      try {
        if (await this.cleanMeta(meta)) cleaned++;
      } catch (error) {
        cleanupErrors.push({ session_id: meta.id, reason: error instanceof Error ? error.message : String(error) });
      }
    }

    let branches: {
      deleted: string[];
      retained: { repo: string; branch: string; reason: string }[];
      failure?: string;
    };
    try {
      branches = await this.gcBranches(selected);
    } catch (error) {
      branches = { deleted: [], retained: [], failure: error instanceof Error ? error.message : String(error) };
    }

    const reclaimed = await this.reclaimStale(selected).catch(() => ({ credentials: 0, compacted: 0, transcripts: 0, slimmed: 0 }));

    this.notifyWaiters();
    this.scheduleSave();

    const evidencePruned = await pruneEvidence(this.config.dataDir, {
      ttlDays: this.config.evidenceTtlDays,
      keepPerSession: this.config.evidenceKeepPerSession,
      ...(selected ? { sessionIds: [...selected] } : {}),
    }).catch(() => ({ removed: 0, bytes: 0, temp_removed: 0, sessions: [] }));
    const summary = {
      worktrees_cleaned: cleaned,
      branches_deleted: branches.deleted.length,
      branches_retained: branches.retained,
      ...(cleanupErrors.length ? { cleanup_errors: cleanupErrors } : {}),
      ...(branches.failure ? { branches_error: branches.failure } : {}),
      sessions_evicted: evicted,
      credentials_reclaimed: reclaimed.credentials,
      transcripts_reclaimed: reclaimed.transcripts,
      history_compacted: reclaimed.compacted,
      history_slimmed: reclaimed.slimmed,
      evidence_removed: evidencePruned.removed,
      evidence_bytes: evidencePruned.bytes,
      remaining_live: this.runtimes.size,
    };
    this.auditBestEffort("orchestrator", "gc", sessionIds?.join(",") ?? "*", {
      worktrees_cleaned: cleaned, sessions_evicted: evicted,
    });
    return summary;
  }

  /** List evidence bundles for a session, newest first. */
  async evidenceList(sessionId: string): Promise<Record<string, unknown>> {
    this.snapshot(sessionId); // unknown session fails before touching the filesystem
    const bundles = await listEvidenceBundles(this.config.dataDir, sessionId);
    return { session_id: sessionId, bundles };
  }

  /** Read one bundle manifest (default: newest) for a session. */
  async evidenceGet(sessionId: string, verificationId?: string): Promise<Record<string, unknown>> {
    this.snapshot(sessionId);
    const bundles = await listEvidenceBundles(this.config.dataDir, sessionId);
    const chosen = verificationId
      ? bundles.find((bundle) => bundle.verificationId === verificationId)
      : bundles[0];
    if (!chosen) throw new Error(verificationId
      ? `no evidence bundle ${verificationId} for session ${sessionId}`
      : `no evidence bundles for session ${sessionId}`);
    const dir = evidenceDir(this.config.dataDir, chosen);
    const manifest = await readEvidenceManifest(dir);
    return { session_id: sessionId, verification_id: chosen.verificationId, dir: chosen.dir, manifest };
  }

  /** Recompute every file hash in a bundle (default: newest) and report mismatches. */
  async evidenceVerify(sessionId: string, verificationId?: string): Promise<Record<string, unknown>> {
    this.snapshot(sessionId);
    const bundles = await listEvidenceBundles(this.config.dataDir, sessionId);
    const chosen = verificationId
      ? bundles.find((bundle) => bundle.verificationId === verificationId)
      : bundles[0];
    if (!chosen) throw new Error(verificationId
      ? `no evidence bundle ${verificationId} for session ${sessionId}`
      : `no evidence bundles for session ${sessionId}`);
    const result = await verifyEvidenceBundle(evidenceDir(this.config.dataDir, chosen));
    // Internal consistency is not enough: the merge gate trusts the manifest hash
    // recorded in the verification, so a bundle that was replaced by a different
    // (self-consistent) one must not be reported as ok here while pi_merge refuses
    // it. When the bundle is the one this session's current verification cites,
    // compare its recorded manifest hash too.
    const meta = this.snapshot(sessionId);
    const recorded = this.batches.find(b=>b.verification?.evidence.dir===chosen.dir)?.verification?.evidence ?? meta.verification?.evidence;
    let manifestMatches: boolean | undefined;
    if (recorded && recorded.dir === chosen.dir) {
      try {
        const raw = await readFile(join(this.config.dataDir, chosen.dir, "manifest.json"));
        manifestMatches = createHash("sha256").update(raw).digest("hex") === recorded.manifestSha256;
      } catch {
        manifestMatches = false;
      }
    }
    return { session_id: sessionId, verification_id: chosen.verificationId, dir: chosen.dir,
      ok: result.ok && manifestMatches !== false, entries: result.manifest.files.length,
      mismatches: result.mismatches,
      ...(manifestMatches !== undefined ? { currentVerification: true, manifestMatches,
        recordedManifestSha256: recorded?.manifestSha256 } : { currentVerification: false }) };
  }

  private async gcBranches(selected?: Set<string>): Promise<{
    deleted: string[];
    retained: { repo: string; branch: string; reason: string }[];
  }> {
    interface Candidate {
      repo: string;
      branch: string;
      blocked?: string;
      sessionIds: Set<string>;
      emptyAbandoned: boolean;
      selectedOwner: boolean;
    }

    const byRepoBranch = new Map<string, Candidate>();
    const identities = new Map<string, string>();
    const metas: { meta: SessionMeta; live: boolean }[] = [
      ...this.history.map((meta) => ({ meta, live: false })),
      ...[...this.runtimes.values()].map((rt) => ({ meta: rt.meta, live: true })),
    ];

    for (const { meta, live } of metas) {
      if (!meta.repo || !meta.branch) continue;

      let identity = identities.get(meta.repo);
      let identityError: string | undefined;
      if (!identity) {
        try {
          identity = resolveRepoIdentity(meta.repo);
          identities.set(meta.repo, identity);
        } catch (error) {
          if (live && meta.status !== "stopped") throw error;
          identity = JSON.stringify(["unresolved", meta.repo]);
          identityError = error instanceof Error ? error.message : String(error);
        }
      }

      const key = JSON.stringify([identity, meta.branch]);
      let candidate = byRepoBranch.get(key);
      if (!candidate) {
        candidate = { repo: meta.repo, branch: meta.branch, blocked: identityError,
          sessionIds: new Set(), emptyAbandoned: false, selectedOwner: false };
        byRepoBranch.set(key, candidate);
      }
      candidate.sessionIds.add(meta.id);
      if (!selected || selected.has(meta.id)) candidate.selectedOwner = true;
      if (candidate.blocked) continue;

      if (selected && !selected.has(meta.id)) {
        candidate.blocked = "session not selected for cleanup";
        continue;
      }

      if (meta.outcome === "abandoned" && await this.emptyAbandoned(meta)) {
        candidate.emptyAbandoned = true;
      } else if (!meta.outcome || !FINISHED_OUTCOMES.has(meta.outcome)) {
        candidate.blocked = `outcome ${meta.outcome ?? "unrecorded"}`;
        continue;
      }
      if (live && meta.status !== "stopped") {
        candidate.blocked = "active session";
        continue;
      }
      // Missing worktrees must not block the branch check; only an existing dirty one does.
      if (meta.worktree && existsSync(meta.worktree) && !(await isWorktreeClean(meta.worktree))) {
        candidate.blocked = "dirty worktree";
      }
    }

    const deleted: string[] = [];
    const retained: { repo: string; branch: string; reason: string }[] = [];

    for (const candidate of byRepoBranch.values()) {
      if (selected && !candidate.selectedOwner) continue;
      if (!candidate.blocked && candidate.emptyAbandoned && candidate.sessionIds.size > 1) {
        candidate.blocked = "outcome abandoned on shared branch";
      }
      if (candidate.blocked) {
        retained.push({ repo: candidate.repo, branch: candidate.branch, reason: candidate.blocked });
        continue;
      }

      const result = await deleteMergedBranch(candidate.repo, candidate.branch).catch((error) => ({
        branch: candidate.branch,
        deleted: false,
        reason: error instanceof Error ? error.message : String(error),
      }));
      if (result.deleted) deleted.push(result.branch);
      else retained.push({ repo: candidate.repo, branch: candidate.branch, reason: result.reason });
    }

    return { deleted, retained };
  }

  // -------------------------------------------------------------------------
  // Persistence
  // -------------------------------------------------------------------------

  private async load(): Promise<void> {
    const { state } = await this.store.load();
    this.counter = state.counter;
    this.orchestratorCosts = state.orchestratorCosts;
    this.batches = state.batches;
    this.locks = new LockManager();
    this.mailbox.import(state.mailbox);
    this.board.import(state.board);
    this.history = [];
    for (const original of state.history) {
      // Captured before the shutdown handling below rewrites the status: only a
      // session that was actually active when the daemon died is recoverable.
      const wasActive = original.status === "starting" || original.status === "idle" || original.status === "working";
      const entry = { ...original, pendingQuestions: [] };
      if (entry.shutdownUnconfirmed) {
        try {
          if (!entry.workerProcess) throw new Error("missing process ownership proof");
          await stopOwnedWorker(entry.workerProcess);
          if (entry.sandbox?.kind === "docker" && this.sandbox) await this.sandbox.removeWorker(entry.id);
          entry.shutdownUnconfirmed = false;
          entry.heldLocks = [];
          entry.status = "stopped";
          entry.handoff = { id: randomBytes(12).toString("hex"), kind: "worker_exited", at: Date.now(),
            safeToTakeOver: true, locksReleased: true, action: "take_over" };
        } catch {
          entry.status = "error";
          entry.error = "orphan worker shutdown unconfirmed; scope locks retained";
          entry.handoff = { id: randomBytes(12).toString("hex"), kind: "shutdown_failed", at: Date.now(),
            safeToTakeOver: false, locksReleased: false, action: "resolve_shutdown" };
          this.locks.import([...this.locks.export(), ...(entry.heldLocks ?? [])]);
          // Also reconstruct declared scope if the last snapshot missed a dynamic lock update.
          if (entry.lockRepoIdentity) {
            this.locks.claim(entry.id, normalizedScope(entry.spec?.scope ?? []), "rw", entry.lockRepoIdentity);
          }
        }
      } else if (["starting", "idle", "working", "stopping"].includes(entry.status)) entry.status = "stopped";
      this.history.push(entry);
      if (wasActive) this.activeAtShutdown.add(entry.id);
    }
  }

  private scheduleSave(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      // Background failures are caught only here: log context, never the payload,
      // and never an unhandled rejection. An explicit flush()/stopAll() still
      // rejects on a failed newest save.
      void this.save().catch((error) => this.reportSaveError("background save", error));
    }, 500);
  }

  /** Persist the latest state, serializing writes so concurrent saves cannot interleave. */
  private save(): Promise<void> {
    const run = this.saveChain.then(() => this.writeState());
    // Keep the chain usable after a failure so a later save (e.g. after FS recovery) can succeed.
    this.saveChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async writeState(): Promise<void> {
    const data = {
      schemaVersion: 2,
      counter: this.counter,
      locks: this.locks.export(),
      mailbox: this.mailbox.export(),
      board: this.board.export(),
      // Include live snapshots so a crash/restart can report in-flight work as
      // stopped history while preserving completed outcomes and tests-ownership metadata.
      history: this.mergedHistory(),
      batches:this.batches,
      orchestratorCosts: this.orchestratorCosts,
    };
    await this.store.write(data);
  }

  /** Context-only stderr diagnostic: operation, file and error code, never serialized state. */
  private reportSaveError(operation: string, error: unknown): void {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    const detail = error instanceof Error ? error.message : String(error);
    logLine("state", `${operation} failed for ${this.store.path}${code ? ` [${code}]` : ""}: ${detail}`);
  }

  /** Persisted history overlaid with the live sessions (live wins on id collisions). */
  private mergedHistory(): SessionMeta[] {
    const byId = new Map<string, SessionMeta>();
    for (const entry of this.history) byId.set(entry.id, entry);
    for (const rt of this.runtimes.values()) {
      byId.set(rt.meta.id, { ...rt.meta, pendingQuestions: [], heldLocks: this.locks.list().filter(lock =>
        lock.sessionId === rt.meta.id || (lock.sessionId === "codex" && rt.acceptanceReserved
          && lock.repo === rt.repoIdentity && normalizedScope(rt.meta.acceptance?.files ?? []).includes(lock.path))) });
    }

    return [...byId.values()];
  }

  /** Cancel any pending debounced save and wait for the freshest state to hit disk. */
  private async flush(): Promise<void> {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    try {
      await this.save();
    } catch (error) {
      // Explicit shutdown/persistence requests must surface the failure, not swallow it.
      this.reportSaveError("save", error);
      throw error;
    } finally {
      // Await best-effort audit appends so shutdown/cleanup does not race them.
      await this.audit.drain();
    }
  }

  // -------------------------------------------------------------------------
  // Restart recovery
  // -------------------------------------------------------------------------

  /**
   * Decide, once per startup and before any cleanup runs, which sessions were
   * active at an unclean shutdown and could be resumed. Nothing is resumed here:
   * `recoverSessionsAfterRestart()` runs after the HTTP endpoint is listening,
   * because a resumed worker's extension calls back into the daemon.
   */
  private async planStartupRecovery(): Promise<void> {
    this.startupRecovery = [];
    this.pendingRecovery = new Set();
    if (!this.config.recoverOnStartup || this.activeAtShutdown.size === 0) return;

    for (const id of this.activeAtShutdown) {
      const check = await this.checkRecoverable(id);
      if (check.failClosed) {
        // An old worker may still own this worktree and its ownership cannot be
        // proven: fail closed with a handoff instead of starting a second writer.
        this.markRecoveryFailure(id, check.blocker ?? "old worker shutdown unconfirmed", "shutdown_failed");
        logLine("pi-coffee", `startup recovery: refusing ${id} (${check.blocker ?? "old worker shutdown unconfirmed"})`);
        continue;
      }
      this.startupRecovery.push({ id, reason: check.blocker });
      if (!check.blocker) this.pendingRecovery.add(id);
    }

    const planned = this.startupRecovery.filter((item) => !item.reason).length;
    const skipped = this.startupRecovery.length - planned;
    if (planned || skipped) {
      logLine("pi-coffee", `startup recovery: ${planned} session(s) to resume, ${skipped} left alone`);
    }
  }

  /**
   * Why one session may (or may not) be resumed at startup. Every reason to say no
   * is explicit: a session stopped by an explicit stop, finished, reclaimed, or with
   * unconfirmed shutdown evidence is never resurrected.
   */
  private async checkRecoverable(id: string): Promise<RecoveryCheck> {
    if (this.runtimes.has(id)) return { blocker: "session is already running" };
    const meta = this.history.find((entry) => entry.id === id);
    if (!meta) return { blocker: "session is not in history" };
    if (meta.outcome !== undefined) return { blocker: `finished (${meta.outcome})` };
    if (meta.reclaimed) return { blocker: "evidence was reclaimed" };
    if (meta.shutdownUnconfirmed) return { blocker: "shutdown unconfirmed" };
    if (meta.handoff?.kind === "shutdown_failed") return { blocker: "shutdown unconfirmed", failClosed: true };
    if (meta.status !== "stopped") return { blocker: `status is ${meta.status}` };
    if (!meta.repo || !existsSync(meta.repo)) return { blocker: "repository is missing" };
    if (!meta.worktree || !existsSync(meta.worktree)) return { blocker: "worktree is missing" };
    try { this.resumableTranscript(id); }
    catch (error) { return { blocker: error instanceof Error ? error.message : String(error) }; }
    try {
      if (!await this.vault.read(id)) return { blocker: "control credential is missing" };
    } catch {
      return { blocker: "control credential is unreadable" };
    }
    // Survivor safety: reuse the persisted ownership proof. A group that is gone
    // costs nothing; a group that is provably ours is stopped; anything else means
    // ownership cannot be established, so no resume.
    if (meta.workerProcess) {
      try {
        await stopOwnedWorker(meta.workerProcess);
        if (meta.sandbox?.kind === "docker" && this.sandbox) await this.sandbox.removeWorker(meta.id);
        meta.workerProcess = undefined;
        this.scheduleSave();
      } catch (error) {
        return { blocker: `old worker ownership unproven: ${error instanceof Error ? error.message : String(error)}`, failClosed: true };
      }
    }
    return {};
  }

  /**
   * Bring back every session that was active when the daemon died by replaying the
   * existing `resume()` path: same transcript, worktree, spec, control key and
   * provider/model/thinking. Runs one at a time, in persisted order, and never
   * throws: a failed recovery marks the session `error` and publishes a handoff so
   * Codex can decide, and the daemon keeps serving.
   */
  async recoverSessionsAfterRestart(): Promise<RecoveryReport> {
    const plan = this.startupRecovery;
    this.startupRecovery = [];
    const report: RecoveryReport = { recovered: [], skipped: [], failed: [] };
    if (!plan.length) {
      this.pendingRecovery = new Set();
      return report;
    }

    for (const item of plan) {
      // Re-check at execution time: an operator or a drain may have moved on while
      // earlier resumes were still starting their workers.
      let reason = item.reason ?? (await this.checkRecoverable(item.id)).blocker;
      if (!reason && this.draining) reason = "drain in progress";
      if (reason) {
        this.pendingRecovery.delete(item.id);
        report.skipped.push({ id: item.id, reason });
        logLine("pi-coffee", `startup recovery: left ${item.id} alone (${reason})`);
        continue;
      }
      try {
        const meta = await this.resume(item.id);
        report.recovered.push({ id: item.id, status: meta.status });
        logLine("pi-coffee", `startup recovery: resumed ${item.id} on its existing transcript`);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        this.markRecoveryFailure(item.id, detail, "recovery_failed");
        report.failed.push({ id: item.id, reason: detail });
        logLine("pi-coffee", `startup recovery: failed to resume ${item.id}: ${detail}`);
      } finally {
        this.pendingRecovery.delete(item.id);
      }
    }
    return report;
  }

  /**
   * Record that a session could not be brought back. A shutdown that is still
   * unconfirmed keeps its own fail-closed handoff (and any retained locks); every
   * other failure becomes an actionable handoff instead of a silent stoppage.
   */
  private markRecoveryFailure(id: string, detail: string, kind: "recovery_failed" | "shutdown_failed"): void {
    const meta = this.runtimes.get(id)?.meta ?? this.history.find((entry) => entry.id === id);
    if (!meta) return;
    if (kind === "recovery_failed" && meta.handoff?.kind === "shutdown_failed") return;
    if (meta.status !== "stopping") meta.status = "error";
    meta.error = kind === "recovery_failed" ? `startup recovery failed: ${detail}` : `old worker shutdown unconfirmed: ${detail}`;
    meta.handoff = {
      id: randomBytes(12).toString("hex"),
      kind,
      at: Date.now(),
      safeToTakeOver: false,
      locksReleased: false,
      action: "resolve_shutdown",
    };
    this.archive(meta);
    this.scheduleSave();
    this.notifyWaiters();
  }

  // -------------------------------------------------------------------------
  // Drain mode (smooth upgrade)
  // -------------------------------------------------------------------------

  /**
   * Drain stops accepting new work without touching the work already running, so
   * an operator can wait for zero active workers and then restart the daemon.
   * Cancel (or a fresh start) makes the daemon accept spawns/resumes again.
   */
  drain(action: "start" | "status" | "cancel" = "status", reason?: string): DrainState {
    if (action === "start") {
      if (!this.draining) {
        this.draining = true;
        this.drainStartedAt = Date.now();
        this.drainReason = reason;
        logLine("pi-coffee", "drain started: new spawns and resumes are rejected until it is cancelled");
      } else if (reason) {
        this.drainReason = reason;
      }
    } else if (action === "cancel") {
      if (this.draining) logLine("pi-coffee", "drain cancelled: spawns and resumes are accepted again");
      this.draining = false;
      this.drainStartedAt = undefined;
      this.drainReason = undefined;
    }
    return this.drainStatus();
  }

  drainStatus(): DrainState {
    return {
      draining: this.draining,
      startedAt: this.drainStartedAt ?? null,
      reason: this.drainReason ?? null,
      active: this.activeWorkers() + this.pendingSpawns(),
      activeSessions: this.list()
        .filter((meta) => meta.status === "starting" || meta.status === "idle" || meta.status === "working" || meta.status === "stopping")
        .map((meta) => meta.id),
    };
  }

  isDraining(): boolean {
    return this.draining;
  }

  /** Reject new work while draining; cancellation is the only way back in. */
  private assertNotDraining(operation: string): void {
    if (!this.draining) return;
    throw new Error(
      `daemon is draining for a restart; ${operation} is rejected until the drain is cancelled (pi_drain action=cancel)`,
    );
  }

  // -------------------------------------------------------------------------
  // Sessions: lifecycle
  // -------------------------------------------------------------------------

  private readonly queue: JobStore;
  private queueTimer?: NodeJS.Timeout;
  private dispatchTask?: Promise<void>;
  private watchTask?: Promise<void>;
  private nextWatch = 0;
  private readonly allocating = new Set<string>();
  private readonly resuming = new Set<string>();

  private nextSample = 0;
  private sampling = false;
  private async sampleResources() {
    const live = [...this.runtimes.values()].filter(r => r.meta.workerProcess && r.client && !r.client.hasExited);
    if (!live.length) return;
    this.sampling = true;
    try {
      const loads = await sampleWorkers(live.map(r => r.meta.workerProcess!));
      for (const rt of live) {
        const pid = rt.meta.workerProcess?.pid;
        rt.load = pid && !rt.client.hasExited ? loads.get(pid) : undefined;
      }
    } finally { this.sampling = false; }
  }

  startScheduler() {
    if (this.queueTimer) return;
    this.queueTimer = setInterval(() => {
      if (this.draining) return;
      if (!this.sampling && Date.now() >= this.nextSample) {
        this.nextSample = Date.now() + 5000;
        void this.sampleResources().catch(() => logLine("pi-coffee","resource sampling unavailable"));
      }
      if (!this.dispatchTask) this.dispatchTask = this.dispatchQueued()
        .catch(() => logLine("pi-coffee", "queue dispatch failed; inspect queue storage"))
        .finally(() => { this.dispatchTask = undefined; });
      if (!this.watchTask && Date.now() >= this.nextWatch) {
        this.nextWatch = Date.now() + 30000;
        this.watchTask = this.pollCi().catch(() => logLine("pi-coffee", "CI observation failed"))
          .finally(() => { this.watchTask = undefined; });
      }
    }, 1000);
    this.queueTimer.unref();
  }

  private async delivery(repo: string, branch: string, expected?: string) {
    if (this.config.forge === "auto") return routedClient(this.config, repo, branch, expected);
    return { client: this.gh, kind: this.config.forge, web: undefined,
      remote: this.config.forge === "gitea" ? this.config.giteaRemote : this.config.ghRemote };
  }

  async preview(opts: SpawnOptions & AutomationOptions) {
    const plan = await planTask(this.config, opts);
    const repo = opts.repo ?? this.config.defaultRepo;
    let delivery;
    try {
      if (!repo) throw new Error("repository required");
      const branch = opts.branch ?? await currentBranch(repo);
      const route = this.config.forge === "auto" ? await resolveRoute(repo, branch, this.config.giteaUrl)
        : { kind: this.config.forge, remote: this.config.forge === "github" ? this.config.ghRemote : this.config.giteaRemote };
      delivery = { ...route, push_enabled: this.config.allowPush, gitea_credential_configured: route.kind === "gitea" ? !!(this.config.giteaToken || this.config.giteaCredentialFile) : undefined };
    } catch { delivery = { kind: "unresolved", push_enabled: false }; }
    return { ...plan, delivery, enabled: this.config.automation,
      capacity_available: this.activeCount() + this.reserved < this.config.maxSessions,
      resources_available: !this.resourcesBusy(plan.schedule.resources ?? []), draining: this.draining };
  }

  async autoDispatch(opts: SpawnOptions, retryAuthorized: boolean) {
    this.assertNotDraining("spawn");
    const plan = await planTask(this.config, { ...opts, retryAuthorized });
    const request = { ...opts, schedule: plan.schedule, acceptanceCommand: opts.acceptanceCommand ?? plan.inferred_command };
    if (opts.schedule || opts.blocked_by?.length) return { plan, queued: await this.enqueue(request) };
    try { return { plan, meta: await this.spawn(request) }; }
    catch (error) {
      // Only reservations that fail before creating a worktree may be retried.
      if (!(error instanceof DispatchBusy)) throw error;
      return { plan, queued: await this.enqueue(request) };
    }
  }

  async pollCi() {
    for (const { meta } of this.runtimes.values()) {
      const ci = meta.ci;
      if (this.draining || !ci || meta.outcome || meta.status === "stopped" || ["closed", "stale"].includes(ci.state)) continue;
      const state = await this.delivery(meta.repo, meta.branch, meta.pr?.forgeWeb)
        .then(route => observeCi(route.client, meta)).catch(() => "unavailable" as const);
      if (meta.ci !== ci || state === ci.state || meta.outcome || this.draining || this.runtimes.get(meta.id)?.meta !== meta) continue;
      if (meta.verification?.id !== meta.pr?.verificationId && state !== "stale") continue;
      meta.ci = { ...ci, state, noticeId: randomBytes(12).toString("hex"), changedAt: Date.now(), changes: ci.changes + 1 };
      this.auditBestEffort("orchestrator", "ci_feedback", meta.id, { state, head: ci.head });
      this.notifyWaiters();
      this.scheduleSave();
    }
  }

  async enqueue(opts: SpawnOptions) {
    this.assertNotDraining("queue");
    const { controlKey, scopeKey } = opts;
    if (!controlKey || !scopeKey || !opts.schedule) throw new Error("queue requires credentials and schedule");
    // Reconfiguration during a restart must not redirect a queued task to
    // a different default checkout or model. Resolve the named ref at dispatch.
    opts = { ...opts, repo: opts.repo ?? this.config.defaultRepo, baseRef: opts.baseRef ?? this.config.defaultBaseRef,
      model: opts.model ?? this.config.model, provider: opts.provider ?? this.config.provider,
      thinking: opts.thinking ?? this.config.thinking, schedule: scheduleSchema.parse(opts.schedule),
      controlKeyHash: digest(controlKey), scopeKeyHash: digest(scopeKey) };
    if ((opts.spec?.runner?.kind ?? this.config.runner) === "acp" &&
        ((opts.schedule && hasBudget(opts.schedule)) || opts.schedule?.max_retries))
      throw new Error("ACP does not support budgets or auto-resume");
    if (this.queue.pending().length >= 256) throw new Error("queue is full");
    for (const dep of opts.blocked_by ?? []) {
      const scope = this.queue.jobs.get(dep)?.scope ?? this.mergedHistory().find(m => m.id === dep)?.scopeKeyHash;
      if (scope !== opts.scopeKeyHash) throw new Error("unknown dependency in this scope");
    }
    const id = this.nextId();
    await this.flush();
    await this.vault.save(id, controlKey, scopeKey);
    try {
      this.assertNotDraining("queue");
      if (this.queue.pending().length >= 256) throw new Error("queue is full");
      this.queue.add(id, opts);
    } catch (error) { await this.vault.remove(id); throw error; }
    this.auditBestEffort("orchestrator", "enqueue", id, {});
    return { id, state: "waiting", schedule: opts.schedule };
  }

  queueStatus(scopeKey: string, id?: string) { return this.queue.list(scopeKey, id); }

  async cancelQueued(scopeKey: string, id: string, controlKey: string) {
    const job = this.queue.jobs.get(id);
    if (!job || job.scope !== digest(scopeKey) || job.control !== digest(controlKey)) throw new Error("invalid queue credentials");
    if (job.state !== "waiting") throw new Error("only a waiting job can be cancelled");
    this.queue.finish(job, "cancelled");
    await this.vault.remove(id);
    this.auditBestEffort("orchestrator", "queue_cancel", id, {});
  }

  private resourcesBusy(resources: string[]) {
    if (!resources.length) return false;
    return resources.some(r => this.allocating.has(r)) || this.mergedHistory().some(m =>
      (m.shutdownUnconfirmed || !["stopped", "error"].includes(m.status)) && m.schedule?.resources?.some(r => resources.includes(r)));
  }

  async dispatchQueued() {
    for (const job of this.queue.pending()) {
      if (this.draining || this.activeCount() + this.reserved >= this.config.maxSessions) break;
      if (this.queue.jobs.get(job.id) !== job) continue;
      const opts = job.options;
      const deps = (opts?.blocked_by ?? []).map(id => {
        const meta = this.mergedHistory().find(m => m.id === id);
        if (meta && meta.scopeKeyHash === job.scope) return this.dependencySatisfied(meta);
        const state = this.queue.jobs.get(id)?.state;
        return { satisfied: false, failed: state !== "waiting" && state !== "dispatching" };
      });
      const wait = deps.some(d => d.failed) ? "dependency_failed" : deps.some(d => !d.satisfied) ? "dependency"
        : this.resourcesBusy(opts?.schedule?.resources ?? []) ? "resource" : undefined;
      if (wait) {
        if (job.reason !== wait) this.queue.save({ ...job, reason: wait });
        continue;
      }
      const keys = await this.vault.read(job.id).catch(() => undefined);
      if (this.queue.jobs.get(job.id) !== job || this.draining) continue;
      this.queue.save({ ...job, state: "dispatching" });
      try {
        const request = this.queue.verify(job, keys);
        await this.spawn(request);
      } catch (error) {
        const busy = error instanceof DispatchBusy || (this.draining && (error as Error).message.startsWith("daemon is draining"));
        if (busy && !this.runtimes.has(job.id)) this.queue.save({ ...job, reason: "busy" });
        else {
          this.queue.finish(job, "needs_review", "dispatch_failed");
          this.auditBestEffort("orchestrator", "dispatch_failed", job.id, {});
          if (!this.runtimes.has(job.id)) await this.vault.remove(job.id);
        }
        continue;
      }
      this.queue.finish(job, "started");
    }
  }

  async waitForRepository(id: string, timeoutMs = 6000) {
    const rt = this.runtimes.get(id);
    if (!rt) return true; // Manual lock claimants have no worker process.
    const deadline = Date.now() + timeoutMs;
    while (this.busyRepos.has(rt.repoIdentity)) {
      if (Date.now() >= deadline) return false;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    return this.runtimes.get(id) === rt && !rt.stopping;
  }

  private nextId(): string {
    if (this.counter >= Number.MAX_SAFE_INTEGER) {
      throw new Error("session id space exhausted");
    }
    return `s${++this.counter}`;
  }

  private notifyWaiters(): void {
    for (const waiter of [...this.waiters]) waiter();
  }

  async spawn(opts: SpawnOptions = {}): Promise<SessionMeta> {
    validateReviewSpec(opts.spec);
    if (opts.spec?.demand_id && (!opts.controlKeyHash || !opts.scopeKeyHash)) throw new Error("demand requires controlled workers sharing a scope");
    if (opts.spec?.validators?.length && opts.acceptanceCommand?.trim()) {
      throw new Error("pass spec.validators or acceptance_command, not both");
    }
    const requestedIsolation = opts.spec?.isolation;
    if (requestedIsolation === "docker" && this.config.sandbox !== "docker") {
      throw new Error("sandbox isolation was requested but PI_COFFEE_SANDBOX=worktree; enable the docker sandbox or omit spec.isolation");
    }
    if (requestedIsolation === "worktree" && this.config.sandbox === "docker") {
      throw new Error("daemon policy requires the docker sandbox; spec.isolation=worktree is not allowed");
    }
    const runnerKind = opts.spec?.runner?.kind ?? this.config.runner;
    const acpCommand = opts.spec?.runner?.command ?? this.config.acpCommand;
    if (runnerKind === "acp" && this.sandbox) {
      throw new Error("ACP workers are not supported with the docker sandbox; run the ACP command on the host or disable the sandbox");
    }
    if (runnerKind === "acp" && acpCommand.length === 0) {
      throw new Error("ACP runner selected but no command is configured (spec.runner.command or PI_COFFEE_ACP_COMMAND)");
    }
    if (this.sandbox) {
      const probe = await this.sandbox.probe();
      if (!probe.ok) throw new Error(`sandbox requested but docker is unavailable: ${probe.error ?? "unknown error"}`);
    }
    // New work is refused while the daemon is draining for a restart. Checked
    // before the slot reservation so a rejected spawn leaves no reservation behind.
    this.assertNotDraining("spawn");
    // Reserve a concurrency slot synchronously, before the first await, so two
    // concurrent spawns cannot both pass the cap check and oversubscribe the
    // daemon. The slot is transferred to the runtime once it is registered;
    // until then, every failure path releases it here.
    const resources = opts.schedule?.resources ?? [];
    if (this.resourcesBusy(resources)) throw new DispatchBusy("resource busy");
    this.reserveSlot();
    for (const key of resources) this.allocating.add(key);
    const slot = { transferred: false };
    let dispatchIdentity: string | undefined;
    try {
      const repo = opts.repo ?? this.config.defaultRepo;
      if (repo && existsSync(repo)) {
        const identity = resolveRepoIdentity(repo);
        this.assertRepoAvailable(identity);
        dispatchIdentity = identity;
        this.dispatchingRepos.set(dispatchIdentity, (this.dispatchingRepos.get(dispatchIdentity) ?? 0) + 1);
      }
      return await this.spawnSession(opts, slot);
    } finally {
      if (dispatchIdentity) {
        const remaining = (this.dispatchingRepos.get(dispatchIdentity) ?? 0) - 1;
        if (remaining > 0) this.dispatchingRepos.set(dispatchIdentity, remaining);
        else this.dispatchingRepos.delete(dispatchIdentity);
      }
      for (const key of resources) this.allocating.delete(key);
      if (!slot.transferred) this.releaseReservation();
    }
  }

  private async spawnSession(opts: SpawnOptions, slot: { transferred: boolean }): Promise<SessionMeta> {
    validateReviewSpec(opts.spec);
    const runnerKind = opts.spec?.runner?.kind ?? this.config.runner;
    const acpCommand = opts.spec?.runner?.command ?? this.config.acpCommand;
    const blockedBy = [...new Set(opts.blocked_by ?? [])].filter((value) => value.trim() !== "");
    if (blockedBy.length) this.assertDependenciesSatisfied(blockedBy);
    const repo = opts.repo ?? this.config.defaultRepo;
    if (!repo) {
      throw new Error("repo is required: pass repo to pi_spawn, or set PI_COFFEE_DEFAULT_REPO for the daemon");
    }
    if (!existsSync(repo)) {
      throw new Error(`repo path does not exist: ${repo}`);
    }

    // Resolve the canonical repository identity before reserving any lock.
    // Symlinks, subdirectories and linked worktrees of the same repo collapse to
    // one namespace; separate repos never share.
    let repoIdentity: string;
    try {
      repoIdentity = resolveRepoIdentity(repo);
    } catch (e) {
      throw new Error(
        `repo is not a usable git repository: ${repo} (${e instanceof Error ? e.message : String(e)})`,
      );
    }

    const id = opts.reservedId ?? this.nextId();
    const name = opts.name ?? `${id}-${(opts.task ?? "task").slice(0, 40)}`;
    const branch = opts.branch ?? `pi/${id}`;
    const dir = join(this.config.workspaceRoot, id);
    const requestedBase = opts.baseRef ?? this.config.defaultBaseRef;
    const acceptancePaths = (opts.acceptanceFiles ?? []).map((f) => acceptancePath(f.path));
    let acceptanceReserved = false;

    // Scope pre-claim & overlap pre-check: reserve the declared scope before
    // creating anything, so two workstreams with overlapping files are rejected
    // at dispatch instead of mid-flight.
    this.assertRepoAvailable(repoIdentity);
    if (opts.spec?.demand_id && this.batches.some(b => !b.cancelledAt &&
      demandKey(this.snapshot(b.members[0].session_id)) === JSON.stringify([repoIdentity, opts.scopeKeyHash, opts.spec!.demand_id]))) {
      throw new Error("demand already handed off; cancel the pending batch or use a new demand");
    }
    const scope = normalizedScope(opts.spec?.scope ?? []);
    if (scope.length) {
      const pre = this.locks.claim(id, scope, "rw", repoIdentity);
      if (!pre.ok) {
        this.locks.releaseAll(id, repoIdentity);
        throw new DispatchBusy(
          `scope conflicts with active sessions: ${pre.conflicts.map((c) => `${c.path} @ ${c.sessionId}`).join(", ")}`,
        );
      }
    }

    // Reserve Codex-owned acceptance files before creating anything.
    acceptanceReserved = this.reserveAcceptanceLocks(id, acceptancePaths, repoIdentity);

    // Resolve the requested base to a concrete SHA and create the worktree on
    // that same SHA in one guarded block. A failed resolve must propagate (no
    // symbolic-ref fallback) and release locks.
    let baseSha!: string;
    let wt!: WorktreeInfo;
    try {
      baseSha = await resolveRef(repo, requestedBase);
      wt = await createWorktree({ repo, dir, branch, baseRef: baseSha,
        // A docker-sandboxed worker can rewrite the repository config; never let
        // a hook it redirected run during `git worktree add` in the daemon.
        disableHooks: this.config.sandbox === "docker" });
    } catch (e) {
      this.releaseSpawnReservations(id, acceptancePaths, acceptanceReserved, repoIdentity);
      throw e;
    }

    let originalAcceptanceHashes: Record<string, string>;
    // Test-first delegation: write Codex-authored acceptance files BEFORE the worker starts.
    try {
      for (const f of opts.acceptanceFiles ?? []) {
        await writeAcceptanceFile(wt.dir, f.path, f.content);
      }
      originalAcceptanceHashes = await acceptanceHashes(wt.dir, acceptancePaths);
    } catch (e) {
      this.releaseSpawnReservations(id, acceptancePaths, acceptanceReserved, repoIdentity);
      await removeWorktree(repo, wt.dir).catch(() => {});
      throw e;
    }

    const meta: SessionMeta = {
      id,
      schedule: opts.schedule,
      name,
      repo,
      worktree: wt.dir,
      branch: wt.branch,
      cwd: wt.dir,
      baseRef: baseSha,
      controlKeyHash: opts.controlKeyHash,
      scopeKeyHash: opts.scopeKeyHash,
      acceptance: acceptancePaths.length || opts.acceptanceCommand ? {
        files: acceptancePaths, command: opts.acceptanceCommand,
        hashes: originalAcceptanceHashes,
      } : undefined,
      demandRepo: opts.spec?.demand_id ? repoIdentity : undefined,
      spec: opts.spec ? structuredClone(opts.spec) : undefined,
      ...(this.sandbox ? { sandbox: this.sandbox.record() } : {}),
      runner: { kind: runnerKind, ...(runnerKind === "acp" ? { command: acpCommand } : {}) },
      ...(blockedBy.length ? { blockedBy } : {}),
      provider: opts.provider ?? this.config.provider,
      model: opts.model ?? this.config.model,
      thinking: opts.thinking ?? this.config.thinking,
      status: "starting",
      createdAt: Date.now(),
      lastActivity: Date.now(),
      pendingQuestions: [],
    };

    const workerToken = randomBytes(32).toString("base64url");
    const workerAgentDir = join(this.config.dataDir, "sessions", id, "agent");
    const sessionDirHost = join(this.config.dataDir, "sessions", id);
    const sandboxPrefix = this.sandbox ? buildWorkerDockerPrefix({
      sessionId: id,
      worktree: wt.dir,
      sessionDir: sessionDirHost,
      extensionPath: this.config.extensionPath,
      image: this.config.sandboxImage,
      network: this.config.sandboxNetwork,
      envAllow: this.config.sandboxEnvAllow,
      port: this.config.port,
      dockerBin: this.config.dockerBin,
      coordHost: this.config.sandboxCoordHost,
      user: this.config.sandboxUser,
      repo: meta.repo,
    }) : undefined;
    const client: WorkerTransport = runnerKind === "acp"
      ? new AcpClient({
          command: acpCommand,
          cwd: wt.dir,
          transcriptPath: join(sessionDirHost, "acp.jsonl"),
          env: { ...testEnv(this.config.testParallelism), ...opts.spec?.runner?.env },
          name,
        })
      : new PiRpcClient({
          cwd: wt.dir,
          piBin: this.config.piBin,
          provider: opts.provider ?? this.config.provider,
          model: opts.model ?? this.config.model,
          thinking: opts.thinking ?? this.config.thinking,
          name,
          sessionDir: this.sandbox ? WORKER_SESSION_DIR : sessionDirHost,
          extensionPath: this.sandbox ? WORKER_EXTENSION : this.config.extensionPath,
          // Inside a sandbox the host skills dir is not mounted, so skip it there.
          skillDir: this.sandbox ? undefined : this.config.skillsDir || undefined,
          ...(sandboxPrefix ? { spawnPrefix: sandboxPrefix } : {}),
          env: {
            ...testEnv(this.config.testParallelism),
            PI_CODING_AGENT_DIR: this.sandbox ? "/session/agent" : workerAgentDir,
            PI_COORD_URL: this.sandbox
              ? `http://${this.config.sandboxCoordHost}:${this.config.port}`
              : `http://${this.config.host}:${this.config.port}`,
            PI_COORD_SESSION_ID: id,
            PI_COORD_TOKEN: workerToken,
          },
        });

    const rt: Runtime = { meta, client, lastNotifiedQuestionIds: new Set(), acceptanceReserved, repoIdentity };
    // Persist before the first prompt; never return a live worker whose control credential was lost.
    if (opts.controlKey && opts.scopeKey) {
      try { await this.vault.save(id, opts.controlKey, opts.scopeKey); }
      catch {
        this.releaseRuntimeReservations(rt);
        // The worktree and branch already exist and no history entry does, so
        // nothing else would ever reclaim them.
        if (meta.worktree) await removeWorktree(meta.repo, meta.worktree, meta.branch).catch(() => {});
        throw new Error("worker control credential persistence failed");
      }
    }
    this.runtimes.set(id, rt);
    this.workerTokens.set(workerToken, id);
    // The runtime now occupies the slot: stop counting it in `reserved` so it is
    // not double-counted by activeCount() while the child is starting.
    slot.transferred = true;
    this.releaseReservation();
    this.wireEvents(rt);

    try {
      await prepareWorkerAgentDir(workerAgentDir, undefined, this.config.workerPlugins);
      meta.shutdownUnconfirmed = true;
      meta.lockRepoIdentity = repoIdentity;
      // Durable ownership precedes spawn; a crash before PID capture fails closed on recovery.
      await this.flush();
      await client.start();
      if (client.pid !== undefined) meta.workerProcess = await captureWorkerProcess(client.pid);
      await this.flush();
      if (meta.status === "stopped") throw new Error(`session ${id} stopped during startup`);
      meta.status = "idle";
      this.spawnCount += 1;
    } catch (e) {
      if (meta.status !== "stopped") {
        meta.status = "error";
        meta.error = String(e);
      }
      // A failed startup must not leak the child process or any reservations.
      try {
        await client.stop();
        if (this.sandbox) await this.sandbox.removeWorker(id);
      } catch { this.publishHandoff(rt, "shutdown_failed", false); throw new Error("worker startup failed and shutdown is unconfirmed; locks retained"); }
      meta.shutdownUnconfirmed = false;
      this.workerTokens.delete(workerToken);
      this.releaseRuntimeReservations(rt);
      // The worktree/branch were created before startup failed, but no history
      // entry exists yet, so the sweeper would never reclaim them.
      if (meta.worktree) await removeWorktree(meta.repo, meta.worktree, meta.branch).catch(() => {});
      this.scheduleSave();
      this.notifyWaiters();
      throw e;
    }

    this.scheduleSave();
    this.notifyWaiters();

    this.logWorkerEvent(id, "spawn", {
      name: meta.name,
      repo,
      task_type: opts.spec?.task_type ?? null,
      purpose: opts.spec?.purpose ?? null,
    });

    // Compose the first instruction from the prompt, the spec and the acceptance note.
    const parts: string[] = [];
    if (opts.prompt) parts.push(opts.prompt);
    const specBlock = renderSpec(opts.spec);
    if (specBlock) parts.push(specBlock);
    if (acceptancePaths.length) {
      let note =
        `A coordinator-authored acceptance test is already in the worktree at: ${acceptancePaths.join(", ")}. ` +
        `Your job is to make it pass. Do NOT modify those files.`;
      if (opts.acceptanceCommand) note += ` Verification command: ${opts.acceptanceCommand}`;
      parts.push(note);
    }

    const first = parts.join("\n\n");
    if (first) {
      try { await this.send(id, first, "prompt"); }
      catch (error) { await this.failWorker(rt, "provider_error"); throw error; }
    }
    try {
      await this.auditStrict("orchestrator", "spawn", meta.id, { repo: meta.repo, branch: meta.branch,
        provider: meta.provider, model: meta.model, purpose: meta.spec?.purpose });
    } catch (error) {
      // Never hand back a failed spawn while its worker is still running: stop it
      // first so a broken audit sink cannot orphan a live session.
      await this.failWorker(rt, "provider_error");
      throw error;
    }
    return meta;
  }

  // -------------------------------------------------------------------------
  // Sessions: resume a stopped worker on its own transcript
  // -------------------------------------------------------------------------

  /**
   * Restart a stopped worker on the transcript it already has, instead of
   * dispatching a fresh session that would have to rediscover its context.
   *
   * Worktree, branch, spec, acceptance record and control credential all survive a
   * stop, so resume rebuilds only the pi process, its worker token and the scope
   * locks. Everything an earlier run proved is dropped: a resumed worker is not the
   * settled worker that verification described.
   *
   * Refuses instead of guessing when the transcript, agent directory or worktree is
   * gone, when an outcome is already recorded, or when a shutdown is unconfirmed.
   */
  async resume(id: string, opts: ResumeOptions = {}): Promise<SessionMeta> {
    this.assertNotDraining("resume");
    this.assertOutsideBatch(id);
    const resumeEntry = this.runtimes.get(id)?.meta ?? this.history.find((entry) => entry.id === id);
    if (resumeEntry?.runner?.kind === "acp") {
      throw new Error("ACP worker sessions cannot be resumed; spawn a new session");
    }
    if (resumeEntry) this.assertSandboxMatches(resumeEntry);
    const running = this.runtimes.get(id);
    if (running && running.meta.status !== "stopped") {
      throw new Error(`session ${id} is ${running.meta.status}; stop it before resuming`);
    }
    // A stopped worker keeps its runtime until the sweeper evicts it; that meta is
    // at least as fresh as the archived copy and is the one this resume replaces.
    const entry = running?.meta ?? this.history.find((candidate) => candidate.id === id);
    if (!entry) throw new Error(`unknown session: ${id}`);
    if (entry.outcome !== undefined) throw new Error(`session ${id} is finished (${entry.outcome}); re-dispatch instead of resuming`);
    if (entry.reclaimed) throw new Error(`session ${id} had its evidence reclaimed; re-dispatch instead of resuming`);
    if (entry.status !== "stopped") throw new Error(`session ${id} is ${entry.status}; only a stopped worker can be resumed`);
    if (entry.shutdownUnconfirmed) throw new Error(`session ${id} has an unconfirmed worker shutdown; stop it before resuming`);
    if (!entry.repo || !existsSync(entry.repo)) throw new Error(`session ${id} lost its repository; re-dispatch instead of resuming`);
    if (!entry.worktree || !existsSync(entry.worktree)) throw new Error(`session ${id} lost its worktree; re-dispatch instead of resuming`);
    const transcript = this.resumableTranscript(id);
    const repoIdentity = resolveRepoIdentity(entry.repo);

    // Same slot discipline as spawn: reserve before the first await so two
    // concurrent resumes cannot both pass the cap check.
    if (this.resuming.has(id)) throw new Error("resume already in progress");
    if (budgetReason(entry)) throw new Error("worker budget exhausted");
    const resources = entry.schedule?.resources ?? [];
    if (this.resourcesBusy(resources)) throw new DispatchBusy("resource busy");
    this.reserveSlot();
    for (const key of resources) this.allocating.add(key);
    this.resuming.add(id);
    const slot = { transferred: false };
    let dispatchIdentity: string | undefined;
    try {
      if (!await this.vault.read(id)) {
        throw new Error(`session ${id} has no stored control credential; re-dispatch instead of resuming`);
      }
      this.assertRepoAvailable(repoIdentity);
      this.dispatchingRepos.set(repoIdentity, (this.dispatchingRepos.get(repoIdentity) ?? 0) + 1);
      dispatchIdentity = repoIdentity;
      const resumed = await this.resumeSession(entry, transcript, repoIdentity, opts, slot);
      return resumed;
    } finally {
      this.resuming.delete(id);
      if (dispatchIdentity) {
        const remaining = (this.dispatchingRepos.get(dispatchIdentity) ?? 0) - 1;
        if (remaining > 0) this.dispatchingRepos.set(dispatchIdentity, remaining);
        else this.dispatchingRepos.delete(dispatchIdentity);
      }
      for (const key of resources) this.allocating.delete(key);
      if (!slot.transferred) this.releaseReservation();
    }
  }

  /**
   * The single transcript a resumable worker owns. Several candidates are refused
   * rather than guessed: continuing the wrong branch of a worker's history would
   * silently detach it from its contract.
   */
  private resumableTranscript(id: string): string {
    const dir = join(this.config.dataDir, "sessions", id);
    let transcripts: string[];
    try {
      transcripts = readdirSync(dir).filter((name) => name.endsWith(".jsonl"));
    } catch {
      throw new Error(`session ${id} has no transcript directory; re-dispatch instead of resuming`);
    }
    if (!transcripts.length) throw new Error(`session ${id} has no transcript; re-dispatch instead of resuming`);
    if (transcripts.length > 1) throw new Error(`session ${id} has ${transcripts.length} transcripts; resume is ambiguous`);
    if (!existsSync(join(dir, "agent"))) {
      throw new Error(`session ${id} lost its worker agent directory; re-dispatch instead of resuming`);
    }
    return join(dir, transcripts[0]);
  }

  private async resumeSession(
    entry: SessionMeta,
    transcript: string,
    repoIdentity: string,
    opts: ResumeOptions,
    slot: { transferred: boolean },
  ): Promise<SessionMeta> {
    const id = entry.id;
    const acceptancePaths = entry.acceptance?.files ?? [];

    const provider = opts.provider ?? entry.provider ?? this.config.provider;
    const model = opts.model ?? entry.model ?? this.config.model;
    const thinking = opts.thinking ?? entry.thinking ?? this.config.thinking;
    // Fail closed before the process starts *and* before any lock is taken: a
    // failed audit append must neither leave a resumed worker running behind a
    // failed resume call nor leave the scope claimed by a session with no runtime.
    await this.auditStrict("orchestrator", "resume", id, { provider, model });
    // A crash may have left the previous container behind: clear it before the
    // deterministic --name can be reused. Missing containers are ignored.
    if (this.sandbox) await this.sandbox.removeWorker(id);

    // The spec still owns the scope: re-claim it before the process starts, so a
    // concurrent dispatch cannot take files this worker is about to edit again.
    const scope = normalizedScope(entry.spec?.scope ?? []);
    if (scope.length) {
      const claim = this.locks.claim(id, scope, "rw", repoIdentity);
      if (!claim.ok) {
        this.locks.releaseAll(id, repoIdentity);
        throw new Error(`scope conflicts with active sessions: ${this.conflictSummary(claim.conflicts)}`);
      }
    }
    const acceptanceReserved = this.reserveAcceptanceLocks(id, acceptancePaths, repoIdentity);

    const meta: SessionMeta = { ...entry, pendingQuestions: [] };
    // Nothing that described the settled previous run still applies once the
    // worker can write again, and the previous pid must never be kill-authority.
    meta.verification = undefined;
    meta.integration = undefined;
    meta.candidateReview = undefined;
    meta.reviewAcceptance = undefined;
    meta.handoff = undefined;
    meta.error = undefined;
    meta.extension = undefined;
    meta.extensionAt = undefined;
    meta.workerProcess = undefined;
    meta.shutdownUnconfirmed = true;
    meta.lockRepoIdentity = repoIdentity;
    meta.status = "starting";
    meta.lastActivity = Date.now();

    const workerToken = randomBytes(32).toString("base64url");
    const sessionDir = join(this.config.dataDir, "sessions", id);
    meta.provider = provider;
    meta.model = model;
    meta.thinking = thinking;
    const resumeSandboxPrefix = this.sandbox ? buildWorkerDockerPrefix({
      sessionId: id,
      worktree: meta.worktree,
      sessionDir,
      extensionPath: this.config.extensionPath,
      image: this.config.sandboxImage,
      network: this.config.sandboxNetwork,
      envAllow: this.config.sandboxEnvAllow,
      port: this.config.port,
      dockerBin: this.config.dockerBin,
      coordHost: this.config.sandboxCoordHost,
      user: this.config.sandboxUser,
      repo: meta.repo,
    }) : undefined;
    const client = new PiRpcClient({
      cwd: meta.worktree,
      piBin: this.config.piBin,
      provider,
      model,
      thinking,
      name: meta.name,
      sessionDir: this.sandbox ? WORKER_SESSION_DIR : sessionDir,
      resumeSession: this.sandbox ? `${WORKER_SESSION_DIR}/${transcript.split("/").pop()}` : transcript,
      extensionPath: this.sandbox ? WORKER_EXTENSION : this.config.extensionPath,
      skillDir: this.sandbox ? undefined : this.config.skillsDir || undefined,
      ...(resumeSandboxPrefix ? { spawnPrefix: resumeSandboxPrefix } : {}),
      env: {
        ...testEnv(this.config.testParallelism),
        PI_CODING_AGENT_DIR: this.sandbox ? "/session/agent" : join(sessionDir, "agent"),
        PI_COORD_URL: this.sandbox
          ? `http://${this.config.sandboxCoordHost}:${this.config.port}`
          : `http://${this.config.host}:${this.config.port}`,
        PI_COORD_SESSION_ID: id,
        PI_COORD_TOKEN: workerToken,
      },
    });

    const rt: Runtime = { meta, client, lastNotifiedQuestionIds: new Set(), acceptanceReserved, repoIdentity };
    this.runtimes.set(id, rt);
    this.workerTokens.set(workerToken, id);
    slot.transferred = true;
    this.releaseReservation();
    this.wireEvents(rt);
    // Reclamation and report paths read history too: it must not keep describing
    // this session as stopped while a worker is running again.
    this.archive(meta);

    // Read the runtime's status as it is now: a concurrent pi_stop can change it
    // while this worker is starting up.
    const currentStatus = (): SessionStatus => this.runtimes.get(id)?.meta.status ?? "stopped";

    try {
      // Durable ownership precedes start; a crash before PID capture fails closed.
      await this.flush();
      await client.start();
      if (client.pid !== undefined) meta.workerProcess = await captureWorkerProcess(client.pid);
      await this.flush();
      if (currentStatus() === "stopped") throw new Error(`session ${id} stopped during resume`);
      meta.status = "idle";
    } catch (e) {
      if (currentStatus() !== "stopped") {
        meta.status = "error";
        meta.error = String(e);
      }
      try {
        await client.stop();
        if (this.sandbox) await this.sandbox.removeWorker(id);
      } catch {
        this.publishHandoff(rt, "shutdown_failed", false);
        this.archive(meta);
        throw new Error("worker resume failed and shutdown is unconfirmed; locks retained");
      }
      meta.shutdownUnconfirmed = false;
      this.workerTokens.delete(workerToken);
      this.releaseRuntimeReservations(rt);
      this.archive(meta);
      this.scheduleSave();
      this.notifyWaiters();
      throw e;
    }

    this.scheduleSave();
    this.notifyWaiters();

    // The contract is already in the transcript; only an explicit nudge is sent.
    if (opts.prompt) {
      try { await this.send(id, opts.prompt, "prompt"); }
      catch (error) { await this.failWorker(rt, "provider_error"); throw error; }
    }
    return meta;
  }

  private wireEvents(rt: Runtime): void {
    rt.client.on("event", (event: PiEvent) => {
      if (rt.meta.status === "stopped" || rt.meta.status === "stopping" || rt.stopping) return;
      rt.meta.lastActivity = Date.now();
      switch (event.type) {
        case "agent_start":
          rt.lastProgressAt ??= Date.now();
          rt.activeTools ??= new Set();
          rt.meta.handoff = undefined;
          if (rt.meta.outcome === undefined) rt.meta.status = "working";
          break;
        case "agent_settled":
          rt.activeTools?.clear();
          rt.toolStarts?.clear();
          if (rt.stopping) break;
          if (rt.providerFailed) { void this.failWorker(rt, "provider_error"); break; }
          if (rt.meta.outcome === undefined) rt.meta.status = "idle";
          if (rt.meta.outcome === undefined && rt.meta.lastText?.trim()) this.publishHandoff(rt, "awaiting_acceptance", false);
          void this.refreshStats(rt, true);
          break;
        case "message_update":
          if (["text_delta", "thinking_delta", "toolcall_delta"].includes(event.assistantMessageEvent?.type)) {
            rt.lastProgressAt = Date.now();
            if (rt.meta.handoff?.kind === "provider_wait") rt.meta.handoff = undefined;
          }
          break;
        case "tool_execution_start":
          rt.meta.ranTool = true;
          (rt.activeTools ??= new Set()).add(event.toolCallId);
          (rt.toolStarts ??= new Map()).set(event.toolCallId, Date.now());
          rt.lastProgressAt = Date.now();
          // A worker that starts executing a tool is demonstrably active again;
          // drop a stale stall warning that a previous quiet period published.
          if (rt.meta.handoff?.kind === "provider_wait") rt.meta.handoff = undefined;
          break;
        case "tool_execution_end":
          rt.activeTools?.delete(event.toolCallId);
          rt.toolStarts?.delete(event.toolCallId);
          rt.lastProgressAt = Date.now();
          break;
        case "auto_retry_start":
          rt.providerFailed = false;
          break;
        case "auto_retry_end":
          if (event.success === false) {
            rt.providerFailed = true;
            if (event.finalError) rt.meta.failureClass = classifyFailure(String(event.finalError));
            void this.failWorker(rt, "provider_error");
          }
          break;
        case "message_end": {
          const msg = event.message;
          if (msg?.role === "assistant") {
            rt.providerFailed = msg.stopReason === "error" || msg.stopReason === "aborted";
            if (rt.providerFailed) rt.meta.failureClass = msg.stopReason === "aborted" ? "unknown" : classifyFailure(String(msg.errorMessage ?? ""));
            if (!rt.providerFailed) rt.lastProgressAt = Date.now();
            const text = textOf(msg);
            if (text) rt.meta.lastText = text;
          }
          // A long turn must not hide turns/tokens until agent_settled.
          if (rt.meta.schedule) void this.refreshStats(rt, true);
          else this.refreshRunningStats(rt);
          break;
        }
        case "entry_appended":
          if (event.entry?.id) rt.meta.lastEntryId = event.entry.id;
          break;
        default:
          break;
      }
      this.notifyWaiters();
    });

    rt.client.on("ui_request", (request: UiRequest) => {
      if (rt.meta.status === "stopped" || rt.meta.status === "error" || rt.meta.status === "stopping" || rt.meta.outcome !== undefined) return;
      // Fire-and-forget UI updates never block the conversation.
      if (
        request.method === "notify" ||
        request.method === "setStatus" ||
        request.method === "setWidget" ||
        request.method === "setTitle" ||
        request.method === "set_editor_text"
      ) {
        return;
      }
      if (!rt.meta.pendingQuestions.some((q) => q.id === request.id)) {
        rt.meta.pendingQuestions.push(request);
      }
      this.notifyWaiters();
    });

    rt.client.on("shutdown_failed", () => {
      rt.meta.status = "error";
      rt.meta.error = "worker shutdown could not be confirmed; locks retained";
      this.publishHandoff(rt, "shutdown_failed", false);
    });
    rt.client.on("exit", () => {
      if (rt.meta.status !== "stopped" && !rt.stopping) {
        rt.meta.failureClass = "process";
        rt.meta.status = "error";
        rt.meta.error = "pi rpc exited";
      }
      rt.meta.shutdownUnconfirmed = false;
      rt.meta.pendingQuestions = [];
      this.releaseRuntimeReservations(rt);
      if (!rt.stopping && rt.meta.outcome === undefined) this.publishHandoff(rt, "worker_exited", true);
      for (const [token, sid] of this.workerTokens) if (sid === rt.meta.id) this.workerTokens.delete(token);
      this.notifyWaiters();
      this.scheduleSave();
    });
  }

  private publishHandoff(rt: Runtime, kind: WorkerHandoff["kind"], safe: boolean): void {
    rt.meta.handoff = { id: randomBytes(12).toString("hex"), kind, at: Date.now(),
      safeToTakeOver: safe, locksReleased: safe,
      action: kind === "provider_wait" ? "wait_or_stop" : kind === "awaiting_acceptance" ? "accept_and_finish"
        : safe ? "take_over" : "resolve_shutdown" };
    this.scheduleSave();
    this.notifyWaiters();
  }

  /** The daemon owns this watchdog; it never asks the stalled model to report its own failure. */
  private async checkWorkerHealth(now = Date.now()): Promise<void> {
    if (this.healthChecking) return;
    this.healthChecking = true;
    try {
      for (const rt of this.runtimes.values()) {
        if (rt.recovering || rt.stopping || rt.meta.outcome !== undefined || rt.meta.pendingQuestions.length) continue;
        if (rt.meta.status === "working" && !rt.activeTools?.size) {
          const quiet = now - (rt.lastProgressAt ?? rt.meta.lastActivity);
          if (quiet >= this.config.workerStallMs) await this.failWorker(rt, "provider_timeout");
          else if (quiet >= this.config.workerWarnMs && rt.meta.handoff?.kind !== "provider_wait")
            this.publishHandoff(rt, "provider_wait", false);
        } else if (rt.meta.status === "idle" && now - rt.meta.lastActivity >= this.config.workerIdleMs) {
          await this.failWorker(rt, "owner_timeout");
        }
      }
    } finally { this.healthChecking = false; }
  }

  private async failWorker(rt: Runtime, reason: WorkerHandoff["kind"]): Promise<void> {
    if (rt.recovering || rt.stopping || rt.meta.status === "stopped") return;
    const m = rt.meta;
    if (reason === "provider_timeout") m.failureClass = "timeout";
    if (reason === "budget_exhausted") m.failureClass = "budget";
    const retry = !!m.schedule?.max_retries && !m.retryCount && !rt.meta.ranTool && !m.pendingQuestions.length &&
      !m.outcome && !m.verification && !m.pr && !m.integration && m.instructionsSent === 1 &&
      (reason === "provider_timeout" || (reason === "provider_error" && ["transient","rate_limit"].includes(m.failureClass ?? "")));
    rt.recovering = true;
    try {
      if (retry && !this.draining) {
        const progress = rt.lastProgressAt;
        await new Promise(resolve => setTimeout(resolve, m.failureClass === "rate_limit" ? 5000 : 1500));
        if (this.runtimes.get(m.id) !== rt || rt.stopping || m.status !== "working" || m.outcome ||
            rt.meta.ranTool || m.pendingQuestions.length || rt.lastProgressAt !== progress) return;
        await this.refreshStats(rt, true);
        if (m.budgetStop) {
          reason = "budget_exhausted";
          m.failureClass = "budget";
        } else if (rt.cancelRecovery || m.status !== "working" || m.outcome || rt.meta.ranTool ||
                   m.pendingQuestions.length || rt.lastProgressAt !== progress) return;
      }
      if (rt.stopping || this.runtimes.get(m.id) !== rt || (m.status as string) === "stopped") return;
      await this.stop(m.id, { preserveWorktree: true }, true);
      if (retry && !rt.cancelRecovery && !this.draining && !m.shutdownUnconfirmed && !budgetReason(m) && !m.outcome &&
          !rt.meta.ranTool && m.instructionsSent === 1 && this.runtimes.get(m.id) === rt) {
        m.retryCount = 1;
        try {
          await this.flush();
          if (!rt.cancelRecovery && !this.draining && this.runtimes.get(m.id) === rt) {
            await this.resume(m.id, { prompt: "Continue the original task after a transient provider interruption. Check current state first. Never repeat an external action." });
            return;
          }
        } catch {
          if (this.runtimes.get(m.id) !== rt) return;
          reason = "recovery_failed";
        }
      }
      this.publishHandoff(rt, reason, true);
      this.archive(rt.meta);
      this.scheduleSave();
    } catch {
      rt.meta.status = "error";
      rt.meta.failureClass = "shutdown";
      rt.meta.error = "worker shutdown could not be confirmed; locks retained";
      this.publishHandoff(rt, "shutdown_failed", false);
    } finally {
      rt.recovering = false;
      if (m.budgetStop && m.status === "working" && !rt.stopping) void this.failWorker(rt, "budget_exhausted");
    }
  }

  async recoverControl(id: string, scopeKey: string): Promise<{ controlKey: string; scopeKey: string }> {
    const meta = this.snapshot(id);
    if (!meta.scopeKeyHash || createHash("sha256").update(scopeKey).digest("hex") !== meta.scopeKeyHash)
      throw new Error("invalid scope_key for worker recovery");
    const keys = await this.vault.read(id);
    if (!keys || createHash("sha256").update(keys.controlKey).digest("hex") !== meta.controlKeyHash
      || keys.scopeKey !== scopeKey) throw new Error("worker credentials unavailable; use authorized local administration");
    return keys;
  }

  private async refreshStats(rt: Runtime, includeCost = false): Promise<void> {
    try {
      const state = await rt.client.getState();
      // A worker that does not report a model (older pi, or a test double) must
      // not erase the provider/model the session was started with: resume would
      // otherwise silently fall back to the daemon default.
      if (typeof state.model?.provider === "string" && state.model.provider) rt.meta.provider = state.model.provider;
      if (typeof state.model?.id === "string" && state.model.id) rt.meta.model = state.model.id;
      if (typeof state.thinkingLevel === "string" && state.thinkingLevel) rt.meta.thinking = state.thinkingLevel;
      if (typeof state.sessionName === "string") rt.meta.name = state.sessionName;

      if (includeCost) {
        const stats = await rt.client.getSessionStats();
        if (!rt.meta.costRecordId) {
          rt.meta.cost = stats.cost;
          rt.meta.costSource = "reported";
        }
        rt.meta.tokens = stats.tokens;
        rt.meta.context = stats.contextUsage;
        rt.meta.turns = stats.assistantMessages ?? rt.meta.turns;
        rt.meta.statsAt = Date.now();
        this.enforceBudget(rt);
      }
    } catch {
      if (includeCost) this.enforceBudget(rt, true);
    }
  }

  private enforceBudget(rt: Runtime, unavailable = false) {
    const m = rt.meta, limits = m.schedule;
    if (!limits || m.outcome || rt.stopping || !["idle","working"].includes(m.status) || this.runtimes.get(m.id) !== rt) return;
    const noTokens = !m.tokens || ![m.tokens.total, m.tokens.input, m.tokens.output].some(Number.isFinite);
    const missing = ((limits.max_tokens || limits.max_work_tokens) && noTokens) ||
      (limits.max_cache_read_tokens && noTokens) || (limits.max_turns && !Number.isFinite(m.turns)) ||
      (limits.max_usd && !Number.isFinite(m.cost) && noTokens);
    const reason = budgetReason(m) ?? ((missing || unavailable) && hasBudget(limits) ? "stats_unavailable" : undefined);
    if (!reason) return;
    m.budgetStop = reason;
    void this.failWorker(rt, "budget_exhausted");
  }

  /**
   * Mid-run stats refresh while a worker is not stopped. Long turns otherwise
   * show stale turns/tokens until agent_settled; throttle per worker so a busy
   * live worker costs at most one stats round-trip per window. Settled, stop,
   * wait and report reads stay unthrottled.
   */
  private refreshRunningStats(rt: Runtime): void {
    if (rt.meta.status === "stopped" || rt.meta.status === "stopping" || rt.stopping) return;
    const now = Date.now();
    if (now - (rt.lastStatsRefreshAt ?? 0) < STATS_REFRESH_THROTTLE_MS) return;
    rt.lastStatsRefreshAt = now;
    void this.refreshStats(rt, true);
  }

  get(id: string): Runtime {
    const rt = this.runtimes.get(id);
    if (!rt) throw new Error(`unknown session: ${id}`);
    return rt;
  }

  /** Sessions that still occupy a concurrency slot (stopped/errored ones do not). */
  private activeCount(): number {
    let n = 0;
    for (const rt of this.runtimes.values()) {
      if (rt.meta.status === "starting" || rt.meta.status === "idle" || rt.meta.status === "working"
        || rt.meta.status === "stopping" || (rt.meta.status === "error" && !rt.client.hasExited)) n++;
    }
    n += this.history.filter(entry => entry.shutdownUnconfirmed && !this.runtimes.has(entry.id)).length;
    return n;
  }

  /** Public: number of active workers (for the parallelism advisory). */
  activeWorkers(): number {
    return this.activeCount();
  }

  /** Public: successful spawns since this daemon started (Prometheus counter). */
  spawnsSinceStart(): number {
    return this.spawnCount;
  }

  /** Public: successful verifications since this daemon started (Prometheus counter). */
  verificationsSinceStart(): number {
    return this.verificationCount;
  }

  /** Public: successful merges since this daemon started (Prometheus counter). */
  mergesSinceStart(): number {
    return this.mergeCount;
  }

  /** Public: spawns/resumes that reserved a slot but have not registered yet. */
  pendingSpawns(): number {
    return this.reserved;
  }

  /** Claim a concurrency slot synchronously; throws when the cap (including in-flight spawns) is hit. */
  private reserveSlot(): void {
    if (this.activeCount() + this.reserved >= this.config.maxSessions) {
      throw new DispatchBusy(`max sessions reached (${this.config.maxSessions})`);
    }
    this.reserved++;
  }

  private releaseReservation(): void {
    if (this.reserved > 0) this.reserved--;
  }

  /** Undo all lock reservations made while starting a session that then failed. */
  /** `path @ session` list for a rejected claim, without leaking anything else. */
  private conflictSummary(conflicts: Lock[]): string {
    return conflicts.map((c) => `${c.path} @ ${c.sessionId}`).join(", ");
  }

  /**
   * Reserve Codex-owned acceptance paths for a session. LockManager skips
   * same-owner collisions, so precheck under a temporary distinct owner first:
   * that surfaces overlaps with any existing lock (including another Codex-held
   * acceptance reservation), then re-claim under the shared "codex" owner so the
   * worker never owns its own tests. Returns whether the reservation was taken.
   */
  private reserveAcceptanceLocks(sessionId: string, acceptancePaths: string[], repoIdentity: string): boolean {
    if (!acceptancePaths.length) return false;
    const pre = this.locks.claim(ACCEPTANCE_PRECHECK_OWNER, acceptancePaths, "rw", repoIdentity);
    if (!pre.ok) {
      this.locks.releaseAll(sessionId, repoIdentity);
      this.scheduleSave();
      throw new DispatchBusy(`acceptance files conflict with active locks: ${this.conflictSummary(pre.conflicts)}`);
    }
    this.locks.release(ACCEPTANCE_PRECHECK_OWNER, acceptancePaths, repoIdentity);

    const claimed = this.locks.claim("codex", acceptancePaths, "rw", repoIdentity);
    if (!claimed.ok) {
      // Not expected (no await between precheck and claim), but never leak partial reservations.
      this.locks.releaseAll(sessionId, repoIdentity);
      this.scheduleSave();
      throw new DispatchBusy(`acceptance files conflict with active locks: ${this.conflictSummary(claimed.conflicts)}`);
    }
    return true;
  }

  private releaseSpawnReservations(
    id: string,
    acceptancePaths: string[],
    acceptanceReserved: boolean,
    repoIdentity: string,
  ): void {
    this.locks.releaseAll(id, repoIdentity);
    if (acceptanceReserved && acceptancePaths.length) this.locks.release("codex", acceptancePaths, repoIdentity);
    this.scheduleSave();
  }

  /** Drop live reservations once, before a later worker can acquire the same codex paths. */
  private releaseRuntimeReservations(rt: Runtime): void {
    const reserved = Boolean(rt.acceptanceReserved);
    rt.acceptanceReserved = false;
    this.releaseSpawnReservations(rt.meta.id, rt.meta.acceptance?.files ?? [], reserved, rt.repoIdentity);
  }

  markExtension(sessionId: string): void {
    const rt = this.runtimes.get(sessionId);
    if (!rt) return;
    rt.meta.extension = true;
    rt.meta.extensionAt = Date.now();
    this.notifyWaiters();
  }

  list(): SessionMeta[] {
    return [...this.runtimes.values()].map((rt) => this.snapshotOf(rt))
      .concat(this.history.filter(meta => meta.shutdownUnconfirmed && !this.runtimes.has(meta.id)));
  }

  /**
   * Live runtimes plus every archived session the daemon still knows, newest
   * activity first. The read-only console reads this: showing only live
   * sessions left its outcome/verification columns permanently empty while
   * `/metrics` counted the archived ones.
   */
  allSessions(limit = 200): SessionMeta[] {
    const live = this.list();
    const ids = new Set(live.map((meta) => meta.id));
    const archived = this.history.filter((meta) => !ids.has(meta.id))
      .sort((left, right) => (right.lastActivity ?? 0) - (left.lastActivity ?? 0))
      .slice(0, Math.max(0, limit));
    return live.concat(archived.map((meta) => ({ ...meta, pendingQuestions: [...meta.pendingQuestions] })));
  }

  snapshot(id: string): SessionMeta {
    const rt = this.runtimes.get(id);
    if (rt) return this.snapshotOf(rt);
    const historic = this.history.find((entry) => entry.id === id);
    if (historic) return { ...historic, pendingQuestions: [...historic.pendingQuestions] };
    throw new Error(`unknown session: ${id}`);
  }

  /** Enforce a worker capability without ever persisting or echoing its plaintext. */
  assertControl(id: string, controlKey?: string): void {
    const hash = this.snapshot(id).controlKeyHash;
    if (!hash) return; // Sessions created before capability rollout remain legacy-unprotected.
    if (!controlKey) throw new Error(`control_key required for session ${id}`);
    const expected = Buffer.from(hash, "hex");
    const actual = createHash("sha256").update(controlKey).digest();
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
      throw new Error(`invalid control_key for session ${id}`);
    }
  }

  assertControlsForAll(controlKeys: Record<string, string> = {}): void {
    for (const meta of this.mergedHistory()) this.assertControl(meta.id, controlKeys[meta.id]);
  }

  assertControlsForActiveRepo(id: string, controlKeys: Record<string, string> = {}): void {
    const repoIdentity = resolveRepoIdentity(this.snapshot(id).repo);
    for (const rt of this.runtimes.values()) {
      if (rt.repoIdentity === repoIdentity && rt.meta.status !== "stopped") {
        this.assertControl(rt.meta.id, controlKeys[rt.meta.id]);
      }
    }
  }

  workerSessionForToken(token: string): string | undefined {
    return this.workerTokens.get(token);
  }

  hasProtectedSessions(): boolean {
    return this.mergedHistory().some((meta) => meta.controlKeyHash !== undefined);
  }

  assertSameScope(from: string, to: string): void {
    const source = this.snapshot(from);
    const target = this.snapshot(to);
    if (!source.scopeKeyHash || !target.scopeKeyHash || source.scopeKeyHash !== target.scopeKeyHash) {
      throw new Error("worker target is outside this session scope");
    }
  }

  scopedBoardName(id: string, board: string): string {
    const scope = this.snapshot(id).scopeKeyHash;
    if (!scope) throw new Error("legacy worker has no scoped board");
    return `${scope}:${board}`;
  }

  private snapshotOf(rt: Runtime): SessionMeta {
    const now = Date.now();
    let longestToolMs = 0;
    for (const start of rt.toolStarts?.values() ?? []) longestToolMs = Math.max(longestToolMs, now - start);
    const resources = !rt.client || rt.client.hasExited ? undefined : {
      load: rt.load && now - rt.load.sampledAt <= 15000 ? rt.load : undefined,
      activeTools: rt.activeTools?.size ?? 0, longestToolMs, slow: longestToolMs >= 120000,
      parallelism: this.sandbox ? 0 : this.config.testParallelism,
    };
    return { ...rt.meta, resources, pendingQuestions: [...rt.meta.pendingQuestions] };
  }

  private knownSessions(): SessionMeta[] {
    return [...this.runtimes.values()].map((rt) => rt.meta).concat(this.history);
  }

  /** Reject dependency graphs with cycles (including cycles already recorded in history). */
  private assertDependencyGraphAcyclic(): void {
    const graph = new Map<string, string[]>();
    for (const meta of this.mergedHistory()) graph.set(meta.id, meta.blockedBy ?? []);
    const visiting = new Set<string>();
    const done = new Set<string>();
    const visit = (id: string, path: string[]): void => {
      if (done.has(id)) return;
      if (visiting.has(id)) throw new Error(`dependency cycle detected: ${[...path, id].join(" -> ")}`);
      visiting.add(id);
      for (const dep of graph.get(id) ?? []) {
        if (!graph.has(dep)) continue;
        visit(dep, [...path, id]);
      }
      visiting.delete(id);
      done.add(id);
    };
    for (const id of graph.keys()) visit(id, []);
  }

  private dependencySatisfied(meta: SessionMeta): { satisfied: boolean; failed: boolean; label: string } {
    const label = `${meta.id} (${meta.outcome ?? meta.status})`;
    if (meta.outcome==="handed_off") {
      const full=this.batches.some(b=>b.receipt && b.members.some(m=>m.session_id===meta.id && m.adoption==="full"));
      return { satisfied:full,failed:!full,label:full ? label : label+" (not fully adopted)" };
    }
    const facts = proofState(meta);
    if (facts.status === "unknown") return { satisfied: false, failed: true,
      label: label + " (historical proof unavailable; verify a fresh candidate before depending on it)" };
    if (facts.status === "expired" && meta.outcome && FINISHED_OUTCOMES.has(meta.outcome)
      && facts.kind === "passed" && (!facts.reviewRequired || facts.reviewed)
      && (facts.mergedSha || !facts.changed)) return { satisfied: true, failed: false, label };
    if (meta.integration && (!meta.verification || facts.mergedSha)) return { satisfied: true, failed: false, label };
    if (meta.outcome === "abandoned" || meta.status === "error") return { satisfied: false, failed: true, label };
    if (meta.outcome !== undefined && meta.verification?.passed && !meta.verification.codeChanged) {
      return { satisfied: true, failed: false, label };
    }
    return { satisfied: false, failed: false, label };
  }

  /**
   * `blocked_by` is a hard spawn gate: dependencies must already be integrated.
   * Cycles, unknown ids and failed dependencies fail closed instead of queuing a
   * session nobody will start.
   */
  private assertDependenciesSatisfied(ids: string[]): void {
    if (ids.length > 32) throw new Error("blocked_by accepts at most 32 session ids");
    this.assertDependencyGraphAcyclic();
    const known = new Map(this.mergedHistory().map((meta) => [meta.id, meta] as const));
    const unknown = ids.filter((id) => !known.has(id));
    if (unknown.length) throw new Error(`unknown dependency: ${unknown.join(", ")}`);
    const results = ids.map((id) => ({ ...this.dependencySatisfied(known.get(id)!), id }));
    const failed = results.filter((result) => result.failed);
    if (failed.length) throw new Error(`deps_failed: ${failed.map((result) => result.label).join(", ")}`);
    const blocked = results.filter((result) => !result.satisfied);
    if (blocked.length) throw new Error(`blocked_by sessions are not integrated yet: ${blocked.map((result) => result.label).join(", ")}`);
  }

  /** Refuse to silently change a session's recorded isolation backend after a config change. */
  private assertSandboxMatches(meta: SessionMeta): void {
    const recorded = meta.sandbox?.kind ?? "worktree";
    const effective = this.sandbox ? "docker" : "worktree";
    if (recorded !== effective) {
      throw new Error(`session ${meta.id} was recorded with the ${recorded} sandbox but the daemon now uses ${effective}; restart with the original backend or spawn a new session`);
    }
  }

  private assertOutsideBatch(id: string): void {
    if (this.batches.some(b => !b.cancelledAt && !b.receipt && b.members.some(m => m.session_id === id)))
      throw new Error("worker has a pending batch handoff; cancel it before modifying the worker");
  }

  private assertUnfinished(rt: Runtime): void {
    if (rt.meta.outcome !== undefined) throw new Error(`session ${rt.meta.id} is finished`);
    this.assertOutsideBatch(rt.meta.id);
    if (rt.meta.status === "stopping") throw new Error("session is stopping; worker is not writable");
    if (rt.meta.handoff?.kind === "shutdown_failed") throw new Error("worker shutdown is unconfirmed; resolve shutdown before further mutations");
  }

  async send(
    id: string,
    message: string,
    mode: "prompt" | "steer" | "followup" = "prompt",
    countInstruction = true,
    opts: { provider?: string; model?: string; maxInstructions?: number } = {},
  ): Promise<void> {
    const rt = this.get(id);
    this.assertRepoAvailable(rt.repoIdentity);
    this.assertUnfinished(rt);
    if (rt.recovering || budgetReason(rt.meta)) throw new Error("worker recovering or budget exhausted");
    // Delivery stays synchronous up to the RPC await: the audit entry is queued
    // before dispatch without adding a hop to the instruction path.
    this.auditBestEffort("orchestrator", "send", id, { mode, chars: message.length });
    rt.meta.verification = undefined;
    rt.meta.integration = undefined;
    rt.meta.candidateReview = undefined;
    if (rt.meta.status === "error" || rt.meta.status === "stopped") {
      throw new Error(`session ${id} is ${rt.meta.status}`);
    }

    // Reserve the instruction slot synchronously, before the first await: a
    // read-then-act gate in a caller (the dashboard's Send button) let two
    // concurrent requests both pass and deliver the same instruction twice.
    let reservedInstruction = false;
    if (countInstruction && opts.maxInstructions !== undefined) {
      const sent = rt.meta.instructionsSent ?? 0;
      if (sent >= opts.maxInstructions) {
        throw new Error(`two-strikes gate: this session already has ${sent} instruction(s); take the work over instead`);
      }
      rt.meta.instructionsSent = sent + 1;
      reservedInstruction = true;
    }

    const previousStatus = rt.meta.status;
    if (previousStatus !== "working") {
      rt.lastProgressAt = Date.now();
      rt.meta.handoff = undefined;
      rt.providerFailed = false;
      rt.meta.failureClass = undefined;
    }
    rt.meta.status = "working"; // Reserve the pending instruction before the first RPC await.
    try {
      if (opts.model) {
        const provider = opts.provider ?? rt.meta.provider ?? this.config.provider;
        await rt.client.setModel(provider, opts.model);
      }
      if (mode === "steer") await rt.client.steer(message);
      else if (mode === "followup") await rt.client.followUp(message);
      else if (rt.client.isStreaming) await rt.client.prompt(message, "followUp");
      else await rt.client.prompt(message);
    } catch (error) {
      if (rt.meta.status === "working" && !rt.client.isStreaming) rt.meta.status = previousStatus;
      // The instruction was not delivered: give the reserved slot back so a
      // retry is not charged twice.
      if (reservedInstruction) {
        rt.meta.instructionsSent = Math.max(0, (rt.meta.instructionsSent ?? 1) - 1);
      }
      throw error;
    }

    if (countInstruction) {
      rt.meta.orchestratorChars = (rt.meta.orchestratorChars ?? 0) + message.length;
      if (!reservedInstruction) rt.meta.instructionsSent = (rt.meta.instructionsSent ?? 0) + 1;
    }
    rt.meta.lastActivity = Date.now();
    this.notifyWaiters();
  }

  async wait(ids: string[], until: "settled" | "idle" | "question" | "ci", timeoutMs: number, afterNoticeIds: string[] = []): Promise<WaitResult> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const sessions = ids.map((id) => this.snapshot(id));
      const done = until === "ci"
        ? sessions.some(s => s.ci?.noticeId && !afterNoticeIds.includes(s.ci.noticeId))
        : until === "question"
          ? sessions.some((s) => s.pendingQuestions.length > 0)
          : sessions.every((s) => s.status !== "working" && s.status !== "starting" && s.status !== "stopping");
      const terminal = sessions.some((s) => s.status === "error" || s.status === "stopped");

      const attention = sessions.some((s) => s.handoff && !afterNoticeIds.includes(s.handoff.id));
      const recovering = ids.some(id => this.runtimes.get(id)?.recovering);
      if (attention || ((done || terminal) && !recovering)) {
        // Make sure fresh cost/context is reflected in the returned snapshot.
        await Promise.all(sessions.filter((s) => this.runtimes.has(s.id) && s.status !== "stopped").map((s) => this.refreshStats(this.get(s.id), true)));
        return { sessions: ids.map((id) => this.snapshot(id)), timedOut: false };
      }
      if (Date.now() >= deadline) return { sessions, timedOut: true };
      await this.sleepWithWake(Math.min(400, Math.max(20, deadline - Date.now())));
    }
  }

  private sleepWithWake(ms: number): Promise<void> {
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.waiters.delete(waiter);
        resolve();
      };
      const timer = setTimeout(finish, ms);
      const waiter = () => finish();
      this.waiters.add(waiter);
    });
  }

  // -------------------------------------------------------------------------
  // Sessions: operations
  // -------------------------------------------------------------------------

  async tail(id: string, since?: string, max = 40): Promise<TailResult> {
    const rt = this.get(id);
    const { entries, leafId } = await rt.client.getEntries(since);
    // A cursor-driven read must return the oldest unseen page. Returning the
    // newest slice while handing out leafId as the cursor silently skipped the
    // middle when callers polled with a small max. Without a cursor, keep the
    // established tail behavior and explicitly report omitted older entries.
    const sliced = since === undefined ? entries.slice(-max) : entries.slice(0, max);
    const lastReturned = sliced.at(-1)?.id;
    if (sliced.length > 0 && (typeof lastReturned !== "string" || !lastReturned)) {
      throw new Error("transcript entry has no cursor id; cannot return a safe incremental page");
    }
    const nextCursor = typeof lastReturned === "string" ? lastReturned : since ?? null;
    return {
      entries: sliced, leafId, lastEntryId: nextCursor, nextCursor,
      hasMore: since !== undefined && entries.length > sliced.length,
      truncatedBefore: since === undefined && entries.length > sliced.length,
    };
  }

  async diff(id: string): Promise<DiffSummary> {
    const rt = this.get(id);
    return worktreeDiff(rt.meta.worktree, rt.meta.baseRef);
  }

  async commit(id: string, message: string): Promise<string> {
    const rt = this.get(id);
    this.assertUnfinished(rt);
    return this.withRepoGuard(rt, async () => {
      if (rt.meta.status !== "idle" && rt.meta.status !== "stopped") throw new Error("settle the worker before committing");
      // Same attribution base as verification: after the worker merges the target
      // into its branch, the target's own commits must not read as its changes.
      let commitBase = rt.meta.baseRef;
      try {
        commitBase = await reviewDiffBase(rt.meta.worktree, rt.meta.baseRef, await currentBranch(rt.meta.repo));
      } catch { /* keep the spawn base when the target branch is not resolvable */ }
      await checkChanges(rt.meta, commitBase);
      rt.meta.verification = undefined;
      rt.meta.integration = undefined;
      rt.meta.candidateReview = undefined;
      const sha = await commitAll(rt.meta.worktree, message, { disableHooks: rt.meta.sandbox?.kind === "docker" });
      await this.auditStrict("orchestrator", "commit", id, { sha });
      return sha;
    });
  }

  /** Record a complete orchestrator judgment; this does not replace the actual acceptance command. */
  async review(id: string, verificationId: string, input: CandidateReviewInput): Promise<CandidateReview> {
    const rt = this.get(id);
    this.assertUnfinished(rt);
    return this.withRepoGuard(rt, async () => {
      if (!verificationId || rt.meta.verification?.id !== verificationId) throw new Error("review verification ID does not match the current candidate");
      await rt.client.refreshStreaming();
      if (rt.client.isStreaming || rt.meta.pendingQuestions.length) throw new Error("settle worker and questions before review");
      const proof = await this.integrationGate.assertCurrent(rt.meta, rt.meta.verification.targetBranch, false, false);
      validateCandidateReview(rt.meta.spec, proof.existingValidationChanges, input);
      const record = { ...structuredClone(input), verificationId, reviewedAt: Date.now() };
      await this.auditStrict("orchestrator", "review", id, { verificationId,
        requirements: input.requirements.length, testChanges: input.test_changes.length });
      rt.meta.candidateReview = record;
      this.scheduleSave();
      return structuredClone(record);
    });
  }

  private assertRepoAvailable(identity: string): void {
    if (this.busyRepos.has(identity)) throw new DispatchBusy("repository is verifying or integrating; retry after it completes");
  }

  authorizeWrite(id: string): void {
    const rt = this.get(id);
    this.assertRepoAvailable(rt.repoIdentity);
    this.assertUnfinished(rt);
    if (rt.meta.status === "stopped" || rt.meta.status === "error" || rt.meta.status === "stopping") throw new Error("worker is not writable");
    rt.meta.verification = undefined;
    rt.meta.integration = undefined;
    rt.meta.candidateReview = undefined;
  }

  private async withRepoGuard<T>(rt: Pick<Runtime,"repoIdentity">, fn: () => Promise<T>): Promise<T> {
    this.assertRepoAvailable(rt.repoIdentity);
    if (this.dispatchingRepos.has(rt.repoIdentity)) throw new Error("repository has a dispatch in flight; retry after it settles");
    this.busyRepos.add(rt.repoIdentity);
    try { return await fn(); } finally { this.busyRepos.delete(rt.repoIdentity); }
  }

  async verify(id: string, into?: string, timeoutMs = 600_000, verifyLanded = false): Promise<Verification> {
    const rt = this.get(id);
    this.assertUnfinished(rt);
    this.assertSandboxMatches(rt.meta);
    return this.withRepoGuard(rt, async () => {
      await rt.client.refreshStreaming();
      if (rt.client.isStreaming || rt.meta.pendingQuestions.length) throw new Error("settle the worker and its questions before verification");
      const prior = rt.meta.verification;
      const branch = into ?? await currentBranch(rt.meta.repo);
      if (verifyLanded && (!prior || prior.targetBranch !== branch || prior.workerSha !== await resolveRef(rt.meta.worktree, "HEAD"))) {
        throw new Error("landed verification requires the original PR, worker and target");
      }
      const landed = verifyLanded && prior ? await observeLanding((await this.delivery(rt.meta.repo, rt.meta.branch, rt.meta.pr?.forgeWeb)).client, rt.meta, prior)
        .finally(() => this.scheduleSave()) : undefined;
      if (!verifyLanded && rt.meta.pr?.state === "MERGED") throw new Error("use pi_verify landed=true for merged PR");
      // Keep the original binding retryable if the landed run throws before writing a proof.
      rt.meta.verification = landed && prior ? { ...prior, passed: false } : undefined;
      rt.meta.integration = undefined;
      rt.meta.candidateReview = undefined;
      this.scheduleSave();
      const proof = await this.integrationGate.verify(rt.meta, branch,
        (cwd, command, validatorTimeout, env) => {
          const effectiveTimeout = validatorTimeout ?? timeoutMs;
          return this.sandbox
            ? this.sandbox.run(cwd, command, effectiveTimeout, env, rt.meta.repo)
            : runCommand(command, cwd, effectiveTimeout, false, { ...testEnv(this.config.testParallelism), ...env });
        },
        timeoutMs, landed);
      // Audit before the proof becomes usable: `pi_merge` only re-checks the
      // recorded verification (assertCurrent), so writing it first would let a
      // failed audit append still leave a mergeable "passed" candidate behind.
      await this.auditStrict("orchestrator", "verify", id, { verificationId: proof.id, passed: proof.passed,
        targetBranch: proof.targetBranch, evidence: proof.evidence?.dir ?? null,
        evidenceManifestSha256: proof.evidence?.manifestSha256 ?? null });
      rt.meta.verification = proof;
      if (proof.passed) this.verificationCount += 1;
      this.scheduleSave();
      return proof;
    });
  }

  /** A handoff freezes candidates. Only an exact joint receipt closes their workstreams. */
  async batch(value: unknown) {
    const input = parseBatch(value);
    const { action } = input;
    const existing = this.batches.find((b) => b.id === input.batch_id);
    if (action === "handoff" && input.batch_id) throw new Error("handoff must create a new batch");
    const ids = (existing?.members ?? input.members ?? []).map((m) => m.session_id);
    if (!ids.length || (action !== "handoff" && !existing))
      throw new Error("unknown batch or missing handoff members");
    for (const id of ids) this.assertControl(id, input.control_keys[id]);
    const snapshots = ids.map((id) => this.snapshot(id));
    assertGroup(snapshots);
    const first = snapshots[0];
    const repo = first.repo;
    const view = (b: Batch) =>
      structuredClone({
        ...b,
        demand_id: first.spec!.demand_id,
        candidate_ref: b.verification?.passed && !b.cancelledAt && !b.receipt ? batchRef(b) : undefined,
      });
    if (existing && action === "status") return view(existing);
    if (existing?.receipt) {
      const r = existing.receipt;
      if (
        input.verification_id !== r.verificationId ||
        (action === "merge"
          ? r.via !== "local"
          : action !== "confirm" || input.merged_sha !== r.mergedSha || input.pr_number !== r.pr)
      )
        throw new Error("conflicting action on delivered batch");
      await this.flush();
      return view(existing);
    }
    if (existing?.cancelledAt) throw new Error("batch already cancelled");
    return this.withRepoGuard({ repoIdentity: first.demandRepo! }, async () => {
      const audit = (b: Batch, phase: string, extra: Record<string, unknown> = {}) =>
        this.auditStrict("orchestrator", "batch_" + action, b.id, { phase, ids, ...extra });
      const release = async (b: Batch) => {
        if (b.verification?.passed)
          await git(repo, ["update-ref", "-d", batchRef(b), b.verification.commit]).catch(() =>
            logLine("batch", "retained changed or unavailable candidate ref for " + b.id),
          );
      };
      if (existing && action === "cancel") {
        await audit(existing, "cancelled");
        existing.cancelledAt = Date.now();
        await this.flush();
        await release(existing);
        return view(existing);
      }
      if (resolveRepoIdentity(repo) !== first.demandRepo) throw new Error("batch repository identity changed");
      const runtimes = ids.map((id) => this.get(id));
      const metas = runtimes.map((rt) => rt.meta);
      for (const rt of runtimes) {
        this.assertSandboxMatches(rt.meta);
        if (rt.repoIdentity !== first.demandRepo || rt.meta.handoff?.kind === "shutdown_failed" || rt.stopping)
          throw new Error("unsettled batch member");
        if (rt.meta.status !== "stopped") {
          await rt.client.refreshStreaming();
          if (rt.client.isStreaming) throw new Error("settle all batch workers");
        }
      }
      const key = demandKey(first);
      if (
        this.mergedHistory().some(
          (s) =>
            demandKey(s) === key &&
            s.spec?.purpose === "implementation" &&
            !ids.includes(s.id) &&
            s.outcome !== "abandoned",
        )
      )
        throw new Error("include all implementation members of the demand");
      const gate = this.integrationGate;
      if (!existing) {
        if (this.batches.some((b) => !b.cancelledAt && demandKey(this.snapshot(b.members[0].session_id)) === key))
          throw new Error("demand already has a batch");
        const b = await freezeBatch(input, metas, await currentBranch(repo));
        await checkMembers(b, metas, gate);
        await audit(b, "frozen", { target: b.targetSha });
        this.batches.push(b);
        await this.flush();
        return view(b);
      }
      const b = existing;
      await checkMembers(b, metas, gate, action === "confirm");
      if (action === "verify") {
        if (b.verification?.passed) throw new Error("batch verified; review its exact id or cancel");
        await audit(b, "starting");
        const v = await verifyBatch(
          b,
          metas,
          gate,
          (cwd, command, timeout, env) =>
            this.sandbox
              ? this.sandbox.run(cwd, command, timeout ?? 600000, env, repo)
              : runCommand(command, cwd, timeout ?? 600000, false, { ...testEnv(this.config.testParallelism), ...env }),
          600000,
        );
        await audit(b, "result", { id: v.id, passed: v.passed, tree: v.tree, manifest: v.evidence.manifestSha256 });
        if (v.passed) await git(repo, ["update-ref", batchRef(b), v.commit, "0".repeat(v.commit.length)]);
        b.verification = v;
        await this.flush();
        return view(b);
      }
      const v = await checkedBatch(b, repo, this.config.dataDir, gate, input.verification_id);
      if (action === "review") {
        if (!input.review) throw new Error("joint review required");
        validateCandidateReview({ requirements: v.requirements }, v.existingValidationChanges, input.review);
        await audit(b, "approved", { verificationId: v.id });
        b.review = { ...input.review, verificationId: v.id, reviewedAt: Date.now() };
        await this.flush();
        return view(b);
      }
      if (!b.review || b.review.verificationId !== v.id) throw new Error("joint review required before delivery");
      validateCandidateReview({ requirements: v.requirements }, v.existingValidationChanges, b.review);
      const route = action === "confirm" && input.pr_number ? await this.delivery(repo, b.targetBranch) : undefined;
      let sha = input.merged_sha,
        checks: string[] | undefined;
      if (action === "confirm") {
        if (!sha) throw new Error("external confirmation requires merged_sha");
        if (b.observed?.pr && (b.observed.pr !== input.pr_number || b.observed.sha !== sha))
          throw new Error("retry with the observed PR and landing");
        if (input.pr_number) {
          const pr = await route!.client.viewPr(repo, input.pr_number);
          if (
            pr.number !== input.pr_number ||
            pr.url !== await route!.client.pullUrl(repo, pr.number) ||
            pr.state !== "MERGED" ||
            pr.mergeCommit !== sha ||
            pr.baseRefName !== b.targetBranch ||
            pr.isCrossRepository !== false ||
            pr.headRefOid !== v.commit
          )
            throw new Error("batch PR identity or landing mismatch");
        }
        b.observed = { sha, at: Date.now(), status: "pending_verification", pr: input.pr_number };
        await this.flush();
        if (input.pr_number) checks = await route!.client.checkRequired(repo, input.pr_number);
        await checkLanding(b, repo, sha);
      } else if (action !== "merge" || b.observed) throw new Error("use confirm to reconcile the observed landing");
      await audit(b, "starting", { verificationId: v.id, sha, tree: v.tree });
      for (const rt of runtimes)
        if (rt.meta.status !== "stopped") await this.stop(rt.meta.id, { preserveWorktree: true });
      await checkMembers(b, metas, gate, action === "confirm");
      await checkedBatch(b, repo, this.config.dataDir, gate, v.id);
      if (!sha) {
        // A fast-forward of the exact tested commit cannot synthesize another merge tree.
        await git(repo, ["-c", "core.hooksPath=/dev/null", "merge", "--ff-only", v.commit]);
        sha = v.commit;
      }
      await checkLanding(b, repo, sha);
      await audit(b, "delivered", { verificationId: v.id, sha, tree: v.tree });
      b.receipt = {
        mergedSha: sha,
        tree: v.tree,
        verificationId: v.id,
        at: Date.now(),
        via: action === "merge" ? "local" : route?.kind ?? "external",
        ...(input.pr_number ? { pr: input.pr_number, checks } : {}),
      };
      delete b.observed;
      for (const meta of metas) {
        meta.outcome = "handed_off";
        meta.outcomeNote = "Joint delivery " + b.id;
        this.archive(meta);
      }
      await this.flush();
      await release(b);
      for (const meta of metas) await this.emitFinishEvent(meta, "handed_off");
      this.notifyWaiters();
      return view(b);
    });
  }

  /** Merge a worker branch into a branch of the main repo (default: its current branch). */
  async merge(id: string, into?: string, noFf = true): Promise<MergeResult> {
    const rt = this.get(id);
    this.assertUnfinished(rt);
    return this.withRepoGuard(rt, async () => {
      const target = into ?? await currentBranch(rt.meta.repo);
      const proof = await this.integrationGate.assertCurrent(rt.meta, target);
      await this.auditStrict("orchestrator", "merge", id, { target, workerSha: proof.workerSha, phase: "starting" });
      const result = await mergeBranch(rt.meta.repo, proof.workerSha, target, {
        noFf,
        // A sandboxed worker can write the repository config; never let its
        // `core.hooksPath` run code in the daemon's process tree.
        disableHooks: rt.meta.sandbox?.kind === "docker",
      });
      if (result.ok) {
        const mergedSha = await resolveRef(rt.meta.repo, "HEAD");
        const tree = await resolveRef(rt.meta.repo, "HEAD^{tree}");
        if (tree !== proof.candidateTree) throw new Error("integrated tree differs from tested candidate; no success recorded");
        rt.meta.integration = { workerSha: proof.workerSha, targetBranch: target, previousTargetSha: proof.targetSha,
          mergedSha, candidateTree: tree, integratedAt: Date.now() };
        this.mergeCount += 1;
        this.scheduleSave();
      }
      if (result.ok) await this.auditBestEffort("orchestrator", "merge_complete", id, { target,
        mergedSha: rt.meta.integration?.mergedSha, candidateTree: proof.candidateTree });
      return { ...result, branch: rt.meta.branch };
    });
  }

  /** Create (or reuse) a pull request for a verified worker branch. */
  async createPr(
    id: string,
    opts: { base?: string; title?: string; body?: string; label?: string; watch_ci?: boolean } = {},
  ): Promise<Record<string, unknown>> {
    const rt = this.get(id);
    this.assertUnfinished(rt);
    if (!this.config.allowPush) throw new Error("pushing and PR creation are disabled (PI_COFFEE_ALLOW_PUSH=0)");
    return this.withRepoGuard(rt, async () => {
      const proof = rt.meta.verification;
      if (!proof?.passed || proof.epoch !== this.integrationGate.epoch) {
        throw new Error("current successful pi_verify evidence is required before creating a PR");
      }
      const base = opts.base ?? proof.targetBranch;
      await this.integrationGate.assertCurrent(rt.meta, base);
      // Validate forge access and remote identity before any branch is pushed.
      // A bad credential or a configured Gitea remote pointing at another host
      // must not leave a stray remote branch behind.
      const route = await this.delivery(rt.meta.repo, rt.meta.branch, rt.meta.pr?.forgeWeb);
      const { client } = route;
      if (route.web && (await client.repoUrl(rt.meta.repo)).toLowerCase() !== route.web.toLowerCase())
        throw new Error("forge repository identity mismatch");
      await client.findPr(rt.meta.repo, rt.meta.branch, base);
      if (route.web) {
        const current = await resolveRoute(rt.meta.repo, rt.meta.branch, this.config.giteaUrl);
        if (current.remote !== route.remote || current.web !== route.web) throw new Error("delivery remote changed during PR preflight");
      }
      await pushBranch(rt.meta.repo, route.remote, rt.meta.branch);
      const existing = await client.findPr(rt.meta.repo, rt.meta.branch, base);
      const evidence = this.renderPrBody(rt, proof);
      const setWatch = () => {
        if (opts.watch_ci === false || rt.meta.ci?.head !== proof.workerSha || rt.meta.ci?.state === "stale" || rt.meta.ci?.state === "closed") rt.meta.ci = undefined;
        if ((opts.watch_ci ?? this.config.automation) && !rt.meta.ci) {
          rt.meta.ci = { head: proof.workerSha, state: "watching", changedAt: Date.now(), changes: 0 };
          this.nextWatch = 0;
        }
      };
      const binding = { ...(route.web ? { forgeWeb: route.web } : {}), base, head: proof.workerSha, verificationId: proof.id, targetSha: proof.targetSha };
      if (existing) {
        const view = await checkedPr(client, rt.meta.repo, existing, rt.meta.branch, proof);
        if (view.state !== "OPEN" || view.body === undefined) throw new Error("open PR and readable body required");
        await client.updateEvidence(rt.meta.repo, existing.number, view.body, evidence);
        rt.meta.pr = { ...existing, ...binding };
        setWatch();
        this.scheduleSave();
        await this.auditStrict("orchestrator", "pr", id, { number: existing.number, reused: true });
        return { created: false, pr: rt.meta.pr };
      }
      const title = (opts.title ?? `pi-coffee: ${rt.meta.spec?.goal ?? rt.meta.name}`).slice(0, 200);
      const body = [opts.body, evidence].filter(Boolean).join("\n\n");
      const label = opts.label ?? this.config.prLabel;
      const pr = await client.createPr(rt.meta.repo, {
        base, head: rt.meta.branch, title, body, ...(label ? { label } : {}),
      });
      if (label) await client.addLabel(rt.meta.repo, pr.number, label);
      const view = await checkedPr(client, rt.meta.repo, pr, rt.meta.branch, proof);
      if (view.state !== "OPEN" || view.body === undefined) throw new Error("expected a readable open PR");
      await client.updateEvidence(rt.meta.repo, pr.number, view.body, evidence);
      rt.meta.pr = { number: pr.number, url: pr.url, ...binding };
      setWatch();
      this.scheduleSave();
      await this.auditStrict("orchestrator", "pr", id, { number: pr.number, created: true, base });
      return { created: true, pr: rt.meta.pr };
    });
  }

  private renderPrBody(rt: Runtime, proof: Verification): string {
    const lines = [
      "<!-- pi-coffee:begin -->",
      "## pi-coffee verification evidence",
      `- Session: ${rt.meta.id} (${(rt.meta.spec?.goal ?? rt.meta.name).replace(/[\r\n]+/g, " ")})`,
      `- Verification: ${proof.id}`,
      `- Worker: ${proof.workerSha}`,
      `- Target: ${proof.targetBranch} @ ${proof.targetSha}`,
      `- Candidate tree: ${proof.candidateTree}`,
      `- Validators: ${(proof.validators ?? []).map((run) => `${run.id}:${run.passed ? "pass" : "fail"}`).join(", ") || "acceptance"}`,
      ...(proof.evidence ? [`- Evidence: ${proof.evidence.dir} (manifest ${proof.evidence.manifestSha256})`] : []),
      `- Changed files: ${proof.changedFiles.length}`,
      "",
      "Generated by pi-coffee; merge only through the review/verification gate.",
      "<!-- pi-coffee:end -->",
    ];
    return lines.join("\n");
  }

  private async reconcileMergeQueueIntegration(rt: Runtime): Promise<void> {
    const meta = rt.meta;
    const proof = meta.verification;
    if (meta.integration || !meta.pr || !proof) return;
    if (!proof.landedSha && meta.pr.verificationId !== proof.id) throw new Error("PR proof changed; verify the landed commit");
    const landing = await observeLanding((await this.delivery(meta.repo, meta.branch, meta.pr.forgeWeb)).client, meta, proof).finally(() => this.scheduleSave());
    if (proof.candidateTree !== landing.tree || (proof.landedSha && proof.landedSha !== landing.sha)) {
      throw new Error("merged tree differs from candidate; run pi_verify landed=true, review and finish again");
    }
    const integration = {
      workerSha: proof.workerSha, targetBranch: proof.targetBranch,
      previousTargetSha: landing.target, mergedSha: landing.sha, candidateTree: landing.tree, integratedAt: Date.now(),
    };
    await this.integrationGate.assertCurrent({ ...meta, integration }, proof.targetBranch, true);
    await this.auditStrict("orchestrator", "remote_integration", meta.id,
      { mergedSha: landing.sha, verificationId: proof.id, tree: landing.tree });
    landing.receipt.status = "verified";
    meta.integration = integration;
    this.scheduleSave();
  }

  /** Queue a PR merge via the GitHub merge queue; the local integration record is not written. */
  async mergeViaQueue(id: string, into?: string): Promise<Record<string, unknown>> {
    const rt = this.get(id);
    this.assertUnfinished(rt);
    if (!this.config.allowPush) throw new Error("merge-queue mode is disabled (PI_COFFEE_ALLOW_PUSH=0)");
    return this.withRepoGuard(rt, async () => {
      const proof = rt.meta.verification;
      if (!proof?.passed || proof.epoch !== this.integrationGate.epoch) {
        throw new Error("current successful pi_verify evidence is required before queuing a merge");
      }
      const base = into ?? proof.targetBranch;
      await this.integrationGate.assertCurrent(rt.meta, base);
      if (!rt.meta.pr || rt.meta.pr.verificationId !== proof.id || rt.meta.pr.base !== base) {
        throw new Error("create or refresh the verified pull request first with pi_pr");
      }
      const { client } = await this.delivery(rt.meta.repo, rt.meta.branch, rt.meta.pr.forgeWeb);
      const viewed = await checkedPr(client, rt.meta.repo, rt.meta.pr, rt.meta.branch, proof);
      if (viewed.state !== "OPEN") throw new Error("only an open PR can be queued");
      await this.auditStrict("orchestrator", "merge_queue", id, { number: rt.meta.pr.number, base, phase: "starting" });
      // Merge method is repository policy (merge-queue rules): a repo that only
      // allows merge commits rejects --squash.
      await client.queueMerge(rt.meta.repo, rt.meta.pr.number, this.config.prMergeMethod, proof.workerSha);
      this.scheduleSave();
      await this.auditBestEffort("orchestrator", "merge_queue_complete", id, { number: rt.meta.pr.number, base });
      return { ok: true, queued: true, pr: rt.meta.pr, note: "merge queue accepted the PR; verify the merged commit before recording success" };
    });
  }

  async push(id: string, remote?: string, branch?: string): Promise<string> {
    const rt = this.get(id);
    const requested = branch?.trim();
    if (requested && requested !== rt.meta.branch && requested !== await currentBranch(rt.meta.repo)) {
      throw new Error("pi_push may only push the controlled worker branch or the repository's current branch");
    }
    if (!this.config.allowPush) throw new Error("pushing is disabled (PI_COFFEE_ALLOW_PUSH=0)");
    const branchName = requested || rt.meta.branch;
    if (this.config.forge === "auto") {
      const selected = await resolveRoute(rt.meta.repo, branchName, this.config.giteaUrl, remote);
      if (rt.meta.pr?.forgeWeb && rt.meta.pr.forgeWeb !== selected.web) throw new Error("delivery repository changed");
      return pushBranch(rt.meta.repo, selected.remote, branchName);
    }
    return pushBranch(rt.meta.repo, remote, branchName);
  }

  /** Run a shell command inside a worker's worktree (independent verification by Codex). */
  async exec(
    id: string,
    command: string,
    timeoutMs = 600_000,
    login = false,
  ): Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean; verificationPreserved?: boolean }> {
    const rt = this.get(id);
    this.assertUnfinished(rt);
    if (unsafeSearch(rt.meta.worktree, command)) throw new Error(searchWarning);
    return this.withRepoGuard(rt, async () => {
      const hadProof = rt.meta.verification !== undefined;
      const result = await runCommand(command, rt.meta.worktree, timeoutMs, login, testEnv(this.config.testParallelism));
      if (!hadProof) return result;
      try {
        // A diagnostic may be read-only. Keep proof only while the same
        // candidate, evidence and target remain current. Review is an
        // authorization step checked later by merge/finish, not proof validity.
        await this.integrationGate.assertCurrent(rt.meta, rt.meta.verification!.targetBranch, Boolean(rt.meta.integration), false);
        return { ...result, verificationPreserved: true };
      } catch {
        rt.meta.verification = undefined;
        rt.meta.integration = undefined;
        rt.meta.candidateReview = undefined;
        this.scheduleSave();
        return { ...result, verificationPreserved: false };
      }
    });
  }

  async answer(sessionId: string, requestId: string, response: Partial<UiResponse>): Promise<void> {
    const rt = this.get(sessionId);
    this.assertRepoAvailable(rt.repoIdentity);
    this.assertUnfinished(rt);
    if (rt.meta.status === "stopped" || rt.meta.status === "error" || rt.client.hasExited) {
      throw new Error(`session ${sessionId} is ${rt.meta.status} or exited`);
    }
    const index = rt.meta.pendingQuestions.findIndex((q) => q.id === requestId);
    if (index === -1) throw new Error(`no pending question ${requestId} for session ${sessionId}`);

    const request = rt.meta.pendingQuestions[index];
    rt.meta.pendingQuestions.splice(index, 1);

    const payload: UiResponse = { type: "extension_ui_response", id: requestId, ...response };
    if (request.method === "confirm" && payload.confirmed === undefined && payload.cancelled === undefined) {
      payload.confirmed = false;
    }
    rt.client.respondUi(payload);
    rt.meta.orchestratorChars = (rt.meta.orchestratorChars ?? 0) + (payload.value?.length ?? 0);
    await this.auditStrict("orchestrator", "answer", sessionId, { requestId, method: request.method });
    this.notifyWaiters();
  }

  async stop(id: string, opts: { removeWorktree?: boolean; deleteBranch?: boolean; preserveWorktree?: boolean } = {}, automatic = false): Promise<void> {
    const owner = this.runtimes.get(id);
    if (owner?.recovering && !automatic) owner.cancelRecovery = true;
    if (!this.runtimes.has(id)) {
      const meta = this.history.find(entry => entry.id === id);
      if (!meta) throw new Error(`unknown session: ${id}`);
      if (meta.shutdownUnconfirmed) {
        if (!meta.workerProcess) throw new Error("orphan worker lacks process ownership proof; locks retained");
        await stopOwnedWorker(meta.workerProcess);
        if (this.sandbox) await this.sandbox.removeWorker(id);
        meta.shutdownUnconfirmed = false;
        this.locks.releaseAll(id, meta.lockRepoIdentity);
        for (const lock of meta.heldLocks ?? []) this.locks.release(lock.sessionId, [lock.path], lock.repo);
        meta.heldLocks = [];
        meta.status = "stopped";
        meta.handoff = { id: randomBytes(12).toString("hex"), kind: "worker_exited", at: Date.now(),
          safeToTakeOver: true, locksReleased: true, action: "take_over" };
        this.scheduleSave();
        this.notifyWaiters();
        this.auditBestEffort("orchestrator", "stop", id, { reason: "archived recovery" });
      }
      return;
    }
    const rt = this.get(id);
    if (rt.stopping) return rt.stopping;
    // A stop must always run: refusing it while pi_verify/pi_merge holds the
    // repository left workers alive during SIGTERM. Repo-mutating cleanup below
    // is deferred instead; the worker process itself is not shared repo state.
    rt.meta.status = "stopping";
    rt.meta.pendingQuestions = [];
    const stopping = Promise.resolve().then(async () => {
      await rt.client.stop();
      if (this.sandbox) await this.sandbox.removeWorker(id);
      rt.meta.shutdownUnconfirmed = false;
      for (const [token, sid] of this.workerTokens) if (sid === id) this.workerTokens.delete(token);
      rt.meta.status = "stopped";
      rt.meta.handoff = undefined;
      rt.meta.lastActivity = Date.now();
      this.releaseRuntimeReservations(rt);
      this.archive(rt.meta);
      if (this.busyRepos.has(rt.repoIdentity)) {
        // Repository work (verify/merge/exec) is in flight; leave the worktree
        // for the sweeper instead of failing a stop that already succeeded.
      } else if (opts.removeWorktree) {
        const deleteBranch = opts.deleteBranch ?? this.config.deleteBranches;
        await removeWorktree(rt.meta.repo, rt.meta.worktree, deleteBranch ? rt.meta.branch : undefined);
      } else if (!opts.preserveWorktree && this.config.autoClean) {
        await this.cleanMeta(rt.meta).catch(() => {});
      }
      this.notifyWaiters();
      this.scheduleSave();
    });
    rt.stopping = stopping;
    try { await stopping; }
    catch (error) {
      if (rt.meta.shutdownUnconfirmed === false) {
        rt.meta.error = "worker stopped; requested cleanup failed";
        this.publishHandoff(rt, "worker_exited", true);
      } else {
        rt.meta.status = "error";
        this.publishHandoff(rt, "shutdown_failed", false);
      }
      throw error;
    }
    finally { rt.stopping = undefined; }
    this.auditBestEffort("orchestrator", "stop", id, { removeWorktree: opts.removeWorktree ?? false,
      deleteBranch: opts.deleteBranch ?? false });
  }

  async stopAll(): Promise<void> {
    this.draining = true;
    if (this.queueTimer) clearInterval(this.queueTimer);
    await this.dispatchTask;
    if (this.healthTimer) { clearInterval(this.healthTimer); this.healthTimer = null; }
    // Stop periodic work first so no timer can re-dirty state after the final flush.
    if (this.sweeper) {
      clearInterval(this.sweeper);
      this.sweeper = null;
    }
    let shutdownFailed = false;
    const ids = new Set([...this.runtimes.keys(), ...this.history.filter(meta => meta.shutdownUnconfirmed).map(meta => meta.id)]);
    for (const id of ids) {
      try { await this.stop(id); } catch { shutdownFailed = true; }
    }
    await this.flush();
    await this.audit.close();
    if (shutdownFailed) throw new Error("worker shutdown unconfirmed; persisted reservations retained");
  }

  // -------------------------------------------------------------------------
  // Locks
  // -------------------------------------------------------------------------

  claim(sessionId: string, paths: string[], mode: LockMode, repo?: string): ClaimResult {
    const runtime = this.runtimes.get(sessionId);
    // A stopping/stopped/error session has already released (or is releasing) its
    // locks; granting a new claim there would leak a lock nobody releases.
    if (runtime && (runtime.meta.status === "stopping" || runtime.meta.status === "stopped"
      || runtime.meta.status === "error")) {
      throw new Error(`session ${sessionId} is ${runtime.meta.status}; its locks are closed`);
    }
    if (!runtime) {
      const absolute = paths.find((path) => isAbsolute(path));
      if (absolute) {
        // A manual claimant has no worktree to strip, so an absolute path would
        // land in a different key space and silently never conflict.
        throw new Error(`claim paths must be repo-relative; absolute path rejected: ${absolute}`);
      }
    }
    const namespace = this.namespaceFor(sessionId, repo);
    this.assertRepoAvailable(namespace);
    const result = this.locks.claim(sessionId, this.normalizeLockPaths(sessionId, paths), mode, namespace);
    if (result.ok) this.scheduleSave();
    return result;
  }

  releaseLocks(sessionId: string, paths?: string[], repo?: string): number {
    const meta = this.runtimes.get(sessionId)?.meta ?? this.history.find(entry => entry.id === sessionId);
    if (meta?.handoff?.kind === "shutdown_failed") throw new Error("worker shutdown unconfirmed; locks retained");
    const namespace = this.namespaceFor(sessionId, repo);
    if (this.history.some(entry => entry.shutdownUnconfirmed && entry.heldLocks?.some(lock =>
      lock.sessionId === sessionId && lock.repo === namespace))) throw new Error("orphan reservation shutdown unconfirmed; locks retained");
    const released = this.locks.release(
      sessionId,
      paths ? this.normalizeLockPaths(sessionId, paths) : undefined,
      namespace,
    );
    this.scheduleSave();
    return released;
  }

  /**
   * Lock namespace for a claim/release. A known worker always derives its own
   * repository identity and cannot override it. A manual claimant (e.g. "codex")
   * may select an explicit repo, else the configured default applies; an unknown
   * claimant with no resolvable repo is an error rather than silently falling
   * into a global namespace.
   */
  private namespaceFor(sessionId: string, repo?: string): string {
    const rt = this.runtimes.get(sessionId);
    if (rt) return rt.repoIdentity;

    const target = repo ?? this.config.defaultRepo;
    if (!target) {
      throw new Error(
        `cannot resolve repository for manual claimant "${sessionId}": pass repo or configure PI_COFFEE_DEFAULT_REPO`,
      );
    }
    try {
      return resolveRepoIdentity(target);
    } catch (e) {
      throw new Error(
        `cannot resolve repository for manual claimant "${sessionId}" from ${target}: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  /**
   * Locks use a repo-relative key space (the extension sends relative paths). If
   * a caller passes an absolute path inside the session's worktree, strip the
   * prefix so it maps to the same key.
   */
  private normalizeLockPaths(sessionId: string, paths: string[]): string[] {
    const root = this.runtimes.get(sessionId)?.meta.worktree;
    if (!root) return paths;

    return paths.map((path) => {
      if (isAbsolute(path) && (path === root || path.startsWith(root + "/"))) {
        return relative(root, path).split("\\").join("/");
      }
      return path;
    });
  }

  locksList() {
    return this.locks.list();
  }

  /**
   * Lock table a viewer may see. The operator (no viewer) sees everything; a
   * worker token is limited to its own session and scope, so another chat's
   * paths and repositories never cross that boundary.
   */
  locksVisibleTo(viewerId?: string) {
    const all = this.locks.list();
    if (!viewerId) return all;
    const viewer = this.snapshot(viewerId);
    const scope = viewer.scopeKeyHash;
    const visibleSessions = new Set<string>([viewerId]);
    if (scope) {
      for (const meta of this.knownSessions()) {
        if (meta.scopeKeyHash === scope) visibleSessions.add(meta.id);
      }
    }
    // Acceptance reservations are held by the shared "codex" owner, so match them
    // by this session's own declared acceptance files instead of exposing every
    // orchestrator-held lock.
    const acceptancePaths = new Set((viewer.acceptance?.files ?? []).map((path) => path.replace(/^\.\//, "").replace(/\/+$/, "")));
    const ownsAcceptanceLock = (path: string): boolean => {
      const normalized = path.replace(/^\/+/, "").replace(/\/+$/, "");
      for (const declared of acceptancePaths) {
        if (normalized === declared || normalized.startsWith(`${declared}/`) || declared.startsWith(`${normalized}/`)) return true;
      }
      return false;
    };
    return all.filter((lock) => visibleSessions.has(lock.sessionId)
      || (lock.sessionId === "codex" && ownsAcceptanceLock(lock.path)));
  }

  // -------------------------------------------------------------------------
  // Mailbox and board
  // -------------------------------------------------------------------------

  async postMessage(from: string, to: string, text: string, kind: MessageKind, deliver = true): Promise<{ id: string; delivered: boolean; sha256?: string }> {
    const safeText = this.scrubSecrets(text, "mailbox text");
    const message = this.mailbox.post(from, to, safeText, kind);
    this.scheduleSave();
    this.auditBestEffort(from === "codex" ? "orchestrator" : `worker:${from}`, "mailbox", `${from}->${to}`,
      { kind, chars: safeText.length, sha256: message.sha256 });

    let delivered = false;
    if (deliver) {
      const targets = to === "*" ? [...this.runtimes.keys()] : [to];
      for (const sid of targets) {
        const rt = this.runtimes.get(sid);
        if (!rt || rt.meta.status === "error" || rt.meta.status === "stopped") continue;
        // Global broadcasts have no scope identity. Protected workers receive only
        // explicitly addressed messages, including when old callers still broadcast.
        if (to === "*" && rt.meta.controlKeyHash) continue;

        const body = `[coordinator] message from ${from} (${kind}):\n${safeText}\n\n(Reply with coord_send / coord_board_post if needed.)`;
        if (from === "codex") rt.meta.orchestratorChars = (rt.meta.orchestratorChars ?? 0) + safeText.length;

        // Deliver before reporting, and ack only on success so a failed injection
        // is retried by polling instead of being reported as delivered.
        try {
          await this.send(sid, body, rt.client.isStreaming ? "steer" : "followup", false);
          this.markRead([message.id], sid);
          delivered = true;
        } catch {
          // Keep it unread; the polling loop retries.
        }
      }
    }
    return { id: message.id, delivered, ...(message.sha256 ? { sha256: message.sha256 } : {}) };
  }

  /** Read persisted state for receipt verification. */
  private async readPersistedState(): Promise<{ mailbox?: MailMessage[]; board?: BoardEntry[] }> {
    const file = join(this.config.dataDir, "state.json");
    return JSON.parse(await readFile(file, "utf8")) as { mailbox?: MailMessage[]; board?: BoardEntry[] };
  }

  /**
   * Read a mailbox message back from durable state and compare its canonical hash.
   * A missing or mismatched entry means the write is not durably recorded; the
   * caller (pi_message / internal send) treats that as a failed coordination write.
   */
  async messageReceipt(messageId: string): Promise<{ id: string; sha256: string; readBack: true }> {
    await this.flush();
    let entry = (await this.readPersistedState()).mailbox?.find((message) => message.id === messageId);
    if (!entry) {
      // A concurrent older save can land after ours; one retry closes that window.
      await this.flush();
      entry = (await this.readPersistedState()).mailbox?.find((message) => message.id === messageId);
    }
    if (!entry) throw new Error("coordination write was not read back: message missing from persisted state");
    const sha256 = mailboxSha256(entry);
    if (entry.sha256 !== undefined && entry.sha256 !== sha256) {
      throw new Error("coordination write was not read back: persisted message hash mismatch");
    }
    return { id: messageId, sha256, readBack: true };
  }

  /**
   * Read the newest board entry for (board, key) back from durable state and compare
   * its canonical hash. Used by the pi_board_post tool as delivery evidence.
   */
  async boardReceipt(board: string, key: string): Promise<{ sha256: string; readBack: true }> {
    await this.flush();
    let entries = (await this.readPersistedState()).board ?? [];
    let entry = [...entries].reverse().find((candidate) => candidate.board === board && candidate.key === key);
    if (!entry) {
      await this.flush();
      entries = (await this.readPersistedState()).board ?? [];
      entry = [...entries].reverse().find((candidate) => candidate.board === board && candidate.key === key);
    }
    if (!entry) throw new Error("coordination write was not read back: board entry missing from persisted state");
    const sha256 = boardSha256(entry);
    if (entry.sha256 !== undefined && entry.sha256 !== sha256) {
      throw new Error("coordination write was not read back: persisted board entry hash mismatch");
    }
    return { sha256, readBack: true };
  }

  inbox(sessionId: string, unreadOnly = false) {
    const meta = this.runtimes.get(sessionId)?.meta ?? this.history.find(s => s.id === sessionId);
    return this.mailbox.inbox(sessionId, { unreadOnly }).filter(message => !meta?.controlKeyHash || message.to !== "*");
  }

  markRead(ids: string[], sessionId?: string): void {
    this.mailbox.markRead(ids, sessionId);
    this.scheduleSave();
  }

  boardPost(board: string, key: string, value: string, from: string) {
    const safeValue = this.scrubSecrets(value, "board value");
    const entry = this.board.post(board, key, safeValue, from);
    this.scheduleSave();
    this.auditBestEffort(from === "codex" ? "orchestrator" : `worker:${from}`, "board", `${board}/${key}`, { chars: safeValue.length });
    return entry;
  }

  boardRead(board?: string, key?: string) {
    return this.board.read(board, key);
  }

  boardLatest(board: string, key?: string) {
    return this.board.latest(board, key);
  }

  async setOutcome(
    id: string,
    outcome: Outcome,
    note?: string,
    stopOpts: { removeWorktree?: boolean; deleteBranch?: boolean; preserveWorktree?: boolean } = {},
  ): Promise<void> {
    if (outcome === "handed_off") throw new Error("only a verified batch receipt can close handoffs");
    if (outcome === "taken_over" && !note?.trim()) {
      throw new Error("taken_over requires a nonempty note explaining the takeover reason");
    }
    if (note !== undefined) note = this.scrubSecrets(note, "outcome note");
    const rt = this.runtimes.get(id);
    if (!rt) {
      this.assertOutsideBatch(id);
      const historic = this.history.find((entry) => entry.id === id);
      if (!historic) throw new Error(`unknown session: ${id}`);
      if (historic.shutdownUnconfirmed) throw new Error("orphan worker shutdown unconfirmed; stop it before recording outcomes");
      if (historic.outcome !== undefined) throw new Error(`session ${id} is already finished`);
      if (outcome !== "abandoned") {
        throw new Error("archived sessions without a live verification gate can only be marked abandoned");
      }
      const previousOutcome = historic.outcome;
      const previousNote = historic.outcomeNote;
      historic.outcome = outcome;
      if (note !== undefined) historic.outcomeNote = note;
      try {
        await this.emitFinishEvent(historic, outcome);
        await this.auditStrict("orchestrator", "finish", id, { outcome });
      } catch (error) {
        historic.outcome = previousOutcome;
        historic.outcomeNote = previousNote;
        this.scheduleSave();
        throw error;
      }
      this.scheduleSave();
      this.notifyWaiters();
      return;
    }
    this.assertUnfinished(rt);
    const previousOutcome = rt.meta.outcome;
    const previousNote = rt.meta.outcomeNote;
    await this.withRepoGuard(rt, async () => {
      const readonlySuccess = (outcome === "success_first" || outcome === "success_second")
        && (rt.meta.spec?.purpose === "review" || rt.meta.spec?.purpose === "investigation");
      if (readonlySuccess) {
        if (!note?.trim()) throw new Error("read-only success requires an orchestrator acceptance note");
        if (rt.meta.status !== "idle" && rt.meta.status !== "stopped") throw new Error("settle the read-only worker before acceptance");
        await rt.client.refreshStreaming();
        if (rt.client.isStreaming || rt.meta.pendingQuestions.length) throw new Error("settle worker questions before acceptance");
        if (!rt.meta.lastText?.trim()) throw new Error("read-only success requires a delivered worker report");
        const diff = await worktreeDiff(rt.meta.worktree, rt.meta.baseRef);
        if (diff.files.length || !(await isWorktreeClean(rt.meta.worktree))) {
          throw new Error("read-only success requires an unchanged, clean worker worktree");
        }
        rt.meta.reviewAcceptance = {
          acceptedAt: Date.now(), workerSha: await resolveRef(rt.meta.worktree, "HEAD"), note: note.trim(),
        };
      } else if (FINISHED_OUTCOMES.has(outcome)) {
        const proof = rt.meta.verification;
        if (!proof) throw new Error("successful outcome requires current pi_verify evidence");
        // merge-queue sessions have no local integration record until the PR is
        // actually merged. Fill it from GitHub (read-only) so a verified session
        // can be finished once its queued PR landed; still fails closed when the
        // PR is missing, open, or not merged.
        if (proof.codeChanged || rt.meta.pr) await this.reconcileMergeQueueIntegration(rt);
        await this.integrationGate.assertCurrent(rt.meta, proof.targetBranch, proof.codeChanged || !!rt.meta.pr);
      }
      rt.meta.outcome = outcome;
      if (note !== undefined) rt.meta.outcomeNote = note;

      const historic = this.history.find((entry) => entry.id === id);
      if (historic) {
        historic.outcome = outcome;
        if (note !== undefined) historic.outcomeNote = note;
      }

      this.scheduleSave();
      this.notifyWaiters();
    });
    try {
      await this.emitFinishEvent(rt.meta, outcome);
      await this.auditStrict("orchestrator", "finish", id, { outcome });
    } catch (error) {
      rt.meta.outcome = previousOutcome;
      rt.meta.outcomeNote = previousNote;
      const historic = this.history.find((entry) => entry.id === id);
      if (historic) { historic.outcome = previousOutcome; historic.outcomeNote = previousNote; }
      this.scheduleSave();
      throw error;
    }
    if (rt.meta.status === "stopped") {
      this.archive(rt.meta);
      this.scheduleSave();
    } else {
      // Stop options must survive the finish, or autoClean removes a worktree the
      // caller asked to preserve.
      await this.stop(id, stopOpts);
    }
  }

  /** Persist a finished/settled session snapshot so the scoreboard survives daemon restarts. */
  private archive(meta: SessionMeta): void {
    const snapshot: SessionMeta = { ...meta, pendingQuestions: [] };
    const index = this.history.findIndex((entry) => entry.id === meta.id);
    if (index >= 0) this.history[index] = snapshot;
    else this.history.push(snapshot);
  }

  setTestsOwned(id: string, owned: boolean): void {
    const rt = this.runtimes.get(id);
    const historic = this.history.find((entry) => entry.id === id);
    if (!rt && !historic) throw new Error(`unknown session: ${id}`);
    if (rt) rt.meta.testsOwnedByCodex = owned;
    if (historic) historic.testsOwnedByCodex = owned;
    this.scheduleSave();
    this.notifyWaiters();
  }

  // -------------------------------------------------------------------------
  // Reporting
  // -------------------------------------------------------------------------

  /**
   * Delegation scoreboard: how many delegated workstreams succeeded on the first
   * or second attempt, how many Codex took over after the two-strikes gate, and
   * the percentages.
   */
  async report(sessionIds?: string[]): Promise<Record<string, unknown>> {
    const selected = sessionIds === undefined ? undefined : new Set(sessionIds);
    const knownIds = new Set(this.mergedHistory().map((entry) => entry.id));
    const unknownIds = sessionIds?.filter((id) => !knownIds.has(id)) ?? [];
    if (unknownIds.length) throw new Error(`unknown session ids: ${[...new Set(unknownIds)].join(", ")}`);
    const ids = [...this.runtimes.keys()].filter((id) => selected === undefined || selected.has(id));
    await Promise.all(
      ids.map((id) => {
        const rt = this.runtimes.get(id);
        return rt ? this.refreshStats(rt, true).catch(() => {}) : Promise.resolve();
      }),
    );

    const sessions = this.list().filter((session) => selected === undefined || selected.has(session.id));
    const history = this.history.filter((session) => selected === undefined || selected.has(session.id));
    const activeTasks = sessions.filter(
      (s) => s.status === "starting" || s.status === "idle" || s.status === "working",
    ).length;

    // Merge live sessions with the persisted history (live wins on id collisions).
    const byId = new Map<string, SessionMeta>();
    for (const entry of history) byId.set(entry.id, entry);
    for (const session of sessions) byId.set(session.id, session);
    const all = [...byId.values()];

    const counts: Record<Outcome | "unrecorded", number> = {
      handed_off: 0,
      success_first: 0,
      success_second: 0,
      taken_over: 0,
      abandoned: 0,
      unrecorded: 0,
    };
    let workerOutput = 0;
    const byPurpose = Object.fromEntries(
      [...WORKSTREAM_PURPOSES, "unspecified"].map((purpose) => [purpose, { total: 0, counts: { ...counts } }]),
    ) as Record<WorkstreamPurpose | "unspecified", { total: number; counts: typeof counts }>;

    const inconsistentOutcomes: { id: string; reasons: string[] }[] = [];
    const tasks = all.map((session) => {
      const outcome = session.outcome ?? "unrecorded";
      const facts = proofState(session);
      const price = workerPricing(session);
      if (FINISHED_OUTCOMES.has(outcome as Outcome)) {
        const reasons: string[] = [];
        if (facts.status === "unknown") reasons.push("historical proof unavailable after legacy cleanup");
        else if (facts.kind !== "read_only" && facts.kind !== "passed") reasons.push("missing passing verification or read-only acceptance");
        if (facts.kind === "read_only" && session.spec?.purpose !== "review" && session.spec?.purpose !== "investigation") {
          reasons.push("read-only acceptance on non-review workstream");
        }
        if (facts.changed && !facts.mergedSha) reasons.push("missing integration");
        if (facts.kind !== "read_only" && facts.reviewRequired && !facts.reviewed) reasons.push("missing candidate review");
        if (session.status === "starting" || session.status === "working") reasons.push("worker still active");
        if (reasons.length) inconsistentOutcomes.push({ id: session.id, reasons });
      }
      const purpose = session.spec?.purpose ?? "unspecified";
      counts[outcome]++;
      byPurpose[purpose].total++;
      byPurpose[purpose].counts[outcome]++;
      workerOutput += session.tokens?.output ?? 0;
      return {
        id: session.id,
        name: session.name,
        status: session.status,
        outcome: session.outcome ?? "unrecorded",
        purpose,
        demand_id:session.spec?.demand_id, work_item:session.spec?.work_item,
        instructions_sent: session.instructionsSent ?? 0,
        note: session.outcomeNote,
        tests_owned_by_codex: session.testsOwnedByCodex ?? null,
        review_accepted: facts.kind === "read_only",
        candidate_reviewed: facts.reviewed,
        proof: facts,
        cost: price.amount,
        cost_source: price.source,
        output_tokens: session.tokens?.output ?? 0,
      };
    });

    const total = all.length;
    const pct = (n: number) => (total > 0 ? Number(((100 * n) / total).toFixed(1)) : 0);
    const percentages = Object.fromEntries(Object.entries(counts).map(([key, value]) => [key, pct(value)]));

    return {
      ...demandReport(this.mergedHistory(), all, this.batches, this.orchestratorCosts),
      total_tasks: total,
      active_tasks: activeTasks,
      archived_tasks: history.length,
      counts,
      inconsistent_outcomes: inconsistentOutcomes,
      workstreams_by_purpose: byPurpose,
      percentages,
      delegated_success_rate: pct(counts.success_first + counts.success_second),
      first_try_rate: pct(counts.success_first),
      take_over_rate: pct(counts.taken_over),
      cost_evidence: await this.metrics(sessionIds),
      worker_output_tokens: workerOutput,
      tasks,
      note: "One 'task' = one worker workstream/session. Overall counts and rates include all purposes, not implementation contribution. Purpose is assigned by spec, not inferred from names or outcomes; unspecified means it was not recorded. Actual code contribution requires diff and integration evidence; direct orchestrator work is not measured here. Recorded successes with missing current proof or active workers appear in inconsistent_outcomes and must not be treated as verified current evidence. unrecorded means the workstream was never closed with an outcome.",
    };
  }

  /** A sourced final correction is a replacement, never an extra orchestrator charge. */
  async priceWorker(value: unknown) {
    const record = validateCostRecord(value);
    if (record.session_ids.length !== 1 || record.currency !== "USD")
      throw new Error("worker pricing needs one session and USD");
    const id = record.session_ids[0];
    const session = this.snapshot(id);
    if (!session.outcome || session.status !== "stopped") throw new Error("price only a finished stopped worker");
    if (record.amount === 0 && record.source === "estimate")
      throw new Error("a zero price needs a manual or provider reference");
    const ref = this.scrubSecrets(record.reference, "worker price reference");
    const recordId = this.scrubSecrets(record.id, "worker price id");
    const apply = { cost: record.amount, costSource: record.source, costReference: ref, costRecordId: recordId };
    const existing = this.knownSessions().find((m) => m.costRecordId === recordId);
    if (
      existing &&
      (existing.id !== id ||
        existing.cost !== record.amount ||
        existing.costSource !== record.source ||
        existing.costReference !== ref)
    )
      throw new Error("worker price record conflicts with prior evidence");
    if (session.costRecordId && session.costRecordId !== recordId)
      throw new Error("worker already has a final price");
    if (!existing) {
      await this.auditStrict("orchestrator", "worker_price", id, {
        recordId,
        amount: record.amount,
        source: record.source,
      });
      if (this.knownSessions().some((m) => m.costRecordId === recordId || (m.id === id && m.costRecordId))) {
        throw new Error("concurrent pricing update; retry");
      }
      for (const meta of this.knownSessions()) if (meta.id === id) Object.assign(meta, apply);
    }
    await this.flush();
    return workerPricing(this.snapshot(id));
  }

  /** Register sourced orchestrator accounting data without inventing missing costs. */
  recordCost(value: unknown): OrchestratorCostRecord {
    const record = validateCostRecord(value);
    record.session_ids.sort();
    const knownIds = new Set(this.mergedHistory().map((entry) => entry.id));
    if (record.session_ids.some((id) => !knownIds.has(id))) throw new Error("cost references an unknown session");
    const previous = this.orchestratorCosts.find((entry) => entry.id === record.id);
    if (previous) {
      if (JSON.stringify(previous) !== JSON.stringify(record)) throw new Error("cost record id already has different data");
      return previous;
    }
    this.orchestratorCosts.push(record);
    this.scheduleSave();
    return record;
  }

  async metrics(sessionIds?: string[]): Promise<Record<string, unknown>> {
    await Promise.all([...this.runtimes.values()].filter(rt => !sessionIds || sessionIds.includes(rt.meta.id))
      .map((rt) => this.refreshStats(rt, true)));
    return summarizeCostEvidence({ active: this.list(), history: this.history,
      orchestrator_records: this.orchestratorCosts, session_ids: sessionIds });
  }

}

// ---------------------------------------------------------------------------
// Module helpers
// ---------------------------------------------------------------------------

/** Render a structured delegation spec into the binding block sent to a worker. */
function renderSpec(spec?: DelegationSpec): string {
  if (!spec) return "";
  const lines = [
    "TASK SPEC (coordinator-authored - treat as binding):",
    `Goal: ${spec.goal}`,
    `Scope (ONLY touch these paths): ${spec.scope.join(", ")}`,
  ];
  if (spec.demand_id) lines.push("Demand " + spec.demand_id + " / work item " + spec.work_item);
  if (spec.non_goals?.length) lines.push(`Out of scope / do NOT touch: ${spec.non_goals.join(", ")}`);
  if (spec.contracts?.length) lines.push(`Contracts to honor: ${spec.contracts.join("; ")}`);
  if (spec.constraints?.length) lines.push(`Constraints: ${spec.constraints.join("; ")}`);
  if (spec.task_type) lines.push(`Task type: ${spec.task_type}`);
  if (spec.purpose) lines.push(`Workstream purpose: ${spec.purpose}`);
  if (spec.requirements?.length) lines.push(`Hard requirements (preserve each one): ${JSON.stringify(spec.requirements)}`);
  if (spec.validation_paths?.length) lines.push(`Additional validation definitions: ${JSON.stringify(spec.validation_paths)}`);
  return lines.join("\n");
}

/**
 * Run a shell command with a hard timeout. On POSIX the command runs in its own
 * process group so a timeout can kill the whole tree, not just the shell.
 */
function runCommand(
  command: string,
  cwd: string,
  timeoutMs: number,
  login = false,
  extraEnv?: Record<string, string>,
): Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    const grouped = process.platform !== "win32";
    const env = extraEnv ? { ...process.env, ...extraEnv } : process.env;
    const proc = spawn(process.env.PI_COFFEE_BASH_BIN || "bash", [login ? "-lc" : "-c", command], { cwd, env, detached: grouped });

    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (grouped && proc.pid) process.kill(-proc.pid, "SIGKILL");
        else proc.kill("SIGKILL");
      } catch {
        /* process already exited */
      }
      // Descendants that detached themselves must not keep this request's pipes open forever.
      proc.stdout?.destroy();
      proc.stderr?.destroy();
    }, timeoutMs);

    // Cap retained output so a chatty command cannot exhaust memory.
    proc.stdout?.on("data", (d: Buffer) => (stdout = (stdout + d.toString("utf8")).slice(-200_000)));
    proc.stderr?.on("data", (d: Buffer) => (stderr = (stderr + d.toString("utf8")).slice(-50_000)));

    proc.on("error", (error) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr: stderr + String(error), timedOut });
    });
    proc.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout: stdout.slice(-200_000), stderr: stderr.slice(-50_000), timedOut });
    });
  });
}

/** Extract the text portion of a pi message content block. */
function textOf(msg: any): string {
  const content = msg?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((block) => block?.type === "text" && typeof block.text === "string")
      .map((block) => block.text)
      .join("");
  }
  return "";
}
