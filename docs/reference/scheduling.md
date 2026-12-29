# Scheduling and recovery

Immediate dispatch remains the default. To opt in, call `pi_spawn` with a structured request such as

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
