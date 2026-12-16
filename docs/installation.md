# Installation, updates & uninstall

Three ways to run OpenBridge, plus how to check which version you have,
upgrade it, and remove it cleanly. All of them need the same prerequisites:

- **Node.js 20 or newer** (`node --version`)
- **OpenCode CLI, signed in** (`opencode auth login` — at least one provider)
- **Claude Code CLI** (`claude --version`)

| Method | Best for | Installs anything? |
| --- | --- | --- |
| `npx` | Trying it out, one-off runs | No — downloads to npm's cache |
| `npm install -g` | Everyday use | Yes — a global `openbridge` command |
| Local clone + `npm link` | Developing on OpenBridge itself | A symlink to your clone |

---

## Method 1 — `npx` (no installation)

Run the latest published version directly, without installing anything:

```bash
npx openbridge@latest claude
```

List your connected providers and models the same way:

```bash
npx openbridge@latest --list
```

`npx` caches the package it downloads. When a new release drops, force a
fresh resolve of the `latest` tag:

```bash
npx --yes openbridge@latest --version
```

If that still prints an old version, npx is serving its cache — delete the
`_npx` cache folder (`~/.npm/_npx`, or `%LOCALAPPDATA%\npm-cache\_npx` on
Windows) and run the command again.

## Method 2 — Global install with `npm`

Install once, then start Claude Code through OpenBridge from anywhere:

```bash
npm install -g openbridge
openbridge claude
```

### Check your version

```bash
openbridge --version          # the CLI you actually run
npm list -g openbridge        # the globally installed package
npm view openbridge version   # the latest version on the npm registry
```

### Update to a newer version

```bash
npm install -g openbridge@latest   # install the newest release
# or
npm update -g openbridge           # upgrade within the installed range
openbridge --version               # verify the upgrade
```

### Uninstall cleanly

```bash
npm uninstall -g openbridge
```

OpenBridge also keeps a small state file with your per-session model picks
at `~/.cache/openbridge/state.json` (it respects `XDG_CACHE_HOME`; on
Windows that is `%USERPROFILE%\.cache\openbridge`). Uninstalling the
package does not delete it. To clear your saved per-session model history
as well:

```bash
# macOS / Linux
rm -rf ~/.cache/openbridge

# Windows (PowerShell)
Remove-Item -Recurse -Force "$env:USERPROFILE\.cache\openbridge"
```

A fresh `openbridge claude` afterwards simply recreates the folder.

## Method 3 — Local clone + `npm link` (run from source)

For developing on OpenBridge, or running an unreleased checkout:

```bash
git clone https://github.com/d-kavinraja/openbridge.git
cd openbridge
npm install
npm link
```

`npm link` puts this checkout's `openbridge` command on your `PATH`
(globally, via a symlink/junction). On macOS/Linux it may need `sudo`; on
Windows use an elevated shell. If a previous global install of
`openbridge` blocks the link, `npm link --force` replaces it — note that
npm warns that `--force` disables its safety protections, so only use it
in a clone you trust (your own).

Verify and run:

```bash
openbridge --version
openbridge --list
openbridge claude
```

### Update your local clone

```bash
cd openbridge
git pull origin main
npm install
npm link
```

### Remove the local-clone install

```bash
npm unlink -g openbridge
```

Then delete the cloned `openbridge` folder if you no longer need it. The
rollback is symmetric: re-run the clone commands above and `npm link`
restores the source install.

---

## Which method should I pick?

- **Just want to try it?** `npx openbridge@latest claude` — nothing installed.
- **Use it every day?** `npm install -g openbridge`, then update with
  `npm install -g openbridge@latest` whenever a release lands.
- **Contributing or debugging?** Clone + `npm link`, update with
  `git pull origin main`, and remove with `npm unlink -g openbridge`.

Something failed along the way? See [Troubleshooting](troubleshooting.md)
and [Contributing](../CONTRIBUTING.md) for running the test suite
(`npm test` — 69 tests, zero runtime dependencies).
