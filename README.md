# dsh-plugin

DeepSeek Harness (DSH) plugins, one plugin per directory.

## Plugins

| Plugin | DSH compatibility | Description |
|---|---|---|
| [dsh-codex-delegate](./dsh-codex-delegate) | `^0.4.0-rc.1` | Local HTTP bridge that lets Codex delegate tasks to a running DSH Desktop app, with registered-workspace-first task creation, session status/continuation, cancellation, and idempotent submission. |
| [dsh-commandcode-usage](./dsh-commandcode-usage) | `^0.4.0-rc.1` | Command Code usage panel in Settings: plan, real remaining balance, 5-hour and weekly limits, usage cost, and billing-period tokens from the account behind the profile's existing credential. An optional per-install `monthlyCredits` setting adds an estimated allowance bar for account/model combinations whose nominal quota is known. |
