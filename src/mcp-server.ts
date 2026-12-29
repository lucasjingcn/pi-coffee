import { tokenUsage } from "./scheduler.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createHash, randomBytes } from "node:crypto";
import { nextAction } from "./automation.js";
import { scheduleSchema, templates } from "./scheduler.js";
import { batchInput } from "./batch.js";
import { workerPricing } from "./cost-evidence.js";
import { proofState } from "./history-proof.js";
import { z } from "zod";
import type { Coordinator, SessionMeta } from "./manager.js";
import type { DelegationSpec } from "./types.js";
import { WORKSTREAM_PURPOSES } from "./types.js";
import { validateReviewSpec } from "./candidate-review.js";
import { checkCodeVersion, daemonCodeDir, recordCodeVersion, type CodeVersionRecord } from "./code-version.js";
import { MCP_INSTRUCTIONS, PLAYBOOK } from "./playbook.js";
import { PI_COFFEE_VERSION } from "./version.js";

function json(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] };
}

function errorJson(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }], isError: true };
}

/** Two-strikes: initial task + one correction. The next instruction is blocked by default. */
const MAX_DELEGATED_ATTEMPTS = 2;

/** Task classifications Codex must assign; judgment types must not be delegated. */
const TASK_TYPES = ["mechanical", "feature", "refactor", "debug", "design", "security"] as const;
const JUDGMENT_TYPES = new Set(["design", "security"]);

/** Trim a session snapshot to the fields Codex actually needs over MCP. */
function compactMeta(m: SessionMeta) {
  return {
    id: m.id,
    name: m.name,
    status: m.status,
    token_usage: m.tokens && tokenUsage(m.tokens), resources: m.resources,
    schedule: m.schedule, retry_count: m.retryCount, budget_stop: m.budgetStop,
    failure_class: m.failureClass, ci: m.ci, next_action: nextAction(m),
    branch: m.branch,
    worktree: m.worktree,
    model: m.model,
    provider: m.provider,
    thinking: m.thinking,
    cost: workerPricing(m).amount,
    cost_source: workerPricing(m).source,
    proof_status: proofState(m).status,
    context: m.context,
    turns: m.turns ?? 0,
    statsAt: m.statsAt ?? null,
    instructions_sent: m.instructionsSent ?? 0,
    outcome: m.outcome ?? "unrecorded",
    control_required: m.controlKeyHash !== undefined,
    demand_id: m.spec?.demand_id, work_item: m.spec?.work_item,
    purpose: m.spec?.purpose ?? "unspecified",
    tests_owned_by_codex: m.testsOwnedByCodex ?? null,
    output_tokens: m.tokens?.output ?? 0,
    lastEntryId: m.lastEntryId,
    lastText: m.lastText,
    extension: m.extension ?? false,
    reclaimed: m.reclaimed ?? null,
    acceptance: m.acceptance ?? null,
    history_proof: m.historyProof ?? null,
    verification: m.verification ?? null,
    reviewAcceptance: m.reviewAcceptance ?? null,
    candidateReview: m.candidateReview ?? null,
    integration: m.integration ?? null,
    blockedBy: m.blockedBy ?? [],
    sandbox: m.sandbox ?? null,
    runner: m.runner ?? null,
    pr: m.pr ?? null,
    spec: m.spec ?? null,
    pendingQuestions: m.pendingQuestions.map((q) => ({
      id: q.id,
      method: q.method,
      title: q.title,
      message: q.message,
      options: q.options,
    })),
    error: m.error,
    handoff: m.handoff,
    shutdown_unconfirmed: m.shutdownUnconfirmed ?? false,
    recovery: m.handoff ? { worktree: m.worktree, branch: m.branch, report_available: !!m.lastText } : undefined,
  };
}

type Detail = "summary" | "full";

/** Routine polling keeps actionable state without replaying contracts and transcripts. */
export function summaryMeta(m: SessionMeta) {
  return {
    id: m.id,
    name: m.name,
    status: m.status,
    token_usage: m.tokens && tokenUsage(m.tokens), resources: m.resources,
    schedule: m.schedule, retry_count: m.retryCount, budget_stop: m.budgetStop,
    failure_class: m.failureClass, ci: m.ci, next_action: nextAction(m),
    demand_id: m.spec?.demand_id, work_item: m.spec?.work_item,
    purpose: m.spec?.purpose ?? "unspecified",
    outcome: m.outcome ?? "unrecorded",
    control_required: m.controlKeyHash !== undefined,
    turns: m.turns ?? 0,
    statsAt: m.statsAt ?? null,
    cost: workerPricing(m).amount,
    cost_source: workerPricing(m).source,
    proof_status: proofState(m).status,
    output_tokens: m.tokens?.output ?? 0,
    instructions_sent: m.instructionsSent ?? 0,
    verified: m.verification?.passed ?? false,
    review_accepted: m.reviewAcceptance !== undefined,
    candidate_reviewed: !!m.candidateReview && m.candidateReview.verificationId === m.verification?.id,
    candidate_review_required: proofState(m).reviewRequired,
    remote_delivery: m.pr?.receipt?.status,
    integrated: m.integration !== undefined,
    pendingQuestions: m.pendingQuestions,
    error: m.error,
    handoff: m.handoff,
    shutdown_unconfirmed: m.shutdownUnconfirmed ?? false,
    recovery: m.handoff ? { worktree: m.worktree, branch: m.branch, report_available: !!m.lastText } : undefined,
  };
}

function sessionView(m: SessionMeta, detail: Detail) {
  return detail === "full" ? compactMeta(m) : summaryMeta(m);
}

/**
 * Drain state for status views. Optional because lightweight test doubles register
 * the server without a drain implementation; the daemon always provides it.
 */
function drainView(coord: Coordinator): ReturnType<Coordinator["drainStatus"]> | undefined {
  const read = (coord as Partial<Pick<Coordinator, "drainStatus">>).drainStatus;
  return typeof read === "function" ? read.call(coord) : undefined;
}

function auditBoard(m: SessionMeta): string {
  return m.scopeKeyHash ? `${m.scopeKeyHash}:pi-coffee` : "pi-coffee";
}

/** Full cost evidence belongs to pi_metrics; the scoreboard needs only coverage. */
export function summaryReport(report: Record<string, unknown>, detail: Detail = "summary") {
  if (detail === "full") return report;
  const evidence = report.cost_evidence as Record<string, unknown> | undefined;
  if (!evidence) return report;
  const worker = evidence.worker as Record<string, unknown> | undefined;
  const orchestrator = evidence.orchestrator as Record<string, unknown> | undefined;
  const combined = evidence.combined as Record<string, unknown> | undefined;
  return {
    ...report,
    cost_evidence: {
      selected_session_ids: evidence.selected_session_ids,
      unknown_session_ids: evidence.unknown_session_ids,
      worker: worker && {
        currency: worker.currency,
        total: worker.total,
        known_subtotal: worker.known_subtotal,
        sources: worker.sources,
        complete: worker.complete,
        missing_session_ids: worker.missing_session_ids,
      },
      orchestrator: orchestrator && {
        currency: orchestrator.currency,
        total: orchestrator.total,
        complete: orchestrator.complete,
        missing_session_ids: orchestrator.missing_session_ids,
      },
      combined: combined && {
        currency: combined.currency,
        total: combined.total,
        complete: combined.complete,
        reasons: combined.reasons,
      },
    },
  };
}

/** Deterministic MCP tool order; buildServer fails if registration drifts from it. */
export const MCP_TOOL_ORDER = [
  "pi_spawn", "pi_send", "pi_wait", "pi_recover_control", "pi_stop", "pi_resume", "pi_finish",
  "pi_status", "pi_metrics", "pi_record_cost", "pi_tail", "pi_diff", "pi_list", "pi_report",
  "pi_commit", "pi_verify", "pi_evidence", "pi_review", "pi_batch", "pi_merge", "pi_pr", "pi_push", "pi_exec",
  "pi_answer", "pi_gc", "pi_claim", "pi_release", "pi_locks", "pi_message", "pi_inbox",
  "pi_board_post", "pi_drain", "pi_board_read", "pi_queue", "pi_audit",
] as const;

/** Fail fast when a tool is added/removed/reordered without updating MCP_TOOL_ORDER. */
function assertToolOrder(server: McpServer): void {
  const registry = (server as unknown as { _registeredTools?: Record<string, unknown> })._registeredTools;
  if (!registry) return; // SDK internals changed; the docs-consistency test still enforces the order.
  const actual = Object.keys(registry);
  const expected = [...MCP_TOOL_ORDER];
  if (actual.length !== expected.length || actual.some((name, index) => name !== expected[index])) {
    throw new Error(`MCP tool registration order drifted from MCP_TOOL_ORDER: ${actual.join(", ")}`);
  }
}

export function buildServer(coord: Coordinator, codeVersion?: CodeVersionRecord): McpServer {
  // The daemon passes the value it recorded at startup; direct callers (tests)
  // record now so pi_status still has a baseline to compare against disk.
  const codeDir = codeVersion ? codeVersion.dir : daemonCodeDir();
  const codeVersionRecord = codeVersion ?? recordCodeVersion(codeDir);
  const server = new McpServer(
    { name: "pi-coffee", version: PI_COFFEE_VERSION },
    { instructions: MCP_INSTRUCTIONS },
  );

  server.registerPrompt(
    "orchestrate",
    {
      title: "pi-coffee orchestrator playbook",
      description:
        "Load the full playbook for acting as the general manager over pi worker sessions (delegation, review, integration).",
    },
    () => ({
      messages: [{ role: "user" as const, content: { type: "text" as const, text: PLAYBOOK } }],
    }),
  );

  // -------------------------------------------------------------------------
  // Delegation lifecycle
  // -------------------------------------------------------------------------

  server.registerTool(
    "pi_spawn",
    {
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      title: "Spawn a pi worker session",
      description:
        "Create an isolated git worktree + branch and start a long-lived pi coding session in it. Returns a one-time control_key; retain it in this chat for later worker writes. It is never shown by list/status/report.",
      inputSchema: {
        automation: z.boolean().optional().describe("Use task-aware defaults and queue on contention. Defaults to daemon policy. Explicit schedules always enqueue."),
        retry_authorized: z.boolean().optional().describe("Allow one extra model call for safe transient recovery only when authorized. Defaults to false."),
        schedule: scheduleSchema.optional().describe("Opt into persistent, scoped dispatch. Waits for blocked_by, capacity and exclusive resources. Retry disabled by default."),
        template: z.enum(["node", "go", "python"]).optional().describe("Fixed acceptance command. Preview with pi_queue templates."),
        blocked_by: z.array(z.string().min(1)).max(32).optional().describe("Session ids that must integrate before startup (wait with automation or schedule)"),
        task: z.string().optional().describe("Short task label (used in the session/branch name)"),
        repo: z.string().optional().describe("Repository path (defaults to daemon config)"),
        name: z.string().optional(),
        baseRef: z.string().optional().describe("Base ref/commit to branch from (default HEAD)"),
        branch: z.string().optional(),
        model: z.string().optional(),
        provider: z.string().optional(),
        thinking: z
          .enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"])
          .optional()
          .describe("pi thinking level for this worker (default: PI_COFFEE_THINKING, xhigh). Lower it for purely mechanical work."),
        prompt: z.string().optional().describe("Optional first instruction to send immediately"),
        scope_key: z.string().min(1).optional().describe("Pass a prior pi_spawn scope_key to let this chat's workers coordinate with one another"),
        spec: z
          .object({
            demand_id: z.string().optional().describe("Stable demand in this repository and shared scope. Requires work_item."),
            work_item: z.string().optional().describe("Reuse this ID for subsequent attempts at the same part of a demand."),
            goal: z.string().describe("One unambiguous sentence: what must be true when done"),
            scope: z.array(z.string()).describe("Worktree-relative paths the worker may touch"),
            non_goals: z.array(z.string()).optional(),
            contracts: z.array(z.string()).optional(),
            constraints: z.array(z.string()).optional(),
            task_type: z.enum(TASK_TYPES).optional(),
            purpose: z.enum(WORKSTREAM_PURPOSES).optional().describe("Assigned work: implementation, read-only review, or investigation. Missing purpose is reported as unspecified, never inferred."),
            requirements: z.array(z.object({id: z.string().trim().min(1), text: z.string().min(1)})).optional()
              .describe("Coordinator-authored hard requirements with unique IDs; each needs met=true and evidence in pi_review before merge."),
            validation_paths: z.array(z.string()).optional()
              .describe("Additional worktree-relative validation files/directories; edits to existing definitions need per-file pi_review approval."),
            isolation: z.enum(["worktree", "docker"]).optional()
              .describe("Requested execution backend; the daemon policy must allow it or the spawn is refused"),
            runner: z.object({
              kind: z.enum(["pi", "acp"]),
              command: z.array(z.string().min(1)).min(1).max(32).optional().describe("ACP agent argv; defaults to PI_COFFEE_ACP_COMMAND"),
              env: z.record(z.string(), z.string()).optional().describe("Non-secret environment for the runner"),
            }).optional().describe("Worker runner; defaults to PI_COFFEE_RUNNER (pi)"),
            validators: z.array(z.object({
              id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/).describe("Unique id; also the evidence folder name"),
              command: z.string().min(1).max(8192),
              required: z.boolean().optional().describe("Default true: a failure blocks integration"),
              timeoutMs: z.number().int().min(1000).max(1_800_000).optional(),
              artifacts: z.array(z.string()).max(32).optional().describe("Worktree-relative glob patterns copied into the evidence bundle"),
              env: z.record(z.string(), z.string()).optional().describe("Non-secret environment values for this validator only"),
            })).max(16).optional()
              .describe("Ordered verification chain run in the merged candidate. When present, omit acceptance_command."),
          })
          .optional()
          .describe("Structured task contract. Required: goal, scope. Rendered into the worker prompt."),
        spec_override: z
          .boolean()
          .optional()
          .describe("Force delegating a design/security task (requires spec_override_reason)"),
        spec_override_reason: z.string().optional(),
        acceptance_files: z
          .array(z.object({ path: z.string().describe("Worktree-relative path"), content: z.string() }))
          .optional()
          .describe(
            "Coordinator-authored acceptance files written before startup. Advisory locks plus content hashes protect integration; this is not an OS sandbox.",
          ),
        acceptance_command: z.string().optional().describe("Fixed acceptance command executed by pi_verify against the merged candidate; required for verification/integration unless spec.validators is provided"),
      },
    },
    async (args) => {
      const spec = args.spec as DelegationSpec | undefined;
      validateReviewSpec(spec);

      // Spec linter: a structured spec must carry goal + scope, and a delegation
      // must carry either a spec or a prompt.
      if (spec) {
        const missing: string[] = [];
        if (!spec.goal || !spec.goal.trim()) missing.push("goal");
        if (!spec.scope || spec.scope.length === 0) missing.push("scope");
        if (missing.length) {
          return errorJson({
            error: "incomplete task spec",
            missing,
            required: { goal: "one unambiguous sentence", scope: ["worktree-relative paths the worker may touch"] },
            example: {
              goal: "Add input validation to createUser so empty email is rejected with 400",
              scope: ["src/users/create.ts", "tests/users/create.test.ts"],
              non_goals: ["do not change the HTTP router"],
              contracts: ["createUser(input): Promise<User>", "throws ValidationError on bad input"],
              constraints: ["no new dependencies"],
              task_type: "feature",
            },
          });
        }
      }
      if (!spec && !args.prompt) {
        return errorJson({
          error: "provide a task spec or a prompt",
          hint: "Prefer spec{goal,scope,acceptance_files,...}; a bare prompt is the simplified path for trivial work.",
        });
      }

      const controlKey = randomBytes(32).toString("base64url");
      const scopeKey = args.scope_key ?? controlKey;
      const scopeHash = createHash("sha256").update(scopeKey).digest("hex");

      // Judgment work stays with Codex unless explicitly overridden with a reason.
      const taskType = spec?.task_type;
      if (taskType && JUDGMENT_TYPES.has(taskType) && !args.spec_override) {
        return errorJson({
          blocked: true,
          rule: "no-delegate-judgment",
          task_type: taskType,
          reason: `${taskType} work is judgment work and must not be delegated.`,
          do_this_instead: [
            "Do it yourself (preferred).",
            "If it truly must be delegated, pass spec_override:true with spec_override_reason.",
          ],
        });
      }
      if (taskType && JUDGMENT_TYPES.has(taskType) && args.spec_override) {
        coord.boardPost(
          `${scopeHash}:pi-coffee`,
          "judgment-override",
          `${args.task ?? spec?.goal}: ${args.spec_override_reason ?? "(no reason given)"}`,
          "codex",
        );
      }

      const warnings: string[] = [];
      if (!spec?.purpose) {
        warnings.push("no spec.purpose provided: this workstream will be reported as unspecified, not implementation");
      }
      if (!args.acceptance_files?.length) {
        warnings.push("no acceptance_files provided: test-first delegation is strongly recommended");
      }
      const activeWorkers = coord.activeWorkers();
      if (activeWorkers >= coord.config.parallelWarnThreshold) {
        warnings.push(
          `high parallelism: ${activeWorkers} workers already active (guideline <= ${coord.config.parallelWarnThreshold}). Integrate/merge before spawning more; over-parallelizing raises integration cost and lowers review quality.`,
        );
      }

      if (args.template && (args.acceptance_command !== undefined || spec?.validators?.length))
        return errorJson({ error: "template cannot replace acceptance_command or validators" });
      const request = {
        schedule: args.schedule,
        task: args.task,
        repo: args.repo,
        name: args.name,
        baseRef: args.baseRef,
        branch: args.branch,
        model: args.model,
        provider: args.provider,
        thinking: args.thinking,
        prompt: args.prompt,
        spec,
        blocked_by: args.blocked_by,
        acceptanceFiles: args.acceptance_files,
        acceptanceCommand: args.template ? templates[args.template] : args.acceptance_command,
        controlKeyHash: createHash("sha256").update(controlKey).digest("hex"),
        scopeKeyHash: scopeHash,
        controlKey,
        scopeKey,
      };
      const automatic = args.automation ?? coord.config.automation;
      if (!automatic && args.retry_authorized) return errorJson({error:"retry_authorized requires automation"});
      const result = automatic ? await coord.autoDispatch(request, !!args.retry_authorized) : undefined;
      const queued = result?.queued ?? (!automatic && args.schedule ? await coord.enqueue(request) : undefined);
      if (queued) return json({ ...queued, plan: result?.plan, next_action: "poll_queue",
        control_key: controlKey, scope_key: scopeKey, warnings });
      const meta = result?.meta ?? await coord.spawn(request);

      const out: Record<string, unknown> = { ...compactMeta(meta), plan: result?.plan, control_key: controlKey, scope_key: scopeKey };
      if (warnings.length) out.warnings = warnings;

      // Advisory: small, single-file, no-acceptance work usually costs more to delegate than to do.
      const scopeLen = spec?.scope?.length ?? 0;
      if (scopeLen <= 1 && !args.acceptance_files?.length && (args.prompt?.length ?? 0) < 400) {
        out.hint =
          "This looks small/localized. Delegation overhead (spec + acceptance + review + verify) may exceed the work you offloaded - next time consider doing small fixes yourself.";
      }
      return json(out);
    },
  );

  server.registerTool(
    "pi_send",
    {
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      title: "Send an instruction to a pi worker",
      description:
        "Deliver a message to a running worker. mode=prompt starts a turn (auto-queued as follow-up if busy); mode=steer interrupts after the current tool batch; mode=followup waits until the worker is otherwise done. TWO-STRIKES GATE: after 2 instructions to the same session, further sends are blocked unless override:true — take the work over yourself instead.",
      inputSchema: {
        session_id: z.string(),
        control_key: z.string().optional(),
        message: z.string(),
        mode: z.enum(["prompt", "steer", "followup"]).optional(),
        model: z.string().optional().describe("Override the worker model for this instruction"),
        provider: z.string().optional(),
        override: z
          .boolean()
          .optional()
          .describe("Force a third+ instruction despite the two-strikes gate (requires override_reason)"),
        override_reason: z.string().optional().describe("Why another delegated attempt is justified"),
      },
    },
    async ({ session_id, control_key, message, mode, model, provider, override, override_reason }) => {
      coord.assertControl(session_id, control_key);
      const snap = coord.snapshot(session_id);
      const sent = snap.instructionsSent ?? 0;

      if (sent >= MAX_DELEGATED_ATTEMPTS && !override) {
        return errorJson({
          blocked: true,
          rule: "two-strikes",
          instructions_sent: sent,
          reason: `${sent} instructions already sent to ${session_id} without meeting the acceptance criteria.`,
          do_this_instead: [
            "Do the work yourself (preferred).",
            "If it is genuinely too large, spawn ONE worker with an explicit stronger model" +
              (coord.config.strongModel
                ? ` ("${coord.config.strongModel}")`
                : " (pass a model id you trust to pi_spawn)") +
              " and the concrete failures and evidence, then verify hard.",
            "To insist on another delegated correction anyway, call pi_send with override:true and override_reason.",
          ],
        });
      }

      if (sent >= MAX_DELEGATED_ATTEMPTS && override) {
        coord.boardPost(
          auditBoard(snap),
          "delegation-override",
          `${session_id}: ${override_reason ?? "(no reason given)"}`,
          "codex",
        );
      }

      // Model routing: the worker stays on its spawn model unless Codex explicitly
      // passes `model`. Automatic escalation is DISABLED (owner decision): never
      // silently switch to a costlier model.
      const useModel = model ?? undefined;
      await coord.send(session_id, message, mode ?? "prompt", true, { provider, model: useModel });

      return json({
        ok: true,
        session_id,
        mode: mode ?? "prompt",
        instructions_sent: sent + 1,
        overridden: sent >= MAX_DELEGATED_ATTEMPTS,
        escalated_to: null,
      });
    },
  );

  server.registerTool(
    "pi_wait",
    {
      annotations: { readOnlyHint: true },
      title: "Wait for workers",
      description:
        "Block until all listed sessions settle (until=settled), any worker asks a question (until=question), watched checks change (until=ci), or a new daemon handoff notice requires attention. Returns concise snapshots by default. " +
        "The default wait window is 30000ms; expiry does not stop workers or mean task failure. Keep the wait below the outer script/client/transport deadline with headroom. " +
        "With a 60s outer deadline, use 30000ms and only one blocking wait per codemode script; re-poll in a new codemode call. " +
        "Longer waits (up to 120000ms) require sufficient outer deadline headroom. Use pi_status/pi_list for non-blocking snapshots.",
      inputSchema: {
        session_ids: z.array(z.string()).min(1),
        until: z.enum(["settled", "question", "ci"]).optional(),
        timeout_ms: z.number().int().min(0).max(120_000).optional()
          .describe("Wait window in milliseconds (default 30000; 0 does not wait). Keep below the outer script/client/transport deadline with headroom; use longer windows only when the client supports them."),
        detail: z.enum(["summary", "full"]).optional(),
        after_notice_ids: z.array(z.string()).optional().describe("Previously consumed handoff IDs and ci.noticeId values; new notices wake this wait even if workers are still working"),
      },
    },
    async ({ session_ids, until, timeout_ms, detail, after_notice_ids }) => {
      const res = await coord.wait(session_ids, until ?? "settled", Math.min(timeout_ms ?? 30_000, 120_000), after_notice_ids);
      return json({
        timedOut: res.timedOut,
        sessions: res.sessions.map((m) => sessionView(m, detail ?? "summary")),
        ...(res.timedOut ? {
          wait_hint: "Wait window expired; this does not stop workers or indicate task failure. Inspect returned statuses and handoff notices, then continue waiting for active workers in a new call. Do not stop or re-spawn workers solely because this wait expired.",
        } : {}),
      });
    },
  );

  server.registerTool("pi_recover_control", {
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    title: "Recover this scope's worker control",
    description: "Explicitly recover a persisted worker control key using this chat's scope_key. Does not expose other scopes or legacy credentials; if both keys were lost, use the protected local worker-control CLI. Never display recovered keys to users.",
    inputSchema: { session_id: z.string(), scope_key: z.string().min(1) },
  }, async ({ session_id, scope_key }) => {
    const keys = await coord.recoverControl(session_id, scope_key);
    return json({ session_id, control_key: keys.controlKey, scope_key: keys.scopeKey });
  });

  server.registerTool(
    "pi_stop",
    {
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
      title: "Stop a worker",
      description: "Stop an unfinished worker early, optionally recording an outcome and removing its git worktree/branch. pi_finish already stops completed workstreams.",
      inputSchema: {
        session_id: z.string(),
        control_key: z.string().optional(),
        remove_worktree: z.boolean().optional(),
        preserve_worktree: z.boolean().optional().describe("Preserve files and checkout even when automatic cleanup is enabled"),
        delete_branch: z.boolean().optional().describe("Also delete the worker branch (default false: keep it)"),
        outcome: z
          .enum(["success_first", "success_second", "taken_over", "abandoned"])
          .optional()
          .describe("Final disposition for the delegation scoreboard"),
        note: z.string().optional(),
      },
    },
    async ({ session_id, control_key, remove_worktree, preserve_worktree, delete_branch, outcome, note }) => {
      coord.assertControl(session_id, control_key);
      const stopOpts = {
        removeWorktree: remove_worktree ?? false,
        deleteBranch: delete_branch,
        preserveWorktree: preserve_worktree,
      };
      // setOutcome stops the worker itself, so the caller's worktree options have
      // to travel with it.
      if (outcome) await coord.setOutcome(session_id, outcome, note, stopOpts);
      else await coord.stop(session_id, stopOpts);
      return json({ ok: true, session_id, outcome: outcome ?? coord.snapshot(session_id).outcome ?? "unrecorded" });
    },
  );

  server.registerTool(
    "pi_resume",
    {
      title: "Resume a stopped worker on its own transcript",
      description:
        "Restart a stopped, unfinished worker with the conversation it already has instead of re-dispatching. Keeps its worktree, branch, spec, acceptance record, control key and its provider/model/thinking; clears stale verification/review evidence. Refuses when the session already has an outcome, when its evidence was reclaimed, when a shutdown is unconfirmed, or when its transcript, agent directory or worktree is gone. The contract is already in the transcript and is not re-sent: pass prompt only for an explicit nudge.",
      annotations: { readOnlyHint: false, idempotentHint: false },
      inputSchema: {
        session_id: z.string(),
        control_key: z.string().optional(),
        prompt: z.string().optional().describe("Optional instruction to send once the worker is back up"),
        provider: z.string().optional(),
        model: z.string().optional().describe("Override the model (default: the session's own model, then the daemon default)"),
        thinking: z
          .enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"])
          .optional()
          .describe("pi thinking level for the resumed worker (default: the session's own level, then PI_COFFEE_THINKING)"),
      },
    },
    async ({ session_id, control_key, prompt, provider, model, thinking }) => {
      coord.assertControl(session_id, control_key);
      const meta = await coord.resume(session_id, { prompt, provider, model, thinking });
      return json({
        ok: true,
        ...compactMeta(meta),
        note: "continued the existing transcript; earlier verification and review evidence was cleared",
      });
    },
  );

  server.registerTool(
    "pi_finish",
    {
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      title: "Close a workstream with an outcome",
      description:
        "Record the final disposition and stop the worker. Implementation success/takeover requires verification and integration; read-only review/investigation success requires a settled worker report, no worktree changes, and an acceptance note. Archived unfinished sessions may only be marked abandoned.",
      inputSchema: {
        session_id: z.string(),
        control_key: z.string().optional(),
        outcome: z.enum(["success_first", "success_second", "taken_over", "abandoned"]),
        note: z.string().optional(),
        tests_owned_by_codex: z
          .boolean()
          .optional()
          .describe("True if the acceptance test was authored from the spec and owned by you, not the worker"),
      },
    },
    async ({ session_id, control_key, outcome, note, tests_owned_by_codex }) => {
      coord.assertControl(session_id, control_key);
      await coord.setOutcome(session_id, outcome, note);
      if (tests_owned_by_codex !== undefined) coord.setTestsOwned(session_id, tests_owned_by_codex);
      return json({
        ok: true,
        session_id,
        outcome,
        tests_owned_by_codex: tests_owned_by_codex ?? null,
        instructions_sent: coord.snapshot(session_id).instructionsSent ?? 0,
      });
    },
  );

  // -------------------------------------------------------------------------
  // Inspection
  // -------------------------------------------------------------------------

  server.registerTool(
    "pi_status",
    {
      annotations: { readOnlyHint: true },
      title: "Worker status",
      description: "Get concise status and pending questions for one or all sessions. Use detail=full for contracts, transcript excerpt, verification and integration records; pi_metrics provides full cost evidence. The top-level code field flags a daemon still running stale dist code; each session carries statsAt (last successful turns/tokens refresh, null=never).",
      inputSchema: { session_id: z.string().optional(), detail: z.enum(["summary", "full"]).optional() },
    },
    async ({ session_id, detail }) => {
      const view = detail ?? "summary";
      const code = checkCodeVersion(codeDir, codeVersionRecord);
      const drain = drainView(coord);
      const draining = drain ? { draining: drain.draining, drain_active: drain.active } : {};
      if (session_id) return json({ ...sessionView(coord.snapshot(session_id), view), code, ...draining });
      return json({ sessions: coord.list().map((m) => sessionView(m, view)), code,
        ...draining,
        ...(drain ? { drain } : {}),
        ...(view === "full" ? { metrics: await coord.metrics() } : {}) });
    },
  );

  server.registerTool(
    "pi_metrics",
    {
      title: "Output-discipline metrics",
      description:
        "Report cost evidence for active and historical workers, including failures. Unknown costs remain unknown. Orchestrator costs need explicit source records; output volume is not savings evidence.",
      annotations: { readOnlyHint: true },
      inputSchema: { session_ids: z.array(z.string()).min(1).optional() },
    },
    async ({ session_ids }) => json(await coord.metrics(session_ids)),
  );

  server.registerTool("pi_record_cost", {
    title: "Record orchestrator or final worker cost evidence",
    description: "Register a sourced orchestrator cost, or kind=worker for a final USD price on one finished session. Use a stable record id; identical repeats are idempotent and conflicting repeats fail. Never invent missing usage or savings.",
    annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: true },
    inputSchema: { kind: z.enum(["orchestrator","worker"]).optional(), id: z.string().min(1), amount: z.number().finite().nonnegative(), currency: z.string().regex(/^[A-Z]{3}$/),
      source: z.enum(["manual", "estimate", "provider"]), reference: z.string().min(1), session_ids: z.array(z.string()).min(1),
      control_keys: z.record(z.string(), z.string()).optional() },
  }, async ({ control_keys, kind, ...record }) => {
    for (const id of record.session_ids) coord.assertControl(id, control_keys?.[id]);
    return json(kind === "worker" ? await coord.priceWorker(record) : coord.recordCost(record));
  });

  server.registerTool(
    "pi_tail",
    {
      annotations: { readOnlyHint: true },
      title: "Tail a worker transcript",
      description:
        "Read session entries with a lossless incremental cursor. For polling, pass the returned `nextCursor` (also exposed as `lastEntryId`) as `since`: each call returns the oldest unseen page up to `max`, with hasMore=true when more remain. Without `since`, returns the newest page and marks truncatedBefore when older entries were omitted. `leafId` is the transcript's newest leaf and is not a page cursor.",
      inputSchema: {
        session_id: z.string(),
        since: z.string().optional(),
        max: z.number().int().min(1).max(200).optional(),
      },
    },
    async ({ session_id, since, max }) => {
      const res = await coord.tail(session_id, since, max ?? 30);
      return json(res);
    },
  );

  server.registerTool(
    "pi_diff",
    {
      annotations: { readOnlyHint: true },
      title: "Worker diff",
      description: "Show the worker branch's committed changes since base plus uncommitted edits, for integration decisions.",
      inputSchema: { session_id: z.string() },
    },
    async ({ session_id }) => json(await coord.diff(session_id)),
  );

  server.registerTool(
    "pi_list",
    { annotations: { readOnlyHint: true }, title: "List workers", description: "List concise worker states. Supply session_ids to inspect only your workstreams, including stopped history; use detail=full for complete records. Each session carries statsAt (last successful turns/tokens refresh, null=never).",
      inputSchema: { session_ids: z.array(z.string()).min(1).optional(), detail: z.enum(["summary", "full"]).optional() } },
    async ({ session_ids, detail }) => {
      const sessions = session_ids === undefined ? coord.list() : [...new Set(session_ids)].map((id) => coord.snapshot(id));
      return json({ sessions: sessions.map((m) => sessionView(m, detail ?? "summary")) });
    },
  );

  server.registerTool(
    "pi_report",
    {
      annotations: { readOnlyHint: true, openWorldHint: false },
      title: "Delegation scoreboard",
      description:
        "Report concise outcomes by purpose, takeover reasons, cost coverage, and inconsistent recorded successes. Supply session_ids to scope a chat's workstreams; omit it only for global audit. Use detail=full for complete evidence; pi_metrics gives full per-session costs.",
      inputSchema: { session_ids: z.array(z.string()).min(1).optional(), detail: z.enum(["summary", "full"]).optional() },
    },
    async ({ session_ids, detail }) => json(summaryReport(await coord.report(session_ids), detail ?? "summary")),
  );

  // -------------------------------------------------------------------------
  // Integration
  // -------------------------------------------------------------------------

  server.registerTool(
    "pi_commit",
    {
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      title: "Commit a worker's changes",
      description: "Stage and commit all changes in a worker's worktree. Use before merging.",
      inputSchema: { session_id: z.string(), control_key: z.string().optional(), message: z.string() },
    },
    async ({ session_id, control_key, message }) => {
      coord.assertControl(session_id, control_key);
      return json({ result: await coord.commit(session_id, message) });
    },
  );

  server.registerTool(
    "pi_verify",
    {
      title: "Verify the exact integration candidate",
      description: "Execute the registered acceptance command or validator chain in an isolated merged candidate, then write a durable evidence bundle (manifest + logs + diff) and return its reference. Requires settled worker, committed scoped changes, unchanged acceptance files and clean checked-out target. Worker/target changes or restart invalidate evidence; pi_exec is not verification.",
      annotations: { readOnlyHint: false, idempotentHint: false },
      inputSchema: { session_id: z.string(), control_key: z.string().optional(), into: z.string().optional(), landed: z.boolean().optional().describe("Test the actual merged PR commit after synchronizing the target"), timeout_ms: z.number().int().min(1000).max(1_800_000).optional() },
    },
    async ({ session_id, control_key, into, timeout_ms, landed }) => {
      coord.assertControl(session_id, control_key);
      const proof = await coord.verify(session_id, into, timeout_ms, landed);
      return proof.passed ? json(proof) : errorJson(proof);
    },
  );

  server.registerTool(
    "pi_evidence",
    {
      title: "Inspect verification evidence",
      description: "List, read or re-verify the durable evidence bundle written by pi_verify (manifest with file hashes, per-validator logs, artifacts and the reviewed diff). Read-only; bundles live under <PI_COFFEE_DATA_DIR>/evidence/<session>/<verification>/.",
      annotations: { readOnlyHint: true, idempotentHint: true },
      inputSchema: {
        session_id: z.string(),
        control_key: z.string().optional(),
        action: z.enum(["list", "get", "verify"]).optional().describe("Default: list"),
        verification_id: z.string().optional().describe("Bundle to read; default: newest"),
      },
    },
    async ({ session_id, control_key, action, verification_id }) => {
      coord.assertControl(session_id, control_key);
      const view = action ?? "list";
      if (view === "list") return json(await coord.evidenceList(session_id));
      if (view === "get") return json(await coord.evidenceGet(session_id, verification_id));
      return json(await coord.evidenceVerify(session_id, verification_id));
    },
  );

  server.registerTool(
    "pi_review",
    {
      title: "Record the orchestrator review of a verified candidate",
      description: "After reading the complete diff and pi_verify evidence, record every hard requirement verdict and every changed existing validation file decision. Pass the exact pi_verify id. Missing, duplicate, unknown, unmet or unapproved items block review. Review evidence is a coordinator judgment, not an automatic semantic proof.",
      annotations: { readOnlyHint: false, idempotentHint: false },
      inputSchema: {
        session_id: z.string(), control_key: z.string().optional(), verification_id: z.string().min(1),
        requirements: z.array(z.object({id: z.string().trim().min(1), met: z.boolean(), evidence: z.string().min(1)})),
        test_changes: z.array(z.object({path: z.string().min(1), approved: z.boolean(), reason: z.string().min(1)})),
      },
    },
    async ({session_id, control_key, verification_id, requirements, test_changes}) => {
      coord.assertControl(session_id, control_key);
      return json(await coord.review(session_id, verification_id, {requirements, test_changes}));
    },
  );

  server.registerTool("pi_batch", {
    title:"Hand off and verify a joint delivery",
    description:"Use handoff with controlled members of one demand, adoption decisions, joint requirements and acceptance_command. Use batch_id and all control_keys for each subsequent action. Verify, review the exact verification_id, then merge locally or confirm an externally merged SHA (optionally check a PR on the configured GitHub or Gitea forge). Status reads the record. Cancel releases undelivered members.",
    annotations: { readOnlyHint: false, openWorldHint: true },
    inputSchema:batchInput,
  }, async input => {
    const result = await coord.batch(input);
    return input.action === "verify" && !result.verification?.passed ? errorJson(result) : json(result);
  });

  server.registerTool(
    "pi_merge",
    {
      title: "Merge a worker branch",
      description:
        "Merge only with current successful pi_verify evidence into the clean checked-out target. Hard requirements and edits to existing validation also require exact-candidate pi_review evidence. Source/target/contract changes invalidate evidence. Successful Git merge alone does not close a task.",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
      inputSchema: {
        session_id: z.string(),
        control_key: z.string().optional(),
        into: z.string().optional().describe("Target branch in the main repo (default: current)"),
        no_ff: z.boolean().optional(),
        mode: z.enum(["local", "merge-queue"]).optional().describe("local (default) merges locally; merge-queue requests GitHub merge queue or Gitea auto-merge after the selected forge's required checks pass"),
      },
    },
    async ({ session_id, control_key, into, no_ff, mode }) => {
      coord.assertControl(session_id, control_key);
      if (mode === "merge-queue") return json(await coord.mergeViaQueue(session_id, into));
      return json(await coord.merge(session_id, into, no_ff ?? true));
    },
  );

  server.registerTool(
    "pi_pr",
    {
      title: "Create a pull request",
      description: "Push the verified worker branch to the configured forge remote and create (or reuse) a GitHub or native Gitea PR whose body carries the verification id, candidate SHAs and evidence manifest hash. Select the forge with PI_COFFEE_FORGE. Requires PI_COFFEE_ALLOW_PUSH=1 and current successful pi_verify evidence.",
      annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: true },
      inputSchema: {
        session_id: z.string(),
        control_key: z.string().optional(),
        base: z.string().optional().describe("Target branch (default: the verification target)"),
        title: z.string().optional(),
        body: z.string().optional().describe("Override the generated evidence summary"),
        label: z.string().optional(),
        watch_ci: z.boolean().optional().describe("Track exact-head CI changes in status, audit and dashboard. On by default with daemon automation"),
      },
    },
    async ({ session_id, control_key, base, title, body, label, watch_ci }) => {
      coord.assertControl(session_id, control_key);
      return json(await coord.createPr(session_id, { base, title, body, label, watch_ci }));
    },
  );

  server.registerTool(
    "pi_push",
    {
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      title: "Push a branch",
      description: "Push the controlled worker branch by default (or an explicit worker/current branch) to a remote. Requires PI_COFFEE_ALLOW_PUSH=1. When remote is omitted, use branch.<name>.pushRemote, then remote.pushDefault, then branch.<name>.remote; with several remotes and no default, fail closed instead of guessing origin.",
      inputSchema: { session_id: z.string(), control_key: z.string().optional(), control_keys: z.record(z.string(), z.string()).optional(), remote: z.string().optional(), branch: z.string().optional() },
    },
    async ({ session_id, control_key, control_keys, remote, branch }) => {
      coord.assertControl(session_id, control_key);
      coord.assertControlsForActiveRepo(session_id, { ...control_keys, [session_id]: control_key ?? "" });
      return json({ result: await coord.push(session_id, remote, branch) });
    },
  );

  server.registerTool(
    "pi_exec",
    {
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      title: "Run a command in a worker's worktree",
      description:
        "Execute a shell command in a worker's worktree and return exit code, stdout, stderr. A read-only command preserves current verification evidence and any existing review while candidate, evidence, target and contract still match; review remains required later where the normal gate requires it. A persistent worktree, branch, evidence or contract change invalidates proof. The response reports verificationPreserved when proof existed. This is a diagnostic and never creates verification evidence.",
      inputSchema: {
        session_id: z.string(),
        control_key: z.string().optional(),
        command: z.string(),
        timeout_ms: z.number().int().min(1000).max(1_800_000).optional(),
        login: z.boolean().optional().describe("Explicitly opt in to a login shell; default false preserves daemon PATH without loading user shell initialization"),
      },
    },
    async ({ session_id, control_key, command, timeout_ms, login }) => {
      coord.assertControl(session_id, control_key);
      return json(await coord.exec(session_id, command, timeout_ms ?? 600_000, login ?? false));
    },
  );

  server.registerTool(
    "pi_answer",
    {
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      title: "Answer a worker's question",
      description:
        "Respond to a pending question surfaced by pi_wait(until=question)/pi_status. For confirm use confirmed; for select/input/editor use value; use cancelled to dismiss.",
      inputSchema: {
        session_id: z.string(),
        control_key: z.string().optional(),
        request_id: z.string(),
        value: z.string().optional(),
        confirmed: z.boolean().optional(),
        cancelled: z.boolean().optional(),
      },
    },
    async ({ session_id, control_key, request_id, value, confirmed, cancelled }) => {
      coord.assertControl(session_id, control_key);
      await coord.answer(session_id, request_id, { value, confirmed, cancelled });
      return json({ ok: true });
    },
  );

  // -------------------------------------------------------------------------
  // Cleanup
  // -------------------------------------------------------------------------

  server.registerTool(
    "pi_gc",
    {
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
      title: "Clean up finished workers",
      description:
        "Clean selected stopped workers, including historical sessions: accepted work and abandoned work with no commit or dirty files. Branches are removed only when safely merged; dirty, unrecorded, and abandoned work with commits is retained. Also reclaims what a session beyond recovery still holds: once its worktree is gone and it has an outcome or no live worker branch, its transcript directory, control credential and the bulk evidence in its history entry are removed (reported as transcripts_reclaimed, credentials_reclaimed and history_compacted), while everything the scoreboard reads is kept. Supply session_ids and matching control_keys. Global cleanup requires keys for every protected session, including history.",
      inputSchema: { session_ids: z.array(z.string()).min(1).optional(), control_keys: z.record(z.string(), z.string()).optional() },
    },
    async ({ session_ids, control_keys }) => {
      if (session_ids) {
        for (const id of session_ids) coord.assertControl(id, control_keys?.[id]);
      } else {
        coord.assertControlsForAll(control_keys);
      }
      return json(await coord.gc(session_ids));
    },
  );

  // -------------------------------------------------------------------------
  // File claims
  // -------------------------------------------------------------------------

  server.registerTool(
    "pi_claim",
    {
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
      title: "Claim files",
      description:
        "Claim repo-relative paths (files or directories) so other workers cannot write them. Workers auto-claim on edit/write; use this to reserve files up front.",
      inputSchema: {
        session_id: z.string(),
        control_key: z.string().optional(),
        control_keys: z.record(z.string(), z.string()).optional().describe("Required for manual codex claims across protected sessions"),
        paths: z.array(z.string()).min(1).describe("Repo-relative paths (POSIX separators)"),
        mode: z.enum(["rw", "ro"]).optional(),
        repo: z
          .string()
          .optional()
          .describe("Repository path selecting the lock namespace for a manual claimant (e.g. codex); defaults to the daemon default repo"),
      },
    },
    async ({ session_id, control_key, control_keys, paths, mode, repo }) => {
      if (session_id === "codex") coord.assertControlsForAll(control_keys);
      else coord.assertControl(session_id, control_key);
      return json(coord.claim(session_id, paths, mode ?? "rw", repo));
    },
  );

  server.registerTool(
    "pi_release",
    {
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
      title: "Release file claims",
      description: "Release claims for a session. Omit paths to release everything it holds in its repository namespace.",
      inputSchema: {
        session_id: z.string(),
        control_key: z.string().optional(),
        control_keys: z.record(z.string(), z.string()).optional().describe("Required for manual codex releases across protected sessions"),
        paths: z.array(z.string()).optional(),
        repo: z
          .string()
          .optional()
          .describe("Repository path selecting the lock namespace for a manual claimant (e.g. codex); defaults to the daemon default repo"),
      },
    },
    async ({ session_id, control_key, control_keys, paths, repo }) => {
      if (session_id === "codex") coord.assertControlsForAll(control_keys);
      else coord.assertControl(session_id, control_key);
      return json({ released: coord.releaseLocks(session_id, paths, repo) });
    },
  );

  server.registerTool(
    "pi_locks",
    { annotations: { readOnlyHint: true }, title: "List file claims", description: "List all active file claims across sessions.", inputSchema: {} },
    async () => json({ locks: coord.locksList() }),
  );

  // -------------------------------------------------------------------------
  // Messaging and shared board
  // -------------------------------------------------------------------------

  server.registerTool(
    "pi_message",
    {
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      title: "Message a worker (peer channel)",
      description:
        "Post a durable message to a worker's mailbox and (optionally) inject it into that worker's conversation. Use for coordination between Codex and workers or between workers.",
      inputSchema: {
        session_id: z.string().describe("Recipient session id, or '*' to broadcast"),
        control_key: z.string().optional(),
        control_keys: z.record(z.string(), z.string()).optional().describe("Required to broadcast across protected sessions"),
        message: z.string(),
        kind: z.enum(["note", "question", "answer", "broadcast"]).optional(),
        from: z.string().optional(),
        deliver: z.boolean().optional().describe("Inject into the recipient's conversation (default true)"),
      },
    },
    async ({ session_id, control_key, control_keys, message, kind, from, deliver }) => {
      if (session_id === "*") coord.assertControlsForAll(control_keys);
      else coord.assertControl(session_id, control_key);
      const res = await coord.postMessage(from ?? "codex", session_id, message, kind ?? "note", deliver ?? true);
      const receipt = await coord.messageReceipt(res.id);
      return json({ ...res, sha256: receipt.sha256, readBack: receipt.readBack });
    },
  );

  server.registerTool(
    "pi_inbox",
    {
      annotations: { readOnlyHint: true },
      title: "Read a worker's mailbox",
      description: "Read messages addressed to a worker.",
      inputSchema: { session_id: z.string(), unread_only: z.boolean().optional() },
    },
    async ({ session_id, unread_only }) => json({ messages: coord.inbox(session_id, unread_only ?? false) }),
  );

  server.registerTool(
    "pi_board_post",
    {
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      title: "Post to the shared board",
      description: "Append a fact/decision/interface to a shared blackboard that every worker can read (e.g. API contracts, ownership).",
      inputSchema: { board: z.string(), key: z.string(), value: z.string(), from: z.string().optional(), scope_key: z.string().optional(), control_keys: z.record(z.string(), z.string()).optional() },
    },
    async ({ board, key, value, from, scope_key, control_keys }) => {
      if (!scope_key) coord.assertControlsForAll(control_keys);
      const target = scope_key ? `${createHash("sha256").update(scope_key).digest("hex")}:${board}` : board;
      const entry = coord.boardPost(target, key, value, from ?? "codex");
      const receipt = await coord.boardReceipt(entry.board, entry.key);
      return json({ ...(scope_key ? { ...entry, board } : entry), sha256: entry.sha256, readBack: receipt.readBack });
    },
  );

  server.registerTool(
    "pi_drain",
    {
      title: "Drain the daemon for a restart",
      description:
        "Prepare a smooth daemon restart. action=start rejects new spawns and resumes while the workers already running finish; action=status reports draining plus the active worker count (wait for active=0); action=cancel returns to normal. Draining never stops a worker and is reversible.",
      annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: true },
      inputSchema: {
        action: z.enum(["start", "status", "cancel"]).optional().describe("Default: status"),
        reason: z.string().optional().describe("Free-text operator note recorded with the drain (never credentials)"),
      },
    },
    async ({ action, reason }) => json(coord.drain(action ?? "status", reason)),
  );

  server.registerTool(
    "pi_board_read",
    {
      annotations: { readOnlyHint: true },
      title: "Read the shared board",
      description: "Read board entries. Pass latest=true to get the newest entry per key, or combine key with latest=true for the newest entry of that key only.",
      inputSchema: { board: z.string(), key: z.string().optional(), latest: z.boolean().optional(), scope_key: z.string().optional() },
    },
    async ({ board, key, latest, scope_key }) => {
      const target = scope_key ? `${createHash("sha256").update(scope_key).digest("hex")}:${board}` : board;
      const entries = latest ? coord.boardLatest(target, key) : coord.boardRead(target, key);
      return json({ entries: scope_key ? entries.map((entry) => ({ ...entry, board })) : entries });
    },
  );

  server.registerTool(
    "pi_queue",
    {
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      title: "Inspect scheduled workers and acceptance templates",
      description: "Use action=plan to preview task limits, automatic checks and repository routing without dispatch or network. List this scope's queued and dispatched IDs, cancel a waiting job with its control key, or preview acceptance templates.",
      inputSchema: {
        action: z.enum(["status","cancel","templates","plan"]).optional(),
        repo: z.string().optional(), branch: z.string().optional(), baseRef: z.string().optional(),
        task_type: z.enum(TASK_TYPES).optional(), purpose: z.enum(WORKSTREAM_PURPOSES).optional(),
        scope: z.array(z.string()).optional(), acceptance_command: z.string().optional(),
        schedule: scheduleSchema.optional(), retry_authorized: z.boolean().optional(),
        scope_key: z.string().min(1).optional(), session_id: z.string().optional(), control_key: z.string().optional(),
      },
    },
    async ({ action, scope_key, session_id, control_key, repo, branch, baseRef, task_type, purpose,
      scope, acceptance_command, schedule, retry_authorized }) => {
      if (action === "plan") return json(await coord.preview({ repo, branch, baseRef,
        spec: { goal: "Preview", scope: scope ?? [], task_type, purpose }, acceptanceCommand: acceptance_command,
        schedule, retryAuthorized: retry_authorized }));
      if (action === "templates") return json({ templates });
      if (!scope_key) return errorJson({ error: "scope_key required" });
      if (action === "cancel") {
        if (!session_id || !control_key) return errorJson({ error: "session_id and control_key required" });
        await coord.cancelQueued(scope_key, session_id, control_key);
      }
      return json({ jobs: coord.queueStatus(scope_key, session_id) });
    },
  );

  server.registerTool(
    "pi_audit",
    {
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
      title: "Verify the audit chain",
      description:
        "Check the hash-chained audit log that records every coordinator action. action=verify (default) recomputes the chain and compares its tail with the head sidecar, reporting {ok, entries, files, firstBrokenSeq?, reason?} — an edited, reordered or truncated entry surfaces as ok:false. action=tail returns the newest entries (oldest first). Read-only; the daemon also verifies the chain at startup and GET /internal/audit/verify answers the same question.",
      inputSchema: {
        action: z.enum(["verify", "tail"]).optional().describe("Default: verify"),
        limit: z.number().int().min(1).max(1000).optional().describe("Tail size (default 50)"),
      },
    },
    async ({ action, limit }) => {
      if ((action ?? "verify") === "tail") return json({ entries: await coord.audit.tail(limit ?? 50) });
      const result = await coord.audit.verify();
      return result.ok ? json(result) : errorJson(result);
    },
  );

  assertToolOrder(server);
  return server;
}
