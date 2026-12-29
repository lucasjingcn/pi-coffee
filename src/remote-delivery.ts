import { git } from "./worktree.js";
import type { ForgeClient, PullRequest } from "./forge.js";
import type { Verification } from "./integration.js";
import type { SessionMeta } from "./manager.js";

export interface RemoteReceipt {
  mergedSha: string;
  status: "waiting_for_sync" | "pending_verification" | "pending_checks" | "verified";
  tree?: string;
  checks?: string[];
  observedAt: number;
}

export interface TrackedPr extends PullRequest {
  forgeWeb?: string;
  base?: string;
  head?: string;
  verificationId?: string;
  targetSha?: string;
  receipt?: RemoteReceipt;
}

export async function checkedPr(gh: ForgeClient, repo: string, pr: PullRequest, branch: string, proof: Verification) {
  const view = await gh.viewPr(repo, pr.number);
  if (view.number !== pr.number || view.url !== pr.url || view.url !== await gh.pullUrl(repo, pr.number)) {
    throw new Error("PR number or repository changed");
  }
  if (view.baseRefName !== proof.targetBranch) throw new Error("PR base does not match verified target");
  if (view.headRefOid !== proof.workerSha || view.headRefName !== branch || view.isCrossRepository !== false) {
    throw new Error("pull request head does not match verified worker");
  }
  return view;
}

// Observations are never integration permits. Only return an integration after
// reading the real object in this repository and checking the target history.
export async function observeLanding(gh: ForgeClient, meta: SessionMeta, proof: Verification) {
  const pr = meta.pr;
  if (!pr || pr.base !== proof.targetBranch || pr.head !== proof.workerSha || !pr.targetSha) {
    throw new Error("missing PR binding; run pi_pr for the verified head and base");
  }
  const view = await checkedPr(gh, meta.repo, pr, meta.branch, proof);
  const sha = view.mergeCommit;
  if (view.state !== "MERGED" || !sha || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)) {
    throw new Error("PR is not merged or lacks a merge commit");
  }
  pr.state = "MERGED";
  const receipt: RemoteReceipt = { mergedSha: sha, observedAt: Date.now(), status: "waiting_for_sync" };
  pr.receipt = receipt;
  try {
    receipt.tree = await git(meta.repo, ["rev-parse", "--verify", sha + "^{tree}"]);
    await git(meta.repo, ["merge-base", "--is-ancestor", sha, "refs/heads/" + proof.targetBranch]);
    await git(meta.repo, ["merge-base", "--is-ancestor", pr.targetSha, sha]);
  } catch {
    throw new Error("merged commit or ancestry unavailable; synchronize the target branch before retrying");
  }
  receipt.status = "pending_checks";
  receipt.checks = await gh.checkRequired(meta.repo, pr.number);
  receipt.status = "pending_verification";
  return { sha, tree: receipt.tree, receipt, target: pr.targetSha };
}
