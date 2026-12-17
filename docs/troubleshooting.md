# Troubleshooting

Start with the three commands that answer most questions:

```bash
openbridge --version
openbridge --list            # connected providers + chat-capable models
openbridge --verbose claude  # routing/translation logs on stderr
```

`--list` never starts Claude Code, so it is safe to run anywhere. `--verbose`
never writes to stdout, so it will not corrupt a `claude -p` pipeline.

## "No connected providers"

OpenBridge reads the providers OpenCode already knows about. Connect one first:

```bash
opencode auth login
openbridge --list
```

A provider environment variable also counts, for example:

```bash
OPENROUTER_API_KEY=sk-or-... openbridge --list
```

If `opencode` itself is missing, install it with `npm i -g opencode-ai`.

## A provider is not connected or is disabled

`openbridge --list --provider <id>` lists only that provider. If the ID is
unknown, disconnected, or disabled in OpenCode, the command exits with status
1 and prints the connected provider IDs to stderr. Run `openbridge --list`
without the filter to see the full catalog.

## 401 or 403 from a provider

The credential is missing, expired, or revoked.

1. Refresh it: `opencode auth login`.
2. Confirm the model is visible: `openbridge --list`.
3. Start on a different provider while you fix it:
   `openbridge --provider <name> claude`.

During a session, a 401/403 is handled silently: the proxy marks that provider
invalid for the rest of the process, fails over to a working route, and rewrites
the session pin to the route that actually answered. Background failures never
print over the Claude Code screen.

If a stale pin still points at the dead provider after a restart, one successful
failover heals it. To clear all pins manually:

```bash
# macOS / Linux
rm ~/.cache/openbridge/state.json

# Windows PowerShell
Remove-Item "$env:USERPROFILE\.cache\openbridge\state.json"
```

`XDG_CACHE_HOME` changes the location when set.

## `/model` list is empty

Claude Code only discovers gateway models when it is launched **through**
OpenBridge:

```bash
openbridge claude
```

If you exported `ANTHROPIC_BASE_URL` by hand, or launched `claude` directly, the
proxy is not there and `/model` cannot list anything. Check that the session was
started by OpenBridge, not by a shell alias that bypasses it.

## A model is missing from `--list`

- Run `openbridge --refresh --list` to ask OpenCode for a fresh catalog.
- Free/disabled models can disappear from OpenCode's own catalog; OpenBridge
  serves what OpenCode reports.
- Some providers only expose chat models through `/models`; OpenBridge filters
  out embedding, image, and audio-only ids.
- A model disabled in `opencode.json` will not appear.

## "Claude Code CLI not found"

Install it, or point OpenBridge at the executable:

```bash
npm i -g @anthropic-ai/claude-code
# or
CLAUDE_PATH=/absolute/path/to/claude openbridge claude
```

On Windows the executable is usually `claude.exe` or a `claude.cmd` shim on
`PATH`. OpenBridge resolves extensionless shims automatically.

## Node.js version

OpenBridge requires **Node.js 20 or newer**:

```bash
node --version
```

Node 18 is end-of-life and is not supported. Upgrade with your package manager,
`nvm`, `fnm`, or the installer from [nodejs.org](https://nodejs.org).

## Windows: PowerShell, shims, and DEP0190

- Use PowerShell 7 or Windows PowerShell 5.1; both work.
- OpenBridge never spawns with `shell: true` and an args array, so Node's
  `DEP0190` warning should not appear. If a third-party wrapper prints it, it is
  coming from that wrapper, not from `bin/cli.js` or `src/spawn.js`.
- If `openbridge` is not recognized, the global npm bin directory is not on
  `PATH`. Run `npm config get prefix` and add its `bin`/root directory to `PATH`.
- `npm link --force` may require an elevated shell on Windows;
  `npx github:d-kavinraja/openbridge claude` avoids the global install entirely.

## Resume does not restore the model

Use the terminal entry point:

```bash
openbridge claude --resume
openbridge claude -r <session-id>
```

Claude Code's in-session `/resume` uses a background daemon that does not inherit
OpenBridge's gateway environment, so it cannot restore the model. A fresh session
always starts on the configured default by design; only resuming a bridged
session restores its `/model` pick.

If a pick is not restored:

- Confirm the session was started through OpenBridge.
- Check `~/.cache/openbridge/state.json` exists and is writable.
- Run with `--verbose` and look for `state`/`session` routing lines.
- Remember only the 100 most recent sessions are retained.

## Free models fail or return a short answer

Free OpenCode models first try the keyless public lane, then fall back to a local
`opencode serve` session.

- Keep the free lane enabled (do not set `OPENBRIDGE_FREE_LANE=0`) unless you
  explicitly want provider-only routing.
- A truncated foreground stream is retried through `opencode serve`; if that
  also fails you get one structured error instead of a half answer.
- Background/alias requests are buffered, so a dropped free-lane stream cannot
  inject a partial sentence into the TUI.
- `opencode serve` needs the OpenCode binary that discovery already found. If it
  cannot start, the error includes the underlying reason.

## Slow startup

Preflight runs `opencode models`, which may contact provider endpoints.

- Lower the per-provider `/models` timeout:
  `OPENBRIDGE_SYNC_TIMEOUT_MS=1000 openbridge claude`.
- Use `--refresh` only when you actually need a fresh catalog; it is slower.
- A VPN or corporate proxy can add latency to provider requests.

## Garbled screen, missing colors, or ANSI noise

- Set `NO_COLOR=1` (standard) or `OPENBRIDGE_NO_UI=1` to disable the animated
  preflight.
- Non-TTY streams and `claude -p` print mode automatically use the plain path.
- If output looks wrong only inside an IDE terminal, try a real terminal first;
  some IDE panels do not implement cursor-up/restore sequences.
- Do not pipe `openbridge claude` through `tee` or another wrapper that changes
  TTY detection unless you want the plain, non-animated path.

## Ports, firewalls, and localhost

The proxy binds to `127.0.0.1` on an OS-assigned port (never a fixed port). It is
not reachable from other machines. If Claude Code cannot reach it:

- Check that a local firewall/security tool is not blocking loopback traffic.
- Make sure `HTTP_PROXY`/`HTTPS_PROXY` do not force `127.0.0.1` through a remote
  proxy. Add `NO_PROXY=127.0.0.1,localhost` if needed.
- Re-run with `--verbose` to see the bound address and routing decisions.

## Collecting a useful bug report

Please include:

```bash
openbridge --version
node --version
opencode --version
claude --version
openbridge --list
openbridge --verbose claude   # reproduce, then copy the stderr lines
```

Redact API keys, tokens, email addresses, and full home-directory paths. Never
paste the contents of `auth.json`. See [SECURITY.md](../SECURITY.md) for
vulnerability reports.

## Reset everything

OpenBridge stores no secrets, but you can remove its cache and start clean:

```bash
rm -rf ~/.cache/openbridge
```

On Windows:

```powershell
Remove-Item -Recurse -Force "$env:USERPROFILE\.cache\openbridge"
```

Uninstall the CLI with `npm uninstall -g openbridge`. Your OpenCode credentials
and configuration are untouched.
