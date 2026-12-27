# Joint delivery and historical evidence

Use this workflow when several independent implementation workstreams share one final acceptance decision. Ordinary single-worker flows can omit both identifiers and continue to use `pi_merge` and `pi_finish`.

## Example with three workers

The examples use the JavaScript MCP SDK with a connected `client`. Substitute the checkout and commands for your project. The example contract assumes three independent scripts and a cross-component test already exist. Real spawns can use model credits. The local regression in `tests/batch.test.mjs` uses no model and exercises the same Git and verification paths.

```js
async function call(name, args) {
  const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 660000 })
  if (result.isError) throw new Error(result.content[0].text)
  return JSON.parse(result.content[0].text)
}

const repo = "/path/to/checkout"
const workers = []
for (const work_item of ["api", "ui", "contract"]) {
  workers.push(await call("pi_spawn", {
    repo, scope_key: workers[0]?.scope_key,
    spec: {
      purpose: "implementation", demand_id: "units-17", work_item,
      goal: "Use seconds consistently in " + work_item,
      scope: [work_item],
      requirements: [{ id: "seconds", text: "Represent durations in seconds" }]
    },
    acceptance_command: "npm run test:" + work_item
  }))
}
const session_ids = workers.map(w => w.id)
const control_keys = Object.fromEntries(workers.map(w => [w.id, w.control_key]))
```

Keep keys private. Use the same scope, demand and work item for a replacement attempt. A resumed session keeps its ID. Identifiers must start with an ASCII letter or digit and may contain letters, digits, dots, underscores and hyphens, up to 96 characters. The Git common directory and coordination scope partition identical demand names.

Wait for settled workers, inspect each complete diff, commit changes, run `pi_verify` and record each required `pi_review`. Resolve failures before proceeding. Include all implementation attempts in the batch except previously abandoned ones. Those attempts still contribute to the demand cost. Avoid opening individual PRs for batch members.

```js
const handoff = await call("pi_batch", {
  action: "handoff", control_keys,
  members: workers.map(w => ({
    session_id: w.id, adoption: "full", reason: "Reviewed the complete seconds conversion"
  })),
  acceptance_command: "npm run test:units-end-to-end",
  requirements: [{ id: "together", text: "UI and API agree on a 60 second example" }]
})
const batch = (action, args = {}) => call("pi_batch", {
  action, batch_id: handoff.id, control_keys, ...args
})
const { verification: v } = await batch("verify")
if (!v.passed) throw new Error(v.failure)
const verification_id = v.id
const evidence = await call("pi_evidence", {
  session_id: session_ids[0], control_key: workers[0].control_key,
  verification_id, action: "verify"
})
if (!evidence.ok) throw new Error("Inspect the evidence bundle before proceeding")
```

Inspect the manifest with `pi_evidence(action=get)`, the logs and the complete combined diff from `handoff.targetSha` to `v.commit`. Inspect every verdict in `v.requirements`. Member IDs use the form `s1/seconds`. Provide one reason per file in `v.existingValidationChanges`. The following example assumes no existing validation files changed. Replace the example judgments with your own observations.

```js
await batch("review", {
  verification_id,
  review: {
    requirements: [
      { id: "together", met: true, evidence: "The 60 second fixture rendered one minute" },
      { id: workers[0].id + "/seconds", met: true, evidence: "API returns 60" },
      { id: workers[1].id + "/seconds", met: true, evidence: "UI consumes seconds without scaling" },
      { id: workers[2].id + "/seconds", met: true, evidence: "Contract fixture asserts 60 seconds" }
    ],
    test_changes: []
  }
})
```

Choose **one** authorized route.

* Local delivery uses `await batch("merge", { verification_id })`. The clean checked-out target must still be at the frozen base. The coordinator stops members and fast-forwards to the exact joint commit.
* For GitHub or native Gitea, use the returned `candidate_ref` and `v.commit` as the PR source in your existing authorized workflow. The batch tool never pushes. After CI and merge, synchronize the checked-out local target and call `await batch("confirm", { verification_id, merged_sha, pr_number })`. The PR must match the repository, head, base, number and merge SHA. Required checks must pass. Once a PR is observed, retries have to supply that PR and landing.
* For an independently combined local or other-host commit, use `await batch("confirm", { verification_id, merged_sha })`. This proves local Git ancestry and tree equality only. Verify any required external CI separately. A squash with a different commit ID can match. Extra edits or a missing object cannot earn credit.

Read `await batch("status")` after a timeout. A matching repeat returns the same receipt. A completed batch closes its members as `handed_off`. No further `pi_finish` is needed. Request `await call("pi_report", { session_ids })` with **all attempts**. Partial selections suppress demand delivery credit. Look for one delivery, three credited contributions and one joint verification ID. Workstream success rates remain separate.

## Decisions, recovery and limits

| Decision | What the coordinator verifies |
| --- | --- |
| `full` | Merges the worker commit and compares every changed path to the individual verified candidate. |
| `partial` | Supply `paths` as a nonempty strict subset of changed paths. The joint version must match those bytes exactly. All original requirements, checks and protected acceptance files still apply. |
| `not_adopted` | Records the reason and worker SHA without merging or crediting its work. |
| `pending` | Freezes the unresolved attribution. Verification remains blocked. |

Every decision requires a reason. Use 2–15 settled workers from one checkout and scope. The joint validator chain accepts up to 16 steps including the final required command. Preserve timeouts and environment settings on member validators. Overlapping paths and line-level cherry-picks need separate rework. Only full adoption can satisfy a dependency on an individual member. Manual GC preserves partial or omitted worktrees. Existing final-retention policy can eventually remove clean worktrees while preserving unmerged branches.

Use `await batch("cancel")` for an undelivered batch before changing the contract or workers. Rebuild from fresh verified candidates if a source, base, contract or review changed. Restart preserves receipts and invalidates unmerged permits. Cancel stale handoffs with the original keys, resume eligible sessions or create replacements, verify and review again. If the branch already moved, inspect the actual landing before making another change. A mismatched external tree stays unconfirmed. A failed or pending observation never proves delivery. Keep original receipts and branch history during reconciliation.

For a single-worker merge queue PR, refresh the PR body via `pi_pr` whenever verification changes. After merge, sync the local target and retry `pi_finish`. If the final tree differs, use `pi_verify` with `landed: true`, review the new ID, then finish. A landed verification cannot authorize a new merge.

## History, pricing and rollback

* `proof.status` describes the session record. `retained` means the original proof fields remain. `expired` means GC retained a summary. `missing` and `failed` indicate absent or failed proof. `unknown` covers legacy slim records. Check actual evidence files with `pi_evidence` because their retention is independent. Never reuse historical summaries as merge permits.
* A zero charge with token activity is unpriced until supported by a provider or manual reference. For a finished, stopped worker call `pi_record_cost` with `{kind:"worker",id:"invoice-line-17",amount:0,currency:"USD",source:"provider",reference:"credit-17",session_ids:[session_ids[0]],control_keys}` only if the invoice supports it. One final price replaces the reported value. Identical retries are safe. Record orchestrator costs separately. Shared costs outside the selected scope remain unapportioned. Use known subtotals and missing IDs when totals are unavailable.
* Before upgrading, drain workers, stop the writer and back up the **entire** data directory plus repository refs and worktrees. Restore into an isolated copy to test. Legacy v1 and v2 snapshots load without a backfill. New records use additive v2 fields with v1 proof and batch records. Do not let older daemons rewrite a newer snapshot. They may reject `handed_off` or discard new records.
* For rollback stop the new writer, retain its data and Git state separately, restore the pre-upgrade copy under the previous version, verify counts and ownership, then resume. Reconcile any intervening commits and invoices manually before retrying writes. The rolling `state.json.bak` can recover a corrupt primary but cannot replace an upgrade backup.
