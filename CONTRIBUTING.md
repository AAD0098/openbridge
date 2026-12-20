# Contributing to OpenBridge

Thanks for helping. OpenBridge is a small, zero-dependency bridge between two
CLIs; the best contributions are focused, tested, and easy to review.

## Ground rules

- **Zero runtime dependencies.** Use Node built-ins only. Dev-only tooling
  (Pillow/ffmpeg for the demo GIF) must never be required to run the package.
- **Never regress the Claude Code screen.** A background failure must stay
  silent. Only the foreground request may stream to the client.
- **No secrets in the tree.** Never commit `auth.json`, API keys, tokens, or
  machine-specific logs. Redact paths and credentials in issues and PRs.
- **Tests come with behavior.** A bug fix needs a regression test; a feature
  needs coverage of its edge cases and failure path.
- **Keep the protocol boundary honest.** `src/proxy.js` is large because it is
  where Anthropic ⇄ OpenAI translation lives; add focused helpers and tests
  rather than growing one function.

## Setup

Requirements: Node.js 20+, the OpenCode CLI (for manual runs), and the Claude Code
CLI (for end-to-end checks).

```bash
git clone https://github.com/d-kavinraja/openbridge.git
cd openbridge
npm install          # no runtime deps; creates/refreshes the lockfile state
npm link             # optional: puts `openbridge` on PATH
```

There is no build step. `npm install` is only needed for the npm metadata and
linking.

## Scripts

| Command | What it does |
| --- | --- |
| `npm test` | Runs the full `node:test` suite. No network required. |
| `npm run lint:syntax` | `node --check` on every shipped JS file. |
| `node bin/cli.js --list` | Manual catalog check against your real OpenCode setup. |
| `node bin/cli.js --verbose claude` | Manual run with routing logs on stderr. |
| `npm run pack:check` | Shows exactly what the release tarball contains. |
| `npm run prepublishOnly` | Syntax check + full test suite (runs before any publish). |

Targeted test runs are faster while iterating:

```bash
node --test --test-name-pattern="failover" test/proxy.test.js
```

## Project layout

```
bin/cli.js          CLI surface, preflight, proxy startup, child launch
src/opencode.js     OpenCode discovery, catalog, credentials, session state
src/proxy.js        HTTP server, Anthropic ⇄ OpenAI translation, SSE, routing
src/runner.js       claude executable discovery, env/settings, signal forwarding
src/spawn.js        safe cross-platform spawning (no shell:true + args)
src/ui.js           banner, preflight UI, color/TTY degradation
src/version.js      single package-version read
test/proxy.test.js  dependency-free node:test suite
docs/               architecture and troubleshooting
website/            GitHub Pages site (static HTML/CSS/JS)
assets/             logos and the demo GIF
scripts/            asset generation (not shipped in the tarball)
```

Only `bin/`, `src/`, `README.md`, and `LICENSE` ship in the tarball attached
to GitHub Releases. The release workflow also publishes to the npm registry
using staged publishing (human 2FA approval) or OIDC trusted publishing.
Anything under `assets/`, `docs/`, `scripts/`, `test/`, or `website/` stays in
the repo.

## Coding style

- ES modules, two-space indent, single quotes, semicolons.
- Prefer small pure helpers; keep functions focused and files below ~800 lines.
- Never mutate shared objects: return new objects/arrays.
- Handle errors at the boundary and include a user-actionable message. Log
  details only when `--verbose` is active.
- Keep stdout clean. Diagnostics go to stderr.
- Comments explain *why*, not *what*. Do not narrate obvious code.
- Do not add a runtime dependency without a prior design discussion in an issue.

## Adding a provider

Most providers need no proxy change:

1. Add the provider ID with `baseUrl` and `compat` to `PROVIDER_DIRECTORY` in
   `src/opencode.js`. The separate `envKeyNamesFor` helper reads environment
   variable names from the model cache and adds a default such as
   `MY_PROVIDER_API_KEY` for `my-provider`.
2. Add its priority to `PROVIDER_PRIORITY` if it should be considered for the
   default route.
3. Add a discovery/failover test in `test/proxy.test.js`.
4. Document the provider in `README.md` if it needs special setup.

If the provider is not OpenAI-compatible, add a translator in `src/proxy.js` and
keep the Anthropic surface unchanged.

## Tests

The suite must stay green on Linux, macOS, and Windows:

```bash
npm test
```

Tests stub all upstream traffic, so they must not require network access,
credentials, or a running OpenCode/Claude installation. Prefer semantic
assertions (status, body shape, emitted SSE events) over snapshots.

For a bug fix, write the failing test first, confirm it fails for the intended
reason, then implement the smallest fix.

## Docs, assets, and the website

- Update `docs/architecture.md` when a component, request path, or failure mode
  changes.
- Update `docs/troubleshooting.md` when a new failure has a user-facing remedy.
- Regenerate the demo GIF after changing the CLI's visible output:

  ```bash
  python scripts/render-demo-gif.py
  ```

  This requires Python 3 with Pillow and `ffmpeg` on PATH. Copy the result to
  `website/assets/demo.gif` if you changed the site demo.
- The website is plain HTML/CSS/JS with no build step. Open
  `website/index.html` directly, or run any static server, and check light/dark
  themes, keyboard focus, and reduced-motion behavior.

## Commits

Use Conventional Commits:

```
feat: add provider-scoped model aliases
fix: keep the final SSE frame when a tool call is repaired
docs: document pin self-healing
test: cover truncated background streams
chore: refresh demo GIF
```

Keep each commit focused. Do not rewrite unrelated code in a bug-fix PR.

## Pull requests

Before opening a PR:

- [ ] `npm run lint:syntax` passes.
- [ ] `npm test` passes (69+ tests, zero cancelled).
- [ ] New behavior has tests, including the failure path.
- [ ] Docs are updated for user-visible changes.
- [ ] No secrets, tokens, or machine-specific paths are included.
- [ ] `npm run pack:check` shows only `bin/`, `src/`, `README.md`, `LICENSE`,
      `package.json`.

In the PR description, explain the problem, the approach, and how you verified
it. Include the exact commands you ran. Maintainers may ask for a smaller diff or
a regression test before merging.

## Release process

Maintainers only:

1. Update `CHANGELOG` notes (or the GitHub release body) and the version in
   `package.json`.
2. Run `npm run prepublishOnly`.
3. Tag and push: `git tag v0.x.y && git push origin v0.x.y`.
4. The release workflow runs syntax checks and tests, verifies the tag matches
   `package.json`, packs the tarball, and creates the GitHub Release first.
   It then publishes to npmjs.com with provenance using staged publishing by
   default: CI runs `npm stage publish` (works with a normal token without a
   2FA bypass) and a maintainer approves the staged version with 2FA
   (`npm stage approve <stage-id>` or npmjs.com). Once a version exists and a
   GitHub Actions trusted publisher is configured on npmjs.com, the workflow
   can be dispatched with mode `publish` to use OIDC trusted publishing with no
   long-lived publish token. GitHub Packages publish runs only for scoped
   package names. Because the GitHub Release is created before the registry
   publish steps, a failed publish leaves the GitHub Release in place until the
   workflow is re-run or the release is adjusted manually. Re-running the
   workflow for the same tag updates the existing GitHub Release via
   `softprops/action-gh-release@v2`, then runs the publish step again.
5. Pages deploys automatically from `website/` on `main`.

Workflow action SHA pinning is tracked separately in issue #31.

## Security

Do not open a public issue for a vulnerability. Follow
[SECURITY.md](SECURITY.md).
