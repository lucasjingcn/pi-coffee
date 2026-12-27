import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { z } from "zod";
import { acceptancePath } from "./acceptance.js";
import { validateCandidateReview, validateReviewSpec } from "./candidate-review.js";
import { assertEvidenceIntact } from "./evidence.js";
import { assertTarget, discardCandidate, IntegrationGate, resolveValidators } from "./integration.js";
import type { SessionMeta } from "./manager.js";
import { proofState } from "./history-proof.js";
import { containsSecret } from "./secrets.js";
import { git, gitRaw, isWorktreeClean, resolveRef } from "./worktree.js";
import type { ValidatorSpec } from "./types.js";

const sha = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
const text = z.string().trim().min(1).max(8192);
const requirement = z.object({ id: text, text });
const adoption = z.enum(["full", "partial", "not_adopted", "pending"]);
const paths = z.array(z.string().min(1));
const decision = z
  .object({ session_id: z.string().min(1), adoption, reason: text, paths: paths.optional() })
  .strict();
const verdicts = z.object({
  requirements: z.array(z.object({ id: text, met: z.boolean(), evidence: text })),
  test_changes: z.array(z.object({ path: z.string().min(1), approved: z.boolean(), reason: text })),
});
export const batchInput = {
  action: z.enum(["handoff", "verify", "review", "merge", "confirm", "status", "cancel"]),
  batch_id: z.string().uuid().optional(),
  control_keys: z.record(z.string(), z.string()),
  members: z.array(decision).min(2).max(15).optional(),
  acceptance_command: text.optional(),
  requirements: z.array(requirement).min(1).optional(),
  verification_id: z.string().uuid().optional(),
  review: verdicts.optional(),
  merged_sha: sha.optional(),
  pr_number: z.number().int().positive().optional(),
};
const request = z.object(batchInput).strict();
export type BatchRequest = z.infer<typeof request>;
export function parseBatch(value: unknown) {
  const input = request.parse(value);
  const { control_keys: _, ...visible } = input;
  if (containsSecret(JSON.stringify(visible))) throw new Error("batch input appears to contain credentials");
  if ((input.action === "review" || input.action === "merge" || input.action === "confirm") && !input.verification_id)
    throw new Error("exact joint verification_id required");
  if (
    input.action !== "handoff" &&
    (!input.batch_id || input.members || input.requirements || input.acceptance_command)
  )
    throw new Error("provide the existing batch_id without changing its contract");
  if (input.action !== "confirm" && (input.merged_sha || input.pr_number))
    throw new Error("use confirm for external delivery");
  if (input.action !== "review" && input.review) throw new Error("unexpected review");
  return input;
}
const frozen = decision.extend({ paths, workerSha: sha, verificationId: text.optional(), tree: sha.optional() });
const verification = z.object({
  id: z.string().uuid(),
  epoch: text,
  commit: sha,
  tree: sha,
  passed: z.boolean(),
  at: z.number().finite(),
  evidence: z.object({
    dir: text,
    manifestSha256: z.string().regex(/^[a-f0-9]{64}$/),
    files: z.number(),
    bytes: z.number(),
    truncated: paths,
  }),
  requirements: z.array(requirement).min(1),
  existingValidationChanges: paths,
  failure: text.optional(),
});
const receipt = z.object({
  mergedSha: sha,
  tree: sha,
  verificationId: z.string().uuid(),
  at: z.number().finite(),
  via: z.enum(["local", "external", "github", "gitea"]),
  pr: z.number().int().positive().optional(),
  checks: paths.optional(),
});
const schema = z
  .object({
    version: z.literal(1),
    id: z.string().uuid(),
    createdAt: z.number().finite(),
    targetBranch: text,
    targetSha: sha,
    members: z.array(frozen).min(2).max(15),
    command: text,
    requirements: z.array(requirement).min(1),
    verification: verification.optional(),
    review: verdicts.extend({ verificationId: text, reviewedAt: z.number().finite() }).optional(),
    receipt: receipt.optional(),
    cancelledAt: z.number().finite().optional(),
    observed: z
      .object({ sha, at: z.number(), status: z.literal("pending_verification"), pr: z.number().optional() })
      .optional(),
  })
  .strict();
export type Batch = z.infer<typeof schema>;
type Member = Batch["members"][number];
export const adopted = (m: Member) => m.adoption === "full" || m.adoption === "partial";
export const batchRef = (b: Batch) => "refs/pi-coffee/batches/" + b.id;
export const demandKey = (s: SessionMeta) => JSON.stringify([s.demandRepo, s.scopeKeyHash, s.spec?.demand_id]);

export function assertGroup(metas: SessionMeta[]) {
  const first = metas[0];
  if (
    !first ||
    new Set(metas.map((m) => m.id)).size !== metas.length ||
    metas.some(
      (m) =>
        !m.controlKeyHash ||
        !m.scopeKeyHash ||
        !m.demandRepo ||
        !m.spec?.demand_id ||
        m.spec.purpose !== "implementation" ||
        demandKey(m) !== demandKey(first) ||
        m.repo !== first.repo,
    )
  )
    throw new Error("unique controlled implementation workers from one repository, scope and demand required");
}

export function restoreBatches(raw: unknown, history: SessionMeta[]): Batch[] {
  const batches = z.array(schema).parse(raw === undefined ? [] : raw);
  const ids = new Set<string>(),
    active = new Set<string>(),
    closed = new Set<string>();
  const byId = new Map(history.map((s) => [s.id, s]));
  for (const b of batches) {
    const metas = b.members.map((m) => {
      const s = byId.get(m.session_id);
      if (!s) throw new Error("unknown batch member");
      return s;
    });
    assertGroup(metas);
    const key = demandKey(metas[0]);
    if (ids.has(b.id) || (b.cancelledAt === undefined && active.has(key)))
      throw new Error("duplicate batch or demand");
    ids.add(b.id);
    if (!b.cancelledAt) active.add(key);
    validateReviewSpec({ requirements: b.requirements });
    const v = b.verification;
    const selected = b.members.filter(adopted).flatMap((m) => m.paths);
    if (
      new Set(selected).size !== selected.length ||
      b.members.some((m) => (adopted(m) ? !m.tree || !m.verificationId || !m.paths.length : m.paths.length > 0))
    )
      throw new Error("invalid contribution");
    for (const path of selected) acceptancePath(path);
    if (
      v &&
      (!selected.length ||
        b.members.some((m) => m.adoption === "pending") ||
        v.evidence.dir !== "evidence/" + metas[0].id + "/" + v.id)
    )
      throw new Error("invalid batch verification");
    if (b.review) {
      if (!v?.passed || b.review.verificationId !== v.id) throw new Error("stale batch review");
      validateCandidateReview({ requirements: v.requirements }, v.existingValidationChanges, b.review);
    }
    if (b.receipt) {
      for (const [i, m] of b.members.entries()) {
        if (!adopted(m)) continue;
        const proof = proofState(metas[i]);
        if (
          proof.kind !== "passed" ||
          !proof.changed ||
          (proof.reviewRequired && !proof.reviewed) ||
          proof.verificationId !== m.verificationId ||
          proof.workerSha !== m.workerSha ||
          proof.candidateTree !== m.tree
        )
          throw new Error("batch member proof mismatch");
      }
      if (
        b.cancelledAt ||
        !b.review ||
        !v ||
        b.receipt.verificationId !== v.id ||
        b.receipt.tree !== v.tree ||
        ((b.receipt.via === "github" || b.receipt.via === "gitea") && (!b.receipt.pr || !b.receipt.checks)) ||
        b.observed ||
        metas.some((m) => m.outcome !== "handed_off" || closed.has(m.id))
      )
        throw new Error("invalid batch receipt");
      for (const m of metas) closed.add(m.id);
    }
  }
  if (history.some((m) => m.outcome === "handed_off" && !closed.has(m.id)))
    throw new Error("handoff lacks a receipt");
  return batches;
}

async function diffPaths(repo: string, base: string, tree: string) {
  return (await gitRaw(repo, ["diff", "--name-only", "--no-renames", "-z", base, tree, "--"]))
    .split("\0")
    .filter(Boolean);
}
export async function freezeBatch(input: BatchRequest, metas: SessionMeta[], branch: string): Promise<Batch> {
  if (input.batch_id || !input.members || !input.acceptance_command || !input.requirements)
    throw new Error("handoff requires members, acceptance_command and joint requirements");
  validateReviewSpec({ requirements: input.requirements });
  const targetSha = await assertTarget(metas[0].repo, branch);
  const members: Member[] = [];
  const used = new Set<string>();
  for (const [i, m] of input.members.entries()) {
    const meta = metas[i],
      v = meta.verification;
    const workerSha = await resolveRef(meta.worktree, "HEAD");
    let selected: string[] = [];
    if (m.adoption === "partial" || m.adoption === "full") {
      if (!v?.passed || !v.codeChanged || v.targetSha !== targetSha || v.workerSha !== workerSha || v.landedSha)
        throw new Error("adoption requires a current verified change on the same base");
      const changed = await diffPaths(meta.repo, targetSha, v.candidateTree);
      selected = m.adoption === "full" ? changed : (m.paths ?? []);
      if (
        !selected.length ||
        (m.adoption === "partial" && selected.length >= changed.length) ||
        selected.some((p) => !changed.includes(p))
      )
        throw new Error("partial adoption requires a strict nonempty subset of changed paths");
      if (!selected.some((p) => !meta.acceptance?.files.includes(p)))
        throw new Error("adopt worker changes, not just acceptance files");
      for (const p of selected) {
        acceptancePath(p);
        if (used.has(p)) throw new Error("overlapping batch path: " + p);
        used.add(p);
      }
    }
    if (m.adoption !== "partial" && m.paths) throw new Error("only partial adoption takes paths");
    members.push({ ...m, paths: selected, workerSha, verificationId: v?.id, tree: v?.candidateTree });
  }
  return {
    version: 1,
    id: randomUUID(),
    createdAt: Date.now(),
    targetBranch: branch,
    targetSha,
    members,
    command: input.acceptance_command,
    requirements: input.requirements,
  };
}

export async function checkMembers(b: Batch, metas: SessionMeta[], gate: IntegrationGate, external = false) {
  assertGroup(metas);
  for (const [i, m] of b.members.entries()) {
    const meta = metas[i];
    if (
      meta.id !== m.session_id ||
      meta.outcome ||
      meta.integration ||
      meta.pr ||
      (meta.status === "stopped" && meta.shutdownUnconfirmed) ||
      !["idle", "stopped"].includes(meta.status) ||
      meta.pendingQuestions.length ||
      (await resolveRef(meta.worktree, "HEAD")) !== m.workerSha ||
      (await resolveRef(meta.repo, "refs/heads/" + meta.branch)) !== m.workerSha ||
      !(await isWorktreeClean(meta.worktree))
    )
      throw new Error("batch worker changed, busy or already in delivery");
    if (adopted(m)) {
      const v = await gate.assertCurrent(meta, b.targetBranch, false, true, external ? b.targetSha : undefined);
      if (v.id !== m.verificationId || v.candidateTree !== m.tree || v.targetSha !== b.targetSha || v.landedSha)
        throw new Error("member verification changed; cancel and hand off again");
    }
  }
}

const safe = ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false"];
export async function verifyBatch(
  b: Batch,
  metas: SessionMeta[],
  gate: IntegrationGate,
  execute: Parameters<IntegrationGate["verify"]>[2],
  timeout: number,
) {
  if (b.members.some((m) => m.adoption === "pending") || !b.members.some(adopted))
    throw new Error("resolve pending adoption and select contributions before verification");
  const repo = metas[0].repo,
    branch = "pi-batch/" + randomUUID();
  const temp = await mkdtemp(join(tmpdir(), "pi-coffee-batch-")),
    worktree = join(temp, "joint");
  let added = false;
  const validators: ValidatorSpec[] = [],
    scope: string[] = [],
    validation_paths: string[] = [];
  const requirements = b.requirements.slice();
  const hashes: Record<string, string> = Object.create(null);
  try {
    await git(repo, [...safe, "worktree", "add", "-b", branch, worktree, b.targetSha]);
    added = true;
    for (const [i, m] of b.members.entries()) {
      if (!adopted(m)) continue;
      const meta = metas[i];
      scope.push(...m.paths);
      if (m.adoption === "full") {
        await git(worktree, [...safe, "merge", "--no-ff", "--no-edit", m.workerSha]);
      } else {
        await git(worktree, [
          ...safe,
          "--literal-pathspecs",
          "restore",
          "--staged",
          "--worktree",
          "--source=" + m.tree,
          "--",
          ...m.paths,
        ]);
        await git(worktree, [...safe, "commit", "-m", "Adopt selected paths from " + m.session_id]);
      }
      for (const [p, h] of Object.entries(meta.acceptance?.hashes ?? {})) {
        if (hashes[p] && hashes[p] !== h) throw new Error("conflicting acceptance file");
        hashes[p] = h;
      }
      validation_paths.push(...(meta.spec?.validation_paths ?? []));
      for (const r of meta.spec?.requirements ?? []) requirements.push({ ...r, id: meta.id + "/" + r.id });
      for (const [j, v] of resolveValidators(meta).entries())
        validators.push({ ...v, id: "m" + i + "-" + j + "-" + v.id.slice(0, 52) });
    }
    validators.push({ id: "joint", command: b.command, required: true });
    const changed = await diffPaths(worktree, b.targetSha, "HEAD");
    if (changed.length !== scope.length || scope.some((p) => !changed.includes(p)))
      throw new Error("joint paths differ from handoff");
    for (const m of b.members.filter(adopted))
      await git(worktree, [
        "--literal-pathspecs",
        "diff",
        "--quiet",
        "--no-ext-diff",
        m.tree!,
        "HEAD",
        "--",
        ...m.paths,
      ]);
    const v = await gate.verify(
      {
        repo,
        id: metas[0].id,
        worktree,
        branch,
        baseRef: b.targetSha,
        status: "idle",
        spec: { scope, validators, requirements, validation_paths },
        acceptance: { files: Object.keys(hashes), hashes },
      },
      b.targetBranch,
      execute,
      timeout,
    );
    if (
      !v.evidence ||
      v.targetSha !== b.targetSha ||
      v.candidateTree !== (await git(repo, ["rev-parse", v.workerSha + "^{tree}"]))
    )
      throw new Error("joint verification did not bind the frozen candidate");
    await checkMembers(b, metas, gate);
    return {
      id: v.id,
      epoch: v.epoch,
      commit: v.workerSha,
      tree: v.candidateTree,
      passed: v.passed,
      at: v.verifiedAt,
      evidence: v.evidence,
      requirements,
      existingValidationChanges: v.existingValidationChanges,
      failure: v.failure,
    };
  } finally {
    if (added) {
      await discardCandidate(repo, worktree, temp);
      await git(repo, ["branch", "-D", branch]);
    } else await rm(temp, { recursive: true, force: true });
  }
}

export async function checkedBatch(b: Batch, repo: string, dataDir: string, gate: IntegrationGate, id?: string) {
  const v = b.verification;
  if (!v?.passed || v.id !== id || v.epoch !== gate.epoch)
    throw new Error("current successful joint verification_id required");
  await assertEvidenceIntact(dataDir, v.evidence);
  if (
    (await resolveRef(repo, batchRef(b))) !== v.commit ||
    (await git(repo, ["rev-parse", v.commit + "^{tree}"])) !== v.tree
  )
    throw new Error("joint candidate ref changed");
  return v;
}

export async function checkLanding(b: Batch, repo: string, sha: string) {
  const target = await assertTarget(repo, b.targetBranch);
  const tree = await git(repo, ["rev-parse", "--verify", sha + "^{tree}"]).catch(() => {
    throw new Error("merged tree unavailable; synchronize the local target before confirming the batch");
  });
  if (tree !== b.verification?.tree) throw new Error("actual delivery tree differs from the verified batch");
  try {
    await git(repo, ["merge-base", "--is-ancestor", b.targetSha, sha]);
    await git(repo, ["merge-base", "--is-ancestor", sha, target]);
  } catch {
    throw new Error("landing must descend from the batch base and belong to the synchronized target");
  }
}
