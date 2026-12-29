import { createHash, createHmac, randomUUID } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { SessionMeta, SpawnOptions } from "./manager.js";
import { workerPricing } from "./cost-evidence.js";

export const templates = { node: "npm test", go: "go test ./...", python: "python3 -m unittest discover" };
export const scheduleSchema = z.object({
  priority: z.number().int().min(-100).max(100).optional(),
  resources: z.array(z.string().trim().toLowerCase().regex(/^(?:port:(?:[1-9]\d{0,4})|(?:db|cache|exclusive):[a-z0-9][a-z0-9._-]{0,63})$/)
    .refine(s => !s.startsWith("port:") || Number(s.slice(5)) <= 65535)).max(32).optional(),
  max_work_tokens: z.number().int().positive().safe().optional(),
  max_cache_read_tokens: z.number().int().positive().safe().optional(),
  max_tokens: z.number().int().positive().safe().optional(),
  max_usd: z.number().finite().positive().optional(),
  max_turns: z.number().int().positive().safe().optional(),
  max_retries: z.union([z.literal(0), z.literal(1)]).optional(),
}).strict();
export type Schedule = z.infer<typeof scheduleSchema>;

// Preserve explicit all-token limits and legacy schedules. Credit only cache
// reads actually reported by the provider. Missing splits receive no discount.
export function tokenUsage(usage: SessionMeta["tokens"]) {
  const count = (n?: number) => Number.isSafeInteger(n) && n! >= 0 ? n! : 0;
  const input = count(usage?.input), output = count(usage?.output);
  const read = count(usage?.cacheRead), write = count(usage?.cacheWrite);
  const total = Math.max(count(usage?.total), input + output + read + write);
  return { input, output, cacheRead: read, cacheWrite: write, total, work: total - read };
}

export function hasBudget(s: Schedule) {
  return !!(s.max_tokens || s.max_work_tokens || s.max_cache_read_tokens || s.max_turns || s.max_usd);
}

export function budgetReason(meta: SessionMeta) {
  const limits = meta.schedule;
  if (!limits) return;
  if (meta.budgetStop) return meta.budgetStop;
  const {total: tokens, work, cacheRead} = tokenUsage(meta.tokens);
  if (limits.max_turns && (meta.turns ?? 0) >= limits.max_turns) return "turns";
  if (limits.max_tokens && tokens >= limits.max_tokens) return "tokens";
  if (limits.max_work_tokens && work >= limits.max_work_tokens) return "work_tokens";
  if (limits.max_cache_read_tokens && cacheRead >= limits.max_cache_read_tokens) return "cache_read_tokens";
  if (limits.max_usd) {
    const amount = workerPricing(meta).amount;
    if (amount === null && (tokens || meta.turns)) return "unpriced";
    if (amount !== null && amount >= limits.max_usd) return "usd";
  }
}

export function classifyFailure(message: string) {
  if (/401|403|unauthori[sz]ed|forbidden|permission|credential|api.?key|authentication/i.test(message)) return "authorization";
  if (/quota|billing|balance|credit|context length|invalid request/i.test(message)) return "request";
  if (/\b429\b|rate.limit/i.test(message)) return "rate_limit";
  if (/\b50[0234]\b|\b52[234]\b|timed? ?out|timeout|econnreset|etimedout|network error|fetch failed|overloaded/i.test(message)) return "transient";
  return "unknown";
}

type State = "waiting" | "dispatching" | "started" | "cancelled" | "needs_review";
export type Job = {
  id: string; created: number; state: State; scope: string; control: string;
  options?: SpawnOptions; mac?: string; reason?: string;
};
export const digest = (s: string) => createHash("sha256").update(s).digest("hex");
function sign(id: string, options: SpawnOptions, key: string) {
  return createHmac("sha256", key).update(JSON.stringify([id, options])).digest("hex");
}

// Commit dispatch intent before any spawn side effect. An interrupted dispatch
// is reconciled against session history and never replayed automatically.
export class JobStore {
  private readonly dir: string;
  readonly jobs = new Map<string, Job>();
  constructor(dataDir: string) { this.dir = join(dataDir, "queue"); }
  load(existing: Set<string>) {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const dir = lstatSync(this.dir);
    if (!dir.isDirectory() || (process.getuid && dir.uid !== process.getuid()) || (process.platform !== "win32" && (dir.mode & 0o077))) throw new Error("unsafe queue directory");
    for (const file of readdirSync(this.dir)) {
      if (!/^s[1-9]\d*\.json$/.test(file)) continue;
      const path = join(this.dir, file);
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 600 * 1024 ||
          (process.getuid && stat.uid !== process.getuid()) || (process.platform !== "win32" && (stat.mode & 0o077)))
        throw new Error("unsafe queue record");
      const j: Job = JSON.parse(readFileSync(path, "utf8"));
      if (file !== j.id + ".json" || !Number.isSafeInteger(Number(j.id.slice(1))) ||
          !["waiting","dispatching","started","cancelled","needs_review"].includes(j.state)) throw new Error("invalid queue record");
      if (j.state === "waiting" && (!scheduleSchema.safeParse(j.options?.schedule).success ||
          (j.options?.blocked_by !== undefined && !z.array(z.string()).max(32).safeParse(j.options.blocked_by).success)))
        throw new Error("invalid scheduled job");
      if (j.state === "dispatching" || (j.state === "waiting" && existing.has(j.id))) {
        this.finish(j, existing.has(j.id) ? "started" : "needs_review", "interrupted");
      } else this.jobs.set(j.id, j);
    }
  }
  save(job: Job) {
    const tmp = join(this.dir, "." + randomUUID());
    const fd = openSync(tmp, "wx", 0o600);
    try { writeFileSync(fd, JSON.stringify(job)); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(tmp, join(this.dir, job.id + ".json"));
    this.jobs.set(job.id, job);
  }
  add(id: string, opts: SpawnOptions) {
    const { controlKey, scopeKey, ...options } = opts;
    if (!controlKey || !scopeKey || !opts.schedule) throw new Error("queue requires keys and schedule");
    if (Buffer.byteLength(JSON.stringify(options)) > 512 * 1024) throw new Error("queue payload exceeds 512 KiB");
    this.save({ id, created: Date.now(), state: "waiting", scope: digest(scopeKey), control: digest(controlKey),
      options, mac: sign(id, options, controlKey) });
  }
  verify(j: Job, keys?: {controlKey: string; scopeKey: string}) {
    if (!keys || !j.options || digest(keys.controlKey) !== j.control || digest(keys.scopeKey) !== j.scope ||
        j.mac !== sign(j.id, j.options, keys.controlKey)) throw new Error("invalid queue credential or payload");
    return { ...j.options, ...keys, reservedId: j.id };
  }
  finish(j: Job, state: State, reason?: string) {
    this.save({ ...j, state, reason, options: undefined, mac: undefined });
  }
  pending() {
    return [...this.jobs.values()].filter(j => j.state === "waiting").sort((a,b) =>
      (b.options?.schedule?.priority ?? 0) - (a.options?.schedule?.priority ?? 0) || a.created-b.created ||
      Number(a.id.slice(1))-Number(b.id.slice(1)));
  }
  list(scopeKey: string, id?: string) {
    const scope = digest(scopeKey);
    return [...this.jobs.values()].filter(j => j.scope === scope && (!id || id === j.id))
      .map(({ id, state, created, options, reason }) => ({ id, state, created, reason,
        blocked_by: options?.blocked_by, schedule: options?.schedule }));
  }
}
