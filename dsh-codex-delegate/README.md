# @local/dsh-codex-delegate

Local-only Host plugin for the DeepSeek Harness Desktop app, compatible with DSH `0.4.0-rc.1` (`engines.dsh: ^0.4.0-rc.1`).

It lets a trusted local program (Codex) delegate tasks into the **running** Desktop app instead of spawning a separate headless process:

- registers the authenticated loopback route `/codex-delegate` on the Web GUI's HTTP server with explicit `auth: 'anonymous'` (the host default `required` would demand a browser login before the bridge's own bearer check), then enforces its own loopback source checks and per-activation bearer token; query-string tokens are not accepted;
- publishes `~/.dsh/codex-delegate.json` atomically with the live origin, route prefix, profile, pid, instance id, and token, and removes it on unload only while it still belongs to this instance;
- lists registered workspaces through DSH 0.4's environment model (`workspaceRegistry.environments.mainDirectory(defaultEnvironmentId)`) and creates ordinary DSH Sessions (`sessionController.create` + `sessionController.prompt`) in a **registered workspace first**. A registered session is always created with `workspaceId`; membership is reported from `workspaceRegistry.resolveBySession(sessionId)`, not inferred from its cwd. `cwd` alone is only a fallback when exactly one workspace starts there (or none, producing an ungrouped warning); when several workspaces share that main directory the request fails with `workspace-cwd-ambiguous` unless `workspaceId` is given. There is no implicit default directory;
- answers status from the durable session log only (`sessionQuery.readSession`), so a plugin reload or app restart between submit and poll loses nothing;
- supports caller `requestId` for idempotency: `POST /tasks` with a `requestId` persists a bounded 7-day ledger at `~/.dsh/codex-delegate-idempotency.json` (same key + same payload replays the original session; a different payload is `409 idempotency-conflict`); `prompt` forwards `requestId` to DSH's native inbox dedupe;
- maps DSH `RemoteError` codes to stable HTTP errors (`session/not-found` → 404, `gateway/bad-request` → 400, busy/writer-held → 409); malformed bodies/URLs are 4xx without exposing stacks;
- supports `POST /codex-delegate/admin/reload`, which re-imports `impl.js` with a fresh module generation — no app restart. Editing `index.js` or `package.json` requires plugin recomposition/restart instead.

## Routes

All routes require `Authorization: Bearer <token>` (token in the discovery file) and a loopback peer / Host / Origin. Responses are JSON.

| Method | Path | Meaning |
|---|---|---|
| GET | `/codex-delegate/health` | Readiness (`ok`, `impl.loaded`, `impl.ready`, `impl.reloadError`), instance/origin/profile/pid. Re-reads the on-disk discovery file and reports `ok:false` with `discovery-missing/unreadable/stale/invalid` unless it belongs to this live instance. |
| GET | `/codex-delegate/workspaces` | Registered workspaces: `id`, `title`, `path` (main directory of the default environment), `directories` (all environment directories), `status`, `sessionCount`. |
| GET | `/codex-delegate/sessions?limit=20` | Recent top-level sessions with titles, cwd, workspace fields, running. |
| POST | `/codex-delegate/tasks` | `{task, workspaceId?, cwd?, agentPreset?, model?, requestId?, mode?}` → create session + admit prompt. At least one of `workspaceId` or `cwd` is required; if both are given they must name the same canonical directory. `mode` is `queue` (default) or `steer`. If admission fails after creation, the error includes `created:true, admitted:false` plus `sessionId`/`requestId`; retrying with the same `requestId` resumes that pending session. |
| GET | `/codex-delegate/tasks/:id` | Derived status/result/progress plus workspace fields. |
| GET | `/codex-delegate/tasks/:id/wait?timeoutMs=` | Long-poll until the current task settles or the budget expires. |
| POST | `/codex-delegate/tasks/:id/prompt` | `{task, mode?, requestId?}` → continue the same session; the same `requestId` is deduplicated by DSH. |
| POST | `/codex-delegate/tasks/:id/cancel` | Cancel the active turn. |
| GET | `/codex-delegate/tasks/:id/events?limit=40` | Compact recent event diagnostics (`&raw=1` for the raw event tail). |
| POST | `/codex-delegate/admin/reload` | Re-import `impl.js` from disk. |

`POST /tasks` errors: `400 missing-workspace-target`, `400 invalid-workspace-id`, `404 workspace-not-found`, `400 workspace-cwd-mismatch`, `400 invalid-cwd`, `400 invalid-model`, `400 invalid-mode`, `400 invalid-request-id`, `409 workspace-cwd-ambiguous` when several workspaces start at the given cwd, `409 workspace-unavailable` for a registered workspace whose main directory is missing, and `409 idempotency-conflict` for a reused key with different content. The bridge never auto-registers a workspace and never silently degrades a registry lookup failure into an ungrouped success.

The paired Codex-side skill ships with its PowerShell client in `../scripts/dsh-delegate.ps1` relative to this plugin in the local agent-skill installation. Offline tests, run from this plugin directory:

- `node test/analyze.test.mjs` — status analysis over durable events;
- `node test/bridge.test.mjs` — workspace selection, HTTP handlers, route/auth contract.

## Notes

- The route is intended for loopback only. The plugin opts out of browser-cookie authentication because external local programs have no browser Peer, then verifies the per-activation token from the discovery file and rejects non-loopback peers, Host headers, and Origins itself. Keep discovery readable only by the current user; never log or copy its token.
- The plugin is Host-only: no Browser code, no slots, no settings page.
- Tunables are intentionally absent; this is a fixed local bridge. Reload behavior and verification steps are documented alongside the agent skill (`references/bridge-maintenance.md`).
