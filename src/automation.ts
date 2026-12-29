import { git } from "./worktree.js";
import { hasBudget, scheduleSchema, templates, type Schedule } from "./scheduler.js";
import type { Config } from "./config.js";
import type { SessionMeta, SpawnOptions } from "./manager.js";

export interface AutomationOptions {
  retryAuthorized?: boolean;
  automation?: boolean;
}

type Tier = "review" | "small" | "standard" | "large";
const limits = {
  review: { max_turns: 32, max_tokens: 400000, priority: 10 },
  small: { max_turns: 40, max_tokens: 600000, priority: 5 },
  standard: { max_turns: 80, max_tokens: 1600000, priority: 0 },
  large: { max_turns: 120, max_tokens: 3000000, priority: 0 },
};

function tierOf({ spec }: SpawnOptions): Tier {
  if (spec?.purpose === "review" || spec?.purpose === "investigation") return "review";
  if ((spec?.scope.length ?? 0) > 5 || (spec?.requirements?.length ?? 0) >= 4 || spec?.task_type === "refactor") return "large";
  if (spec?.task_type === "mechanical" && spec.scope.length <= 2) return "small";
  return "standard";
}

// Inspect committed manifests only. Never source .env, evaluate a script, or
// copy a package script, DSN or argument value into the returned plan.
async function project(repo: string, ref: string) {
  const sha = await git(repo, ["rev-parse", "--verify", "--end-of-options", ref + "^{commit}"]);
  const files = new Set((await git(repo, ["ls-tree", "--name-only", sha])).split("\n"));
  const choices: string[] = [];
  let script = "";
  if (files.has("package.json")) {
    const size = Number(await git(repo, ["cat-file","-s",sha + ":package.json"]));
    if (size <= 512000) {
      const pkg = JSON.parse(await git(repo, ["show",sha + ":package.json"]));
      const scripts = pkg?.scripts;
      const key = typeof scripts?.verify === "string" && scripts.verify.trim() ? "verify" : "test";
      if (typeof scripts?.[key] === "string" && scripts[key].trim() && !scripts[key].includes("no test specified")) {
        script = scripts[key];
        const pm = typeof pkg.packageManager === "string" ? pkg.packageManager.split("@")[0] : undefined;
        const manager = pm || (files.has("pnpm-lock.yaml") ? "pnpm" : files.has("yarn.lock") ? "yarn" : "npm");
        if (["npm","yarn","pnpm","bun"].includes(manager))
          choices.push(manager + (key === "test" ? " test" : " run verify"));
      }
    }
  }
  if (files.has("go.mod")) choices.push(templates.go);
  if (files.has("pytest.ini") || files.has("pyproject.toml") || files.has("setup.py")) {
    const pytest = files.has("pytest.ini") || (files.has("pyproject.toml") &&
      /^\s*\[tool\.pytest(?:\.ini_options)?\]/m.test(await git(repo, ["show", sha + ":pyproject.toml"])));
    if (pytest) choices.push("python3 -m pytest");
    else if (files.has("tests")) {
      // A tests directory alone is insufficient. unittest can exit 0 without
      // discovering any of a pytest project's tests.
      const unittest = await git(repo, ["grep", "-l", "-E", "^[[:space:]]*class .+\\(.*TestCase", sha, "--", "tests/test*.py"]).catch(() => "");
      if (unittest) choices.push("python3 -m unittest discover -s tests");
    }
  }
  return { command: choices.length === 1 ? choices[0] : undefined, script: choices.length === 1 ? script : "" };
}

function reservations(commands: string[], input: string[]) {
  const out = new Set(input);
  for (const text of commands) {
    for (const match of text.matchAll(/(?:^|\s)(?:(?:[A-Z_]*PORT|--port)(?:=|\s+)|https?:\/\/(?:localhost|127\.0\.0\.1):)["']?(\d{1,5})(?=["'\s/]|$)/g)) {
      const n = Number(match[1]);
      if (n > 0 && n <= 65535) out.add("port:" + n);
    }
    for (const match of text.matchAll(/(?:^|\s)(DB_NAME|TEST_DB|PGDATABASE|CACHE_NAMESPACE|REDIS_DB)=["']?([\w.-]{1,64})(?=["'\s]|$)/g)) {
      if (/^[a-z0-9]/i.test(match[2])) out.add((/CACHE|REDIS/.test(match[1]) ? "cache:" : "db:") + match[2].toLowerCase());
    }
  }
  return [...out];
}

export async function planTask(config: Config, opts: SpawnOptions & AutomationOptions) {
  const tier = tierOf(opts);
  const pi = (opts.spec?.runner?.kind ?? config.runner) === "pi";
  const validators = opts.spec?.validators ?? [];
  const repo = opts.repo ?? config.defaultRepo;
  const inferred = repo && tier !== "review" && !validators.length && opts.acceptanceCommand === undefined
    ? await project(repo, opts.baseRef ?? config.defaultBaseRef).catch(() => undefined) : undefined;
  const command = opts.acceptanceCommand ?? inferred?.command;
  const signals = [command ?? "", inferred?.script ?? ""];
  for (const v of validators) {
    signals.push(v.command);
    for (const [key,value] of Object.entries(v.env ?? {})) {
      if (/^(?:[A-Z_]*PORT|DB_NAME|TEST_DB|PGDATABASE|CACHE_NAMESPACE|REDIS_DB)$/.test(key) && /^[\w.-]+$/.test(value))
        signals.push(key + "=" + value);
    }
  }
  const explicit = scheduleSchema.parse(opts.schedule ?? {});
  if (!pi && (explicit.max_retries || hasBudget(explicit)))
    throw new Error("ACP does not support budgets or auto-resume");
  const {max_tokens: work, ...defaults} = limits[tier];
  const schedule: Schedule = scheduleSchema.parse({
    ...(pi ? { ...defaults,
      ...(explicit.max_tokens ? {} : { max_work_tokens: work, max_cache_read_tokens: 8 * work }),
      max_retries: opts.retryAuthorized ? 1 : 0 } : { priority: limits[tier].priority }),
    ...explicit, resources: reservations(signals, explicit.resources ?? []),
    ...(pi && config.autoMaxUsd > 0 ? {max_usd: Math.min(explicit.max_usd ?? Infinity, config.autoMaxUsd)} : {}),
  });
  return { tier, schedule, test_parallelism: config.sandbox === "docker" ? 0 : config.testParallelism, acceptance: validators.length ? "validators" : opts.acceptanceCommand !== undefined ? "explicit"
    : inferred?.command ? "detected" : "manual", inferred_command: inferred?.command, watch_ci: true };
}

export function nextAction(m: SessionMeta) {
  if (m.shutdownUnconfirmed && m.status === "error") return "resolve_shutdown";
  if (m.outcome) return "complete";
  if (m.pendingQuestions.length) return "answer";
  if (m.handoff?.safeToTakeOver && m.handoff.locksReleased && !m.shutdownUnconfirmed)
    return m.budgetStop ? "review_budget" : "take_over";
  if (m.status === "error" || m.status === "stopped") return "inspect_shutdown";
  if (m.resources?.slow) return "inspect_tool";
  if (m.status !== "idle") return "wait";
  if (m.ci && ["failed","stale","unavailable"].includes(m.ci.state)) return "inspect_ci";
  if (m.integration || m.reviewAcceptance) return "finish";
  if (m.verification && !m.verification.passed) return "inspect_evidence";
  if (m.verification?.passed && m.candidateReview?.verificationId === m.verification.id) return "check_delivery";
  if (m.verification?.passed) return "review";
  return "inspect_report";
}
