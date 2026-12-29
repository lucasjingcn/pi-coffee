# Scheduling and recovery

## Automatic dispatch

Set `PI_COFFEE_AUTOMATION=1` on the daemon, or use `automation:true` on a spawn. Set
`automation:false` to keep manual dispatch for one call. Before dispatch, preview with

```json
{"action":"plan","repo":"/path/to/repo","purpose":"implementation","task_type":"feature","scope":["src/import"]}
```

This `pi_queue` action inspects local Git state without contacting a forge or creating a worker.
The preview reports the proposed policy and whether it is enabled. Dispatch checks live capacity
again. A task without an explicit schedule starts immediately if possible. Full capacity, a busy
checkout, overlapping claimed paths and resource conflicts cause queuing before work starts.
Dependencies or an explicit schedule always use the queue. On `state=waiting`, poll with the returned
scope key. Unknown or cross-scope dependencies are refused. Never replay an uncertain dispatch.

| Work | Default turns | Work tokens | Priority |
|---|---:|---:|---:|
| Review or investigation | 32 | 400,000 | 10 |
| Mechanical, at most two scope entries | 40 | 600,000 | 5 |
| Other work | 80 | 1,600,000 | 0 |
| Refactor, over five scope entries or four or more requirements | 120 | 3,000,000 | 0 |

Work tokens count input, output and cache writes. Automatic plans set `max_work_tokens`
and a separate `max_cache_read_tokens` at eight times the tier's work allowance.
Missing breakdowns receive no cache discount. Explicit `max_tokens` and saved legacy
schedules retain their original all-token caps. Any configured cap can stop the worker.
Provider cost and turn limits remain independent of token accounting.

Review takes precedence, then large tasks. Explicit limits override these defaults. A positive
`PI_COFFEE_AUTO_MAX_USD` bounds the requested dollar limit. Unknown pricing is never assumed free.
Extra provider calls require explicit authority via `retry_authorized:true` or `schedule.max_retries:1`.
Zero retries wins. ACP receives priority and reservations only. Inspect `next_action` and handoff
flags before takeover. A budget stop requires review.

An explicit command, template or validator chain wins. Otherwise the daemon looks at the committed
root manifests at the requested base. It prefers Node verify then test, Go module tests, or Python
test discovery. Mixed or unsupported roots and read-only assignments need an explicit check.
Preview the proposed check before verification. Only fixed commands are selected. Repository scripts
still execute as code during verification. Common PORT, --port, localhost URLs, DB_NAME, TEST_DB,
PGDATABASE, CACHE_NAMESPACE and REDIS_DB literals in checks and validator environments reserve
matching names. Declare dynamic or external resources explicitly. No .env files are loaded.
Automation also enables PR check tracking by default. Pass `watch_ci:false` to disable it.

## Explicit scheduling

To request an explicitly scheduled job, call `pi_spawn` with a structured request such as

```json
{
  "spec": {"goal":"Check the import validator","scope":["src/import"],"purpose":"implementation"},
  "schedule": {"priority":5,"resources":["port:4100","db:imports","cache:imports"],
               "max_turns":8,"max_tokens":50000,"max_usd":2,"max_retries":0},
  "template":"node"
}
```

Save the returned ID and both keys privately. Poll `pi_queue` with `scope_key` and optional
`session_id`. Use `action=cancel` plus both keys and ID to cancel waiting work. Once started,
switch to normal status, wait and stop. Queued prompts and test files are private local data
under the daemon data directory. Do not put secrets in them. Records lose payloads on dispatch
completion or cancellation. An interrupted dispatch without a session becomes `needs_review`.
Inspect the original worktree and history before deciding whether to start over.

- Up to 256 waiting jobs, 512 KiB per request. Eligible jobs run in descending priority
  (-100 through 100, default zero), then enqueue order. Drain pauses dispatch. Set
  `blocked_by` to existing IDs in the same scope. Pending or failed dependencies do not launch.
  The normal integration gate is checked again when starting. Cancel a blocked job to drop it.
- Choose distinct test resources or declare identical case-insensitive names across jobs.
  `port:1` through `port:65535`, `db:name`, `cache:name` and `exclusive:name` are cooperative
  reservations across this daemon until shutdown is confirmed, including on resume.
  Configure the actual test commands to use these resources. These reservations do not provision
  databases, bind OS ports or constrain unregistered processes.
- Limits apply to reported cumulative worker session stats and stop the worker while preserving
  its worktree. An in-flight call can overshoot. Missing usage or unpriced activity with a
  dollar cap stops for review. No account-wide spending guarantee. ACP lacks these counters
  and resume support, so budget and retry options require the pi runner.
- Explicit `max_retries:1` allows one additional model instruction on a transient failure or
  quiet timeout before any tool execution. The old worker must stop and its own transcript must
  be resumable. Authorization errors, ambiguous failures and tool side effects need human review.
- `pi_queue` with `action=templates` lists node, go and python commands without credentials.
  Set `template` instead of a custom command or validator list. Inspect repository scripts first.
- `pi_pr.watch_ci=true` observes the verified PR on active workers about every 30 seconds.
  Transitions appear in status, dashboard and audit. Use `pi_wait` with `until=ci` and pass consumed
  `ci.noticeId` and handoff IDs in `after_notice_ids`. Repeated identical states are suppressed.
  A stale head stops observation. Refresh verification and the PR binding after a change.
  Use false on a subsequent PR call to disable tracking. No automated push, correction or merge.
- Worker claims and writes wait up to six seconds for a verification or integration lock.
  A 423 response means retry after checking the session. No write is authorized by a timeout.

## Worker resources

The dashboard and pi_status show live CPU, summed RSS (shared memory can be counted twice),
descendant count and elapsed tool time. CPU follows the host ps convention and can exceed
100% across cores. POSIX samples run every five seconds for active workers with verified
process identity. Unsupported or stale samples display as unavailable. Container figures
cover the host launcher only. Two minutes in a tool requests inspection without stopping it.

PI_COFFEE_TEST_PARALLELISM accepts 0 to 128. Daemon automation defaults to 2, otherwise
0 disables the feature. On POSIX hosts a managed PATH entry adds --test-concurrency when
a command starts with node --test without that flag. Explicit flags, absolute executables
and replaced PATHs take precedence. Go, Rayon, Cargo and Vitest receive native parallelism
environment defaults. Validators may supply explicit settings. These are per-runner defaults,
not a system-wide process quota. They do not control separate clients or Docker internals.

Pi workers guard grep, find and ls tool paths and common literal shell searches. pi_exec
uses the same shell checks. Prefer local roots such as src or a dot. Shell expansions,
scripts and implicit symlink traversal cannot be isolated completely with argument checks.
Use the Docker sandbox when OS-level isolation is required.

New stdio bridges exit on a lost parent on POSIX or a broken stream. Clean input EOF
allows pending responses to flush for up to 30 seconds. Healthy idle connections have
no inactivity timeout. Restart the client to replace bridges started by earlier versions.
