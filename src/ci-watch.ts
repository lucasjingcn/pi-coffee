import type { ForgeClient } from "./forge.js";
import type { SessionMeta } from "./manager.js";
import { checkedPr } from "./remote-delivery.js";

export interface CiWatch {
  head: string;
  state: "watching" | "pending" | "failed" | "passed" | "unavailable" | "stale" | "closed" | "no_required_checks";
  changedAt: number;
  changes: number;
  noticeId?: string;
}

// A notification never substitutes for the independent checks at merge time.
export async function observeCi(forge: ForgeClient, meta: SessionMeta): Promise<CiWatch["state"]> {
  const { pr, verification: proof, ci } = meta;
  if (!pr || !proof || !ci || proof.id !== pr.verificationId || proof.workerSha !== ci.head || pr.head !== ci.head) return "stale";
  const view = () => checkedPr(forge, meta.repo, pr, meta.branch, proof);
  try {
    if ((await view()).state !== "OPEN") return "closed";
    let result: CiWatch["state"];
    try { result = (await forge.checkRequired(meta.repo, pr.number)).length ? "passed" : "no_required_checks"; }
    catch (err) {
      const message = String(err);
      result = /:(failure|error|cancelled|timed_out)\b|checks failed explicitly/i.test(message) ? "failed"
        : /:pending\b|Actions checks pending:|no commit status reported yet|checks still pending/i.test(message) ? "pending" : "unavailable";
    }
    return (await view()).state === "OPEN" ? result : "closed";
  } catch (error) {
    return /does not match|repository changed/.test(String(error)) ? "stale" : "unavailable";
  }
}
