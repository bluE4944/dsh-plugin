# Command Code usage

A section in **Settings** that shows the Command Code account behind this
profile's API key: the plan and its renewal, the remaining credits and how much
of the period allowance they represent, the 5-hour and weekly limits, and the
billing period's requests, tokens, success rate and cost.

## Where it appears

**Settings → Command Code** (the gear at the foot of the sidebar), beside the
other sections. The panel reads once when it opens and once a minute while it
stays open; **Refresh** reads immediately.

## The key it uses

The panel asks for no second credential. It resolves the same reference the
CommandCode provider is configured with — `apiKeyEnv`, `COMMANDCODE_API_KEY` by
default — through the credential store, so a key you stored in **Settings →
Models** or exported in the environment serves both the model provider and this
page. The value stays on the Host; the browser receives only the account facts.
Rotating the key applies to the next read without a restart.

## Data and network

One request to `https://api.commandcode.ai` (the account routes the official CLI
uses) per read, described above. Nothing else is contacted and nothing is
written to disk; the Host keeps the last good answer in memory for
`staleSeconds` so a transient upstream failure keeps the page readable instead
of blanking it.

## Configuration

The row in `cordis.patch.yml`:

| Field | Default | Meaning |
|---|---|---|
| `apiKeyEnv` | `COMMANDCODE_API_KEY` | Credential reference holding the key |
| `cacheSeconds` | `20` | How long one read is reused |
| `staleSeconds` | `600` | How long the last good read survives an upstream failure (never below `cacheSeconds`) |
| `apiBaseUrl` | `https://api.commandcode.ai` | API origin |

## Turning it off

Disabling the plugin removes the Settings section and the read-only route it
registers; no state is left behind.
