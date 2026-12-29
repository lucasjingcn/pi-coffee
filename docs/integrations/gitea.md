# Native Gitea pull requests and CI

Pi Coffee can create, reuse, update and merge pull requests through Gitea's native REST API.
GitHub through `gh` remains the default. Enable Gitea explicitly when the daemon's repositories
belong to one Gitea instance.

## Configuration

Add these values to the daemon's private environment (`~/.pi-coffee/env` by default):

```bash
PI_COFFEE_FORGE=gitea
PI_COFFEE_GITEA_URL=http://gitea.example.test:3000
PI_COFFEE_GITEA_REMOTE=gitea227
PI_COFFEE_GITEA_TOKEN=<personal-access-token>
PI_COFFEE_ALLOW_PUSH=1
```

- `PI_COFFEE_GITEA_URL` is the HTTP(S) origin, optionally with a base path. Credentials, query
  strings and fragments are rejected.
- `PI_COFFEE_GITEA_REMOTE` names the Git remote used to derive the owner/repository and to push the
  verified branch. Its host must match `PI_COFFEE_GITEA_URL`. With multiple remotes, set it
  explicitly instead of relying on `origin`.
- `PI_COFFEE_GITEA_TOKEN` is required and is sent only in the `Authorization` header. It is never
  placed in a URL, command argument, audit detail or returned capability record.
- Create the token in the Gitea account settings with permission to read repository/Actions data
  and write pull requests, commit statuses, merges and optional labels. A missing label is treated
  as optional metadata and never prevents the PR from being created.

Forge selection is daemon-wide. Keep the default `github` when one daemon serves mixed GitHub and
Gitea repositories, or run a separate daemon/profile for the Gitea repositories.

## What `pi_pr` does

1. Requires current successful verification, review evidence where the normal gate requires it,
   and `PI_COFFEE_ALLOW_PUSH=1`.
2. Resolves the repository from the configured Git remote and preflights forge access **before**
   pushing. A wrong host, unreachable forge or rejected credential therefore cannot leave a stray
   remote branch.
3. Pushes the verified worker branch to `PI_COFFEE_GITEA_REMOTE`.
4. Reuses an open PR only when the repository, target base and head branch match. Otherwise it
   creates the PR with `base`, `head`, `title` and `body`.
5. Updates only the marked `pi-coffee` evidence block in the body. Text written by a person is
   preserved. The PR URL is the native `/pulls/<number>` URL.

The client follows pagination for open PR lists and check results, so a busy repository or a busy
CI history cannot hide the matching PR, a failed context, a failed workflow or a successful job.

## Exact-head CI gate

Gitea does not enforce CI automatically when a branch is unprotected. `pi_merge` with
`mode=merge-queue` therefore verifies these conditions before calling `POST /pulls/<n>/merge`:

- the PR is open and its head SHA still equals the verified worker SHA;
- every context's latest commit status on that immutable SHA is `success`;
- at least one `pull_request` or `pull_request_target` Actions run exists for that SHA;
- the newest run for each workflow path is completed with conclusion `success`, and each selected
  run contains at least one completed, successful job.

Pending or failed checks fail the call without sending a merge request. Once CI completes
successfully, call `pi_merge` again. The final request uses the configured `do` method
(`squash`, `merge` or `rebase`), `head_commit_id` for the verified SHA, and Gitea's
`merge_when_checks_succeed` flag. The local integration record is not written because the merge
happened remotely. Synchronize the target branch, then use the normal landing observation or
batch confirmation path.

This explicit gate is a Pi Coffee client check. For server-side protection, also enable branch
protection in Gitea with required status checks. Removing protection or deleting the required
workflows makes the client fail closed.

## Operations and troubleshooting

- `HTTP 401/403` from a test call means the PAT lacks access or a scope. The token value is redacted
  from errors even if a server or transport echoes it.
- `does not match PI_COFFEE_GITEA_URL` means `PI_COFFEE_GITEA_REMOTE` points at another host or
  protocol/port. It is checked before any push.
- `pending, failed or unavailable` means no merge request was sent. Inspect the named context or
  workflow and retry `pi_merge` after CI succeeds.
- SSH remotes are accepted for repository identity when their hostname matches the Gitea URL;
  pushes still use the configured remote and its normal Git credentials.
- To return to GitHub, remove `PI_COFFEE_FORGE=gitea` (or set it to `github`) and restart the
  daemon. The Gitea token is unused in GitHub mode and can be removed from the env file.

The native client is covered by local mock-API tests for pagination, exact-head checks, evidence
updates, remote isolation, error redaction and merge gating in `tests/gitea.test.mjs`.

## Repository-aware routing

With `PI_COFFEE_FORGE=auto` set the trusted `PI_COFFEE_GITEA_URL`. The same daemon can use
GitHub.com via gh and Gitea via REST. Prefer HTTPS. Use the existing Gitea token setting or, in auto
mode, an absolute `PI_COFFEE_GITEA_CREDENTIAL_FILE` pointing at a private Git credential store
owned by the daemon user (0600). It must have exactly one origin-wide matching credential for
HTTP Basic authentication. Credentials are never taken from a repository URL or helper. The token
takes precedence and redirects are refused.

The project's `syncwatch.remote` pins delivery. Otherwise use an explicit push remote, branch
pushRemote, remote.pushDefault, branch upstream or the sole remote. Configure a default in a
multi-remote project. Fetch and push URLs must identify the same project. Unknown hosts,
credential-bearing web URLs, ambiguous destinations and PR target changes block delivery.
Use `pi_queue action=plan` to check selection locally. Actual PR creation, pushes and merge requests
remain behind `PI_COFFEE_ALLOW_PUSH=1` and require user authorization.
