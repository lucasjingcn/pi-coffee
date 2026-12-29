import { scheduleSchema } from "./scheduler.js";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import type { BoardEntry, MailMessage, MessageKind } from "./mailbox.js";
import { HANDOFF_KINDS, type Outcome, type SessionMeta, type SessionStatus } from "./manager.js";
import { validateCostRecord, type OrchestratorCostRecord } from "./cost-evidence.js";
import { WORKSTREAM_PURPOSES, type DelegationSpec } from "./types.js";
import { validateReviewSpec, validateCandidateReview, type CandidateReviewInput } from "./candidate-review.js";
import { validateHistoryProof, type HistoryProof } from "./history-proof.js";
import { restoreBatches, type Batch } from "./batch.js";
import { logLine } from "./log.js";

/** Validated, in-memory view of the persisted coordinator state. */
interface StateSnapshot {
  /** 1 = pre-0.3 state without a version field; 2 = 0.3+ (validated, forward-only). */
  schemaVersion: number;
  counter: number;
  mailbox: MailMessage[];
  board: BoardEntry[];
  history: SessionMeta[];
  orchestratorCosts: OrchestratorCostRecord[];
  batches: Batch[];
}

interface LoadResult {
  state: StateSnapshot;
  /** True when the primary was missing/corrupt and the state came from the backup. */
  recoveredFromBackup: boolean;
}

const MESSAGE_KINDS = new Set<MessageKind>(["note", "question", "answer", "broadcast"]);
const STATUSES = new Set<SessionStatus>(["starting", "idle", "working", "error", "stopping", "stopped"]);
const OUTCOMES = new Set<Outcome>(["success_first", "success_second", "taken_over", "abandoned", "handed_off"]);

type ReadResult = { kind: "ok"; raw: string } | { kind: "missing" } | { kind: "error"; error: unknown };
type ValidateResult = { ok: true; state: StateSnapshot } | { ok: false; reason: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Throw a path-scoped validation error. Callers prefix the file, so messages stay contextual. */
function fail(file: string, detail: string): never {
  throw new Error(`invalid state in ${file}: ${detail}`);
}

function safeReason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function emptyState(): StateSnapshot {
  return { schemaVersion: 2, counter: 0, mailbox: [], board: [], history: [], orchestratorCosts: [], batches: [] };
}

/**
 * Validate a whole persisted snapshot before any of it is applied to live
 * coordinator objects. Missing optional collections default to empty. Locks are
 * intentionally not validated: session locks never survive a restart, so the
 * loader drops them unconditionally.
 */
export function validateSnapshot(raw: unknown, file: string): StateSnapshot {
  if (!isRecord(raw)) fail(file, "expected a JSON object");

  let schemaVersion = 1;
  if (raw.schemaVersion !== undefined) {
    if (typeof raw.schemaVersion !== "number" || !Number.isSafeInteger(raw.schemaVersion) || raw.schemaVersion < 1) {
      fail(file, '"schemaVersion" must be a positive integer');
    }
    if (raw.schemaVersion > 2) fail(file, `state schema ${raw.schemaVersion} is newer than this daemon supports (2); upgrade the daemon`);
    schemaVersion = raw.schemaVersion;
  }

  let counter = 0;
  if (raw.counter !== undefined) {
    if (typeof raw.counter !== "number" || !Number.isSafeInteger(raw.counter) || raw.counter < 0) {
      fail(file, '"counter" must be a nonnegative safe integer');
    }
    counter = raw.counter;
  }

  const mailbox = optionalArray(raw.mailbox, file, "mailbox", validateMailboxEntry);
  const board = optionalArray(raw.board, file, "board", validateBoardEntry);
  const history = optionalArray(raw.history, file, "history", validateHistoryEntry);
  const orchestratorCosts = optionalArray(raw.orchestratorCosts, file, "orchestratorCosts", (entry, index) => {
    try { return validateCostRecord(entry); } catch { fail(file, `orchestratorCosts[${index}] is invalid`); }
  });
  const workerRecords = new Set<string>();
  const sessionIds = new Set<string>();
  for (const entry of history) {
    if (sessionIds.has(entry.id)) fail(file, "duplicate history session");
    sessionIds.add(entry.id);
    if (entry.costRecordId) {
      if (workerRecords.has(entry.costRecordId)) fail(file, "duplicate worker price record");
      workerRecords.add(entry.costRecordId);
    }
  }
  const costIds = new Set<string>();
  for (const record of orchestratorCosts) {
    if (costIds.has(record.id)) fail(file, "duplicate orchestrator cost id");
    costIds.add(record.id);
    if (record.session_ids.some((id) => !history.some((entry) => entry.id === id))) fail(file, "cost references unknown history session");
  }

  // Session ids are allocated as s<N>. Bumping the counter to at least the
  // highest id seen in history prevents a restart from reusing an id that
  // history already records. An out-of-range numeric suffix is a shape error, so
  // a hostile/broken snapshot cannot derail future allocations.
  history.forEach((entry, index) => {
    const match = /^s(\d+)$/.exec(entry.id);
    if (!match) return;
    const n = Number(match[1]);
    if (!Number.isSafeInteger(n)) {
      fail(file, `history[${index}].id has an out-of-range session number`);
    }
    counter = Math.max(counter, n);
  });

  let batches:Batch[];
  try { batches=restoreBatches(raw.batches,history); } catch { fail(file, "invalid batches or contribution records"); }
  return { schemaVersion, counter, mailbox, board, history, orchestratorCosts, batches };
}

function optionalArray<T>(
  value: unknown,
  file: string,
  field: string,
  validate: (entry: unknown, index: number, file: string) => T,
): T[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) fail(file, `"${field}" must be an array`);
  return value.map((entry, index) => validate(entry, index, file));
}

function validateMailboxEntry(entry: unknown, index: number, file: string): MailMessage {
  const at = `mailbox[${index}]`;
  if (!isRecord(entry)) fail(file, `${at} must be an object`);
  const { id, from, to, kind, text, ts, read, readBy, sha256 } = entry;

  if (typeof id !== "string") fail(file, `${at}.id must be a string`);
  if (typeof from !== "string") fail(file, `${at}.from must be a string`);
  if (typeof to !== "string") fail(file, `${at}.to must be a string`);
  if (typeof text !== "string") fail(file, `${at}.text must be a string`);
  if (typeof kind !== "string" || !MESSAGE_KINDS.has(kind as MessageKind)) {
    fail(file, `${at}.kind is not a known message kind`);
  }
  if (typeof ts !== "number" || !Number.isFinite(ts)) fail(file, `${at}.ts must be a finite number`);
  if (typeof read !== "boolean") fail(file, `${at}.read must be a boolean`);

  let normalizedReadBy: string[] | undefined;
  if (readBy !== undefined) {
    if (!Array.isArray(readBy) || !readBy.every((v) => typeof v === "string")) {
      fail(file, `${at}.readBy must be an array of strings`);
    }
    normalizedReadBy = [...readBy];
  }

  let normalizedSha256: string | undefined;
  if (sha256 !== undefined) {
    if (typeof sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sha256)) fail(file, `${at}.sha256 must be a 64-character lowercase hex string`);
    normalizedSha256 = sha256;
  }

  return {
    id,
    from,
    to,
    kind: kind as MessageKind,
    text,
    ts,
    ...(normalizedSha256 !== undefined ? { sha256: normalizedSha256 } : {}),
    read,
    ...(normalizedReadBy !== undefined ? { readBy: normalizedReadBy } : {}),
  };
}

function validateBoardEntry(entry: unknown, index: number, file: string): BoardEntry {
  const at = `board[${index}]`;
  if (!isRecord(entry)) fail(file, `${at} must be an object`);
  const { board, key, value, from, ts, sha256 } = entry;

  if (typeof board !== "string") fail(file, `${at}.board must be a string`);
  if (typeof key !== "string") fail(file, `${at}.key must be a string`);
  if (typeof value !== "string") fail(file, `${at}.value must be a string`);
  if (typeof from !== "string") fail(file, `${at}.from must be a string`);
  if (typeof ts !== "number" || !Number.isFinite(ts)) fail(file, `${at}.ts must be a finite number`);
  let normalizedSha256: string | undefined;
  if (sha256 !== undefined) {
    if (typeof sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sha256)) fail(file, `${at}.sha256 must be a 64-character lowercase hex string`);
    normalizedSha256 = sha256;
  }

  return { board, key, value, from, ts, ...(normalizedSha256 !== undefined ? { sha256: normalizedSha256 } : {}) };
}

function validateHistoryEntry(entry: unknown, index: number, file: string): SessionMeta {
  const at = `history[${index}]`;
  if (!isRecord(entry)) fail(file, `${at} must be an object`);

  const id = entry.id;
  if (typeof id !== "string" || id.length === 0) fail(file, `${at}.id must be a nonempty string`);

  for (const field of ["repo", "worktree", "branch", "cwd", "baseRef", "name"] as const) {
    if (typeof entry[field] !== "string") fail(file, `${at}.${field} must be a string`);
  }

  const status = entry.status;
  if (typeof status !== "string" || !STATUSES.has(status as SessionStatus)) {
    fail(file, `${at}.status is not a known status`);
  }

  if (typeof entry.createdAt !== "number" || !Number.isFinite(entry.createdAt)) {
    fail(file, `${at}.createdAt must be a finite number`);
  }
  if (typeof entry.lastActivity !== "number" || !Number.isFinite(entry.lastActivity)) {
    fail(file, `${at}.lastActivity must be a finite number`);
  }
  if (!Array.isArray(entry.pendingQuestions)) fail(file, `${at}.pendingQuestions must be an array`);

  const outcome = entry.outcome;
  if (outcome !== undefined && (typeof outcome !== "string" || !OUTCOMES.has(outcome as Outcome))) {
    fail(file, `${at}.outcome is not a known outcome`);
  }

  if (entry.controlKeyHash !== undefined
    && (typeof entry.controlKeyHash !== "string" || !/^[a-f0-9]{64}$/.test(entry.controlKeyHash))) {
    fail(file, `${at}.controlKeyHash is invalid`);
  }
  if (entry.scopeKeyHash !== undefined
    && (typeof entry.scopeKeyHash !== "string" || !/^[a-f0-9]{64}$/.test(entry.scopeKeyHash))) {
    fail(file, `${at}.scopeKeyHash is invalid`);
  }
  if (entry.reclaimed !== undefined) {
    const reclaimed = entry.reclaimed;
    if (!isRecord(reclaimed) || typeof reclaimed.at !== "number" || !Number.isFinite(reclaimed.at)
      || typeof reclaimed.credential !== "boolean"
      || !Array.isArray(reclaimed.fields) || !reclaimed.fields.every((field) => typeof field === "string" && field.length > 0)) {
      fail(file, `${at}.reclaimed is invalid`);
    }
  }

  if (entry.shutdownUnconfirmed !== undefined && typeof entry.shutdownUnconfirmed !== "boolean")
    fail(file, `${at}.shutdownUnconfirmed is invalid`);
  if (entry.lockRepoIdentity !== undefined && (typeof entry.lockRepoIdentity !== "string" || !entry.lockRepoIdentity))
    fail(file, `${at}.lockRepoIdentity is invalid`);
  if (entry.workerProcess !== undefined) {
    const process = entry.workerProcess;
    if (!isRecord(process) || !Number.isSafeInteger(process.pid) || (process.pid as number) <= 1
      || typeof process.platform !== "string" || !process.platform || typeof process.started !== "string" || !process.started.trim())
      fail(file, `${at}.workerProcess is invalid`);
  }
  if (entry.heldLocks !== undefined && (!Array.isArray(entry.heldLocks) || !entry.heldLocks.every(lock =>
    isRecord(lock) && typeof lock.path === "string" && typeof lock.sessionId === "string"
    && ["rw", "ro"].includes(lock.mode as string) && typeof lock.ts === "number" && Number.isFinite(lock.ts)
    && (lock.repo === undefined || typeof lock.repo === "string")))) fail(file, `${at}.heldLocks is invalid`);

  if (entry.schedule !== undefined && !scheduleSchema.safeParse(entry.schedule).success) fail(file, at + ".schedule invalid");
  if (entry.retryCount !== undefined && entry.retryCount !== 1) fail(file, at + ".retryCount invalid");
  if (entry.handoff !== undefined) {
    const notice = entry.handoff;
    if (!isRecord(notice) || typeof notice.id !== "string" || !/^[a-f0-9]{24}$/.test(notice.id)
      || !HANDOFF_KINDS.includes(notice.kind as typeof HANDOFF_KINDS[number])
      || typeof notice.at !== "number" || !Number.isFinite(notice.at)
      || typeof notice.safeToTakeOver !== "boolean" || typeof notice.locksReleased !== "boolean"
      || !["wait_or_stop", "accept_and_finish", "take_over", "resolve_shutdown"].includes(notice.action as string)
      || (notice.safeToTakeOver && (!notice.locksReleased || !["stopped", "error"].includes(entry.status as string))))
      fail(file, `${at}.handoff is invalid`);
  }

  if (entry.blockedBy !== undefined) {
    if (!Array.isArray(entry.blockedBy) || entry.blockedBy.length > 32
      || !entry.blockedBy.every((id) => typeof id === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id))) {
      fail(file, `${at}.blockedBy is invalid`);
    }
  }
  if (entry.pr !== undefined) {
    const pr = entry.pr;
    if (!isRecord(pr) || typeof pr.number !== "number" || !Number.isSafeInteger(pr.number) || pr.number <= 0
      || typeof pr.url !== "string" || !pr.url.trim()
      || (pr.state !== undefined && typeof pr.state !== "string")) {
      fail(file, `${at}.pr is invalid`);
    }
  }
  if (entry.runner !== undefined) {
    const runner = entry.runner;
    if (!isRecord(runner) || (runner.kind !== "pi" && runner.kind !== "acp")
      || (runner.command !== undefined && (!Array.isArray(runner.command)
        || !runner.command.every((part) => typeof part === "string" && part !== "")))) {
      fail(file, `${at}.runner is invalid`);
    }
  }
  if (entry.sandbox !== undefined) {
    const sandbox = entry.sandbox;
    if (!isRecord(sandbox) || (sandbox.kind !== "worktree" && sandbox.kind !== "docker")
      || (sandbox.image !== undefined && typeof sandbox.image !== "string")
      || (sandbox.imageDigest !== undefined && typeof sandbox.imageDigest !== "string")
      || (sandbox.network !== undefined && sandbox.network !== "bridge" && sandbox.network !== "none")) {
      fail(file, `${at}.sandbox is invalid`);
    }
  }
  const nonempty = (v: unknown) => typeof v === "string" && v.trim().length > 0;
  const sha = (v: unknown) => typeof v === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(v);
  if (entry.historyProof !== undefined) {
    if (!isRecord(entry.reclaimed) || !Array.isArray(entry.reclaimed.fields) || !entry.reclaimed.fields.includes("slimmed")
        || entry.verification || entry.reviewAcceptance || entry.integration || entry.candidateReview || !["stopped","error"].includes(String(status))) {
      fail(file, at + ".historyProof conflicts with live proof");
    }
    try { validateHistoryProof(entry.historyProof as HistoryProof); } catch { fail(file, at + ".historyProof is invalid"); }
  }
  if ((entry.costSource !== undefined && !["reported","manual","estimate","provider"].some(s => s === entry.costSource))
    || ((entry.costReference !== undefined || (entry.costSource !== undefined && entry.costSource !== "reported")) && !entry.costRecordId)
    || (entry.cost === 0 && entry.costSource === "estimate")
    || (entry.costReference !== undefined && !nonempty(entry.costReference))
    || (entry.costRecordId !== undefined && (!nonempty(entry.costRecordId) || !nonempty(entry.costReference)
      || !outcome || status !== "stopped" || typeof entry.cost !== "number" || entry.cost < 0 || !Number.isFinite(entry.cost)
      || !["manual","estimate","provider"].some(s => s === entry.costSource)))) fail(file, at + ".worker price is invalid");
  if (entry.pr !== undefined) {
    const pr = entry.pr;
    if (!isRecord(pr) || !Number.isSafeInteger(pr.number) || !nonempty(pr.url)
        || (pr.head !== undefined && (!sha(pr.head) || !sha(pr.targetSha) || !nonempty(pr.base) || !nonempty(pr.verificationId)))) {
      fail(file, at + ".pr is invalid");
    }
    const receipt = pr.receipt;
    if (receipt !== undefined && (!isRecord(receipt) || !sha(receipt.mergedSha)
      || !Number.isFinite(receipt.observedAt) || !["waiting_for_sync","pending_checks","pending_verification","verified"].includes(String(receipt.status))
      || (receipt.status !== "waiting_for_sync" && !sha(receipt.tree))
      || (receipt.checks !== undefined && (!Array.isArray(receipt.checks) || !receipt.checks.every(nonempty))))) {
      fail(file, at + ".pr.receipt is invalid");
    }
  }
  if (entry.spec !== undefined) {
    const spec = entry.spec;
    if (!isRecord(spec)) fail(file, `${at}.spec must be an object`);
    if (spec.purpose !== undefined
      && !WORKSTREAM_PURPOSES.some((purpose) => purpose === spec.purpose)) {
      fail(file, `${at}.spec.purpose is not a known workstream purpose`);
    }
    try { validateReviewSpec(spec as unknown as DelegationSpec); }
    catch (error) { fail(file, `${at}.spec: ${error instanceof Error ? error.message : String(error)}`); }
  }

  if (isRecord(entry.spec) && entry.spec.demand_id !== undefined && (!nonempty(entry.demandRepo)
    || !entry.controlKeyHash || !entry.scopeKeyHash)) fail(file, at + ".demand lacks repository or scope");
  if (entry.acceptance !== undefined) {
    if (!isRecord(entry.acceptance) || !Array.isArray(entry.acceptance.files)
      || !entry.acceptance.files.every((p) => typeof p === "string")
      || (entry.acceptance.command !== undefined && typeof entry.acceptance.command !== "string")
      || (entry.acceptance.hashes !== undefined && (!isRecord(entry.acceptance.hashes)
        || !Object.values(entry.acceptance.hashes).every((v) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v))))) {
      fail(file, `${at}.acceptance is invalid`);
    }
  }
  if (entry.verification !== undefined) {
    const proof = entry.verification;
    if (!isRecord(proof) || typeof proof.epoch !== "string" || typeof proof.command !== "string"
      || typeof proof.targetBranch !== "string" || typeof proof.passed !== "boolean" || typeof proof.codeChanged !== "boolean"
      || typeof proof.verifiedAt !== "number" || !Number.isFinite(proof.verifiedAt)
      || ![proof.workerSha, proof.targetSha, proof.candidateTree].every((v) => typeof v === "string" && /^[a-f0-9]{40,64}$/.test(v))
      || !Array.isArray(proof.changedFiles) || !proof.changedFiles.every((v) => typeof v === "string")
      || !isRecord(proof.result) || typeof proof.result.stdout !== "string" || typeof proof.result.stderr !== "string"
      || typeof proof.result.timedOut !== "boolean" || !(proof.result.code === null || Number.isInteger(proof.result.code))) {
      fail(file, `${at}.verification is invalid`);
    }
    if (proof.landedSha !== undefined && (!sha(proof.landedSha) || proof.targetSha !== proof.landedSha
      || !sha(proof.attributionTarget))) fail(file, at + ".landedSha is invalid");
    if (proof.evidence !== undefined) {
      const evidence = proof.evidence;
      if (!isRecord(evidence) || typeof evidence.dir !== "string"
        || typeof evidence.manifestSha256 !== "string" || !/^[a-f0-9]{64}$/.test(evidence.manifestSha256)
        || typeof evidence.files !== "number" || typeof evidence.bytes !== "number"
        || !Array.isArray(evidence.truncated) || !evidence.truncated.every((v) => typeof v === "string")) {
        fail(file, `${at}.verification.evidence is invalid`);
      }
    }
    if (proof.validators !== undefined) {
      if (!Array.isArray(proof.validators) || !proof.validators.every((run) =>
        isRecord(run) && typeof run.id === "string" && typeof run.required === "boolean"
        && typeof run.command === "string" && typeof run.timedOut === "boolean"
        && typeof run.passed === "boolean" && (run.code === null || Number.isInteger(run.code)))) {
        fail(file, `${at}.verification.validators is invalid`);
      }
    }
    if ((proof.id !== undefined && (typeof proof.id !== "string" || !proof.id.trim()))
      || (proof.reviewContractHash !== undefined && (typeof proof.reviewContractHash !== "string" || !/^[a-f0-9]{64}$/.test(proof.reviewContractHash)))
      || (proof.existingValidationChanges !== undefined && (!Array.isArray(proof.existingValidationChanges)
        || !proof.existingValidationChanges.every(v => typeof v === "string")))) {
      fail(file, `${at}.verification review fields are invalid`);
    }
  }
  if (entry.candidateReview !== undefined) {
    const review = entry.candidateReview;
    if (!isRecord(review) || typeof review.verificationId !== "string" || !review.verificationId.trim()
      || typeof review.reviewedAt !== "number" || !Number.isFinite(review.reviewedAt)
      || !isRecord(entry.verification) || review.verificationId !== entry.verification.id) {
      fail(file, `${at}.candidateReview is invalid`);
    }
    try {
      validateCandidateReview(entry.spec as DelegationSpec | undefined,
        entry.verification.existingValidationChanges as string[] ?? [], review as unknown as CandidateReviewInput);
    } catch (error) { fail(file, `${at}.candidateReview: ${error instanceof Error ? error.message : String(error)}`); }
  }
  if (entry.reviewAcceptance !== undefined) {
    const acceptance = entry.reviewAcceptance;
    if (!isRecord(acceptance) || typeof acceptance.acceptedAt !== "number" || !Number.isFinite(acceptance.acceptedAt)
      || typeof acceptance.workerSha !== "string" || !/^[a-f0-9]{40,64}$/.test(acceptance.workerSha)
      || typeof acceptance.note !== "string" || !acceptance.note.trim()) {
      fail(file, `${at}.reviewAcceptance is invalid`);
    }
  }
  if (entry.integration !== undefined) {
    const record = entry.integration;
    if (!isRecord(record) || typeof record.targetBranch !== "string" || typeof record.integratedAt !== "number"
      || !Number.isFinite(record.integratedAt)
      || ![record.workerSha, record.previousTargetSha, record.mergedSha, record.candidateTree]
        .every((v) => typeof v === "string" && /^[a-f0-9]{40,64}$/.test(v))) fail(file, `${at}.integration is invalid`);
  }

  return { ...(entry as unknown as SessionMeta) };
}

/**
 * Owns the primary state file and its atomic backup. Every read validates the
 * whole snapshot; every write backs up a previously validated primary, then
 * swaps a uniquely named temp file into place.
 */
export class StateStore {
  private seq = 0;

  constructor(readonly path: string) {}

  get backupPath(): string {
    return `${this.path}.bak`;
  }

  async load(): Promise<LoadResult> {
    const primary = await this.readIfExists(this.path);
    if (primary.kind === "error") this.readError(this.path, primary.error);

    if (primary.kind === "ok") {
      const parsed = this.tryValidate(primary.raw, this.path);
      // Happy path: a valid primary is authoritative.
      if (parsed.ok) return { state: parsed.state, recoveredFromBackup: false };

      const backup = await this.readIfExists(this.backupPath);
      if (backup.kind === "error") this.readError(this.backupPath, backup.error);
      if (backup.kind === "missing") {
        this.logLoadFailure(this.path, parsed.reason, "no usable backup present");
        throw new Error(`cannot load state: ${this.path} is invalid (${parsed.reason}) and no backup exists`);
      }

      const recovered = this.tryValidate(backup.raw, this.backupPath);
      if (!recovered.ok) {
        this.logLoadFailure(this.path, parsed.reason, `backup ${this.backupPath} is invalid: ${recovered.reason}`);
        throw new Error(`cannot load state: ${this.path} and its backup are both invalid`);
      }
      this.warnRecovered(parsed.reason, this.backupPath);
      return { state: recovered.state, recoveredFromBackup: true };
    }

    // Primary is missing: a valid backup still recovers; both missing is a
    // quiet fresh boot.
    const backup = await this.readIfExists(this.backupPath);
    if (backup.kind === "error") this.readError(this.backupPath, backup.error);
    if (backup.kind === "missing") return { state: emptyState(), recoveredFromBackup: false };

    const recovered = this.tryValidate(backup.raw, this.backupPath);
    if (!recovered.ok) {
      this.logLoadFailure(this.backupPath, "primary state is missing", recovered.reason);
      throw new Error(`cannot load state from ${this.backupPath}: ${recovered.reason}`);
    }
    this.warnRecovered("primary state file is missing", this.backupPath);
    return { state: recovered.state, recoveredFromBackup: true };
  }

  async write(data: unknown): Promise<void> {
    await this.backupValidPrimary();
    await this.atomicWrite(this.path, JSON.stringify(data, null, 2));
  }

  private async readIfExists(path: string): Promise<ReadResult> {
    try {
      return { kind: "ok", raw: await readFile(path, "utf8") };
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return { kind: "missing" };
      return { kind: "error", error };
    }
  }

  /** Log a contextual read failure (operation/path/code) before surfacing the underlying error. */
  private readError(path: string, error: unknown): never {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    const detail = safeReason(error);
    logLine("state", `load failed for ${path}${code ? ` [${code}]` : ""}: ${detail}`);
    throw error;
  }

  private tryValidate(raw: string, file: string): ValidateResult {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      // Never echo the raw payload (it may contain secrets/state); a fixed reason is enough.
      return { ok: false, reason: "malformed JSON" };
    }
    try {
      return { ok: true, state: validateSnapshot(parsed, file) };
    } catch (error) {
      return { ok: false, reason: safeReason(error) };
    }
  }

  /**
   * Snapshot a valid primary to the backup before overwriting it. A corrupt or
   * missing primary never replaces an existing good backup: the previous write
   * already captured that state.
   */
  private async backupValidPrimary(): Promise<void> {
    let raw: string;
    try {
      raw = await readFile(this.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return;
      throw error;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }

    try {
      validateSnapshot(parsed, this.path);
    } catch {
      return;
    }

    await this.atomicWrite(this.backupPath, JSON.stringify(parsed, null, 2));
  }

  private async atomicWrite(target: string, content: string): Promise<void> {
    const tmp = `${target}.${process.pid}.${++this.seq}.tmp`;
    try {
      await writeFile(tmp, content);
      await rename(tmp, target);
    } finally {
      await rm(tmp, { force: true }).catch(() => {});
    }
  }

  private warnRecovered(reason: string, backupPath: string): void {
    logLine("state", `recovered ${this.path} from backup ${backupPath} (${reason})`);
  }

  private logLoadFailure(file: string, reason: string, detail: string): void {
    logLine("state", `failed to load ${file}: ${reason}; ${detail}`);
  }
}
