import type { SessionMeta } from "./manager.js";

/** Describes historical facts, never an IntegrationGate input. */
export interface HistoryProof {
  version: 1;
  kind: "read_only" | "passed" | "failed" | "missing";
  reviewed: boolean;
  reviewRequired: boolean;
  changed: boolean;
  verificationId?: string;
  manifest?: string;
  workerSha?: string;
  candidateTree?: string;
  mergedSha?: string;
  at?: number;
}

export function captureProof(meta: SessionMeta): HistoryProof {
  const v = meta.verification;
  const ro = meta.reviewAcceptance;
  const integration = meta.integration;
  const merged =
    v?.passed &&
    integration &&
    integration.workerSha === v.workerSha &&
    integration.candidateTree === v.candidateTree &&
    integration.targetBranch === v.targetBranch;
  return {
    version: 1,
    kind: ro ? "read_only" : v?.passed ? "passed" : v ? "failed" : "missing",
    reviewed: !!v?.id && !!meta.candidateReview && meta.candidateReview.verificationId === v?.id,
    reviewRequired: !!(v?.landedSha || meta.spec?.requirements?.length || v?.existingValidationChanges?.length),
    changed: v?.codeChanged ?? false,
    verificationId: v?.id,
    manifest: v?.evidence?.manifestSha256,
    workerSha: ro?.workerSha ?? v?.workerSha,
    candidateTree: v?.candidateTree,
    mergedSha: merged ? integration.mergedSha : undefined,
    at: ro?.acceptedAt ?? v?.verifiedAt,
  };
}

export function proofState(meta: SessionMeta) {
  const past = meta.historyProof;
  const state = past ?? captureProof(meta);
  const expired = meta.reclaimed?.fields.includes("slimmed");
  const status =
    expired && !past
      ? "unknown"
      : state.kind === "failed" || state.kind === "missing"
        ? state.kind
        : expired
          ? "expired"
          : "retained";
  return { ...state, status };
}

export function validateHistoryProof(p: HistoryProof) {
  const sha = (v: unknown) => typeof v === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(v);
  if (
    !p ||
    p.version !== 1 ||
    !["passed", "failed", "read_only", "missing"].includes(p.kind) ||
    ![p.reviewed, p.reviewRequired, p.changed].every((x) => typeof x === "boolean") ||
    (p.verificationId !== undefined && (typeof p.verificationId !== "string" || !p.verificationId.trim())) ||
    (p.manifest !== undefined && (typeof p.manifest !== "string" || !/^[a-f0-9]{64}$/.test(p.manifest))) ||
    (p.kind !== "missing" && (!sha(p.workerSha) || !Number.isFinite(p.at))) ||
    (["passed", "failed"].includes(p.kind) && !sha(p.candidateTree)) ||
    (p.mergedSha !== undefined && (p.kind !== "passed" || !sha(p.mergedSha))) ||
    (p.reviewed && !p.verificationId)
  )
    throw new Error("invalid historyProof");
}
