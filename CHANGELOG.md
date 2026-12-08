# Changelog

All notable changes to the default uck bundle.

## [Unreleased]

## [0.4.3]

### Fixed
- **`creds`: a `f creds get` served from a stale mirror no longer reports success, and no
  longer advises deleting the last copy of the secret.** When every reachable provider answers
  "not mine" but a local mirror exists, that mirror IS the credential. Two faults compounded:
  the read exited **0**, so anything asking "is the store usable?" with `$?` certified a
  mirror-only store healthy (a fleet worker's six-check bootstrap attestation passed on a box
  whose every name was mirror-only), while the strictly milder case -- a name nobody has at all
  -- already exited 1. And the warning said `run 'f creds forget <name>' to stop`, where
  `case "forget"` -> `dropMirror()` deletes the mirror: on a mirror-only store that is the last
  copy, unrecoverable, since no provider can re-serve it.
  `resolveViaProvider` now returns `degraded: true` on exactly that result, `f creds get` exits
  **4** (1 is "no such cred", 3 is "locked" -- "absent" and "present but unbacked" must be
  distinguishable), and the advice points at `f creds set` (re-provision). The value is still
  printed: a degraded read is usable, it is a failure to call it healthy, not a failure to serve.
  `mirror: "stale"` WITHOUT `degraded` stays exit 0 -- that is the provider-*unreachable* case,
  and folding the two together would make every vault outage a hard failure.
  `f creds lookup` exit codes are unchanged (it is the internal path other ucks call); it reports
  the state via `source`/`degraded`.
- **`creds`: `providers --dump` works.** It was a dead flag: the handler read it off `pos`, but
  the unknown-flag guard runs BEFORE the switch and rejected `--dump` first, and `--dump` was
  never pushed to `pos` either -- so the documented machine contract was unreachable from any
  caller. `--json` is the same contract; bare `providers` stays human-readable.

### Added
- **SKILL.md for `config`, `search`, `skills`, `v`.** Four ucks had none, so `f skills ls` could
  not surface them and nothing explained a JSONPath editor over the file people otherwise
  hand-edit. Verbs were checked against each uck's `register()` case labels, not against a
  usage string.
- **CI: `scripts/check.mjs` + `.github/workflows/check.yml`.** Every tracked source file must
  parse and every uck dir must look like a uck (an `index.js` exporting `register()`, a
  `package.json` with `"type": "module"`). Offline and dependency-free, so the gate cannot go red
  on a network hiccup; missing SKILL.md is a warning, not a failure. Non-vacuity measured: green
  on main, red on an injected syntax error, green again on revert.
### Fixed
- **`creds`: a served-from-stale-mirror `f creds get` no longer reports success, and no
  longer advises deleting the last copy of the secret** (issue #18). When every
  reachable provider answers "not mine" but a local mirror exists, the mirror IS the
  credential — the authoritative copy is gone. Three things were wrong together:
  1. **exit status.** The read printed the token and exited 0. `rc == 0` is exactly how a
     script asks "is the credential store usable?", so health checks certified a
     mirror-only store as healthy — a fleet worker's six-check bootstrap attestation
     passed on a box whose every name was mirror-only. The strictly milder case (a name
     nobody has) already exits 1, so reporting the worse state as success was backwards.
     `resolveViaProvider` now returns `degraded: true` on exactly that result, `get`
     exits **4** (1 is "no such cred", 3 is "locked" — a caller must be able to tell
     "absent" from "present but unbacked"), and `lookupCred` carries `degraded` on its
     return value so in-process callers can test it instead of string-matching stderr.
     The value is still printed: a degraded read is usable, it is not a failure to
     serve, it is a failure to call it healthy.
  2. **the suggested remedy destroyed the thing it complained about.** The warning said
     `run 'f creds forget <name>' to stop`, and `case "forget"` → `dropMirror()` deletes
     the mirror. On a mirror-only store that is the LAST COPY: unrecoverable, since no
     provider can re-serve it. The wording now states what is at risk and points at
     `f creds set <name>` (re-provision) instead.
  3. **the two surfaces disagreed about one state.** `--source` reported `stale` without
     the advice; both now carry the same wording.

  `mirror: "stale"` **without** `degraded` is deliberately still exit 0: that is the
  provider-*unreachable* case, and an outage is not a lost source of truth. Folding the
  two together would turn every vault hiccup into a hard failure for every caller that
  obeys the flag. `f creds lookup` exit codes are unchanged — it is the internal
  resolution path other ucks call, and making it fail would break callers that
  legitimately use the last mirror; it reports the state via `source`/`degraded`.
  New test: `creds/test/stale-mirror-degraded.test.mjs` (RED on b268cad: 2 of its
  3 claims fail; green after the fix, with the other 128 creds assertions unchanged).

## [0.4.2]

### Changed
- **`providers` is no longer a uck — it is now `f creds providers`** (`53aa48a`,
  `315d902`). Provider discovery runs inside the creds uck, so the bundle ships six
  ucks (`config creds search skills uck v`) where 0.4.1 shipped seven. Any caller of
  `f providers` must move to `f creds providers`; the standalone command is gone.
- **`skills`: the store home resolves absolutely, never under the cwd** (`b268cad`).
  A relative `HOME`/`F_HOME` put the store inside the current directory; it now
  resolves against the account home and refuses a relative root.
- **`lib/` is gone from the bundle** (`4703104`, `16e9a8d`). No uck ever imported it:
  `lib/creds-error.js` had no importer and `lib/uckmain.js` was reachable only through
  `providers`' own vendored copy, so the whole shared-runtime layer shipped dead files.
  The probe-entry guard is now an implied contract (CONTRACT.md §P4). `manifest.json`
  no longer declares `shared`.

### Added
- **Per-uck npm packages** (`@fcli.dev/<uck>`, `554f809` et seq.). NOTE: those are
  published separately at 0.4.3 and are NOT usable as `f` uck sources — their tarballs
  are flat (`index.js` at the package root) while the loader enumerates a bucket's
  *child* directories (`f` `src/store.ts:158`), so such a bucket installs and registers
  nothing, silently. The bundle remains the supported npm source.

### Documentation
- **`uck`: `f uck new` and `f uck check` are now documented** (issue #4). They were
  implemented and working but appeared only in the `f uck` usage string. `uck/SKILL.md`
  gains a *The whole `f uck` surface* section covering all six subcommands, including
  the flags the usage string itself omits (`check -a`, `push --repo`, `push --rebase`),
  `check`'s default scope (git-clone buckets only) and exit codes, and `new`'s
  default-bucket rule. `README.md` *Adding a uck* now starts with `f uck new` /
  `f uck check`. Docs only — no behaviour change.

## [0.4.1]

### Added
- **`creds`: `credsApi` is now the single interface into the store**
  (`credsApi.version` → 3). `resolveCred({names|host, flagToken, envVars, waitMs,
  raw})` answers the whole question in one call and returns a §7.2 `reason`
  (`locked` / `missing` / `provider` / `no-store` / `timeout`) instead of
  throwing; `credHint()` returns the matching remediation text (or, for a hit,
  the provenance line) so no uck writes its own creds advice; `rawCredRead()` is
  the sanctioned read for a process with no `credsApi`; `getRaw`/`setRaw` are
  byte-exact; `rm`/`has` exist so a peer need not shell out per name. CONTRACT.md
  §6.1 states the rule (C0) and §6.1 C4 makes the lockfile internal.

### Fixed
- **`creds`: `set` reported success when the daemon refused the write.** It
  returned `undefined` whatever the reply said.
- **`gh`, `grocy`, `ha`, `ha-ws`, `ssh`, `fj`: every one of them reported
  `creds are locked` on a permanently unlocked box** — the split-brain where
  `f creds status` next to it says `unlocked (permanent)`. Each had copied
  creds' lockfile check, and every copy tested `!lf.ttl` or computed
  `start + ttl*1000`; a permanent unlock stores `ttl: null`, so all six called it
  "expired at t=0" and never asked the uck that owns the answer. Worse, a file
  read cannot restart a permanent daemon, so the reboot/OOM case was
  unrecoverable from a consumer no matter how the arithmetic was written. All six
  now call `resolveCred`; the copies are deleted, along with
  `lib/credsresolve.js` (which carried the same bug into `f ha`).
- **`ssh`: `credsApi.getRaw` never existed**, so the intended path always threw
  and its socket fallback answered instead — which cannot see a provider-backed
  (mirror) key, i.e. a vault-stored key looked like "no key stored". v3 adds
  `getRaw`; `f ssh` uses `resolveCred({raw: true})` and keeps the trailing
  newline `ssh-add -` requires.
- **`vaultwarden`: `credsRm` swallowed every failure into `return false`** and
  shelled out one `f` per name; it now awaits `credsApi.rm`. Its `credsStatus`
  regexed the first line of `f creds status` output for "unlocked"; it asks
  `describeStatus()`.
- **`fj`: `urls` passed `credsApi = null`** "because it never waits", so the
  diagnostic printed `(none: locked)` for a permanently unlocked box while
  `f fj whoami` worked two commands later.
- **`creds`: `resolveCred({waitMs})` returned `missing` in 0ms** on an open box
  instead of blocking, because the wait branch only ran while locked. `--wait`
  therefore behaved as "wait" on a locked store and "fail fast" on an open one.
  It also burned the 30s read timeout as the total wait, turning `--wait 4` into
  a 30s hang.

### Notes
- Nothing in the consumer path may read `~/.f/.creds-daemon` or connect
  `~/.f/.creds.sock`. Grep for both before adding a uck that needs a credential.

## [0.4.0]

### Added
- **`creds`: permanent file-based unlock.** `f creds unlock --permanent`
  keeps the store open with no expiry and reads the passkey from a 0600 key
  file (`~/.f/.creds-unlock.key`, `--key-file` to relocate) instead of a
  prompt. A marker (`~/.f/.creds-unlock`) lets any creds command restart the
  daemon itself after a reboot or crash, so no resident process, systemd unit
  or cron entry is needed. `f creds lock` removes the marker so `lock` means
  what it says; `--purge` deletes the key file too. `credsApi.version` → 2
  (`unlock` takes an options object, `lock` takes `{purge}`, and
  `get`/`set`/`ls`/`resolve` may start a permanent daemon themselves).
  Generation only applies to a brand-new store: `--permanent` refuses to
  fabricate a key for an existing one. Threat model is "secret in a 0600
  file", the same as an SSH private key — documented in the uck README.

### Fixed
- `creds`: the unlock probe issued `ls`, which decrypted every entry; on a
  large box it blew the 1.5s probe budget, so `unlock` unlinked a healthy
  socket and started a **second daemon** against the same box — two writers
  racing `writeFileSync` and losing entries. The daemon now answers a `ping`
  op that decrypts nothing.
- `creds`: `unlock` decided success by watching for the socket *file*, which
  cannot distinguish "wrong passkey" from "still starting", and `unref()`d the
  detached daemon before reading its verdict — so a failed unlock could exit 0
  and `f creds unlock && deploy` would deploy. The daemon now announces
  `{ok, ttl, permanent, error}` on stdout and the CLI waits for it.
- `creds`: a daemon that lost the socket race no longer overwrites the
  lockfile with its own dead pid, which had hidden the live daemon from
  `status`/`unlock` and invited a second daemon.
- `creds`: auto-unlock clears a stale socket before spawning, so recovery
  after `kill -9`/OOM/reboot reports the real cause instead of "socket already
  in use".

### Notes
- `@fcli.dev/ucks@0.4.0` requires nothing new from core: `@fcli.dev/f` 0.4.0
  (contract v2) is still the peer. `credsApi.version` is a creds-level number,
  not the contract version.
- `npm test` is broken independently of this release and is NOT run by CI.
  `config/config.test.js` is a vitest suite but `package.json` runs it under
  `node --test`, which cannot resolve `vitest`. The creds suites are plain
  node and do run: `node creds/test/cli.test.mjs` (35) and
  `node creds/test/permanent.test.mjs` (23). Fixing the test script is open
  work, not a gate for this release.

## [0.3.0]

### Changed
- **Documented contract target is v2.** CONTRACT.md records G11: register-time
  ctx is `{fVersion, contractVersion, self}` only — no `ucks`, no `registry`.
  `run()` is unchanged and is now the only place a uck can see a peer. Requires
  core `@fcli.dev/f` v0.4.0, which ships `CONTRACT_VERSION: 2`.
  This is a documentation-only change in this repo: no shipped uck read a peer
  at register time, so every uck here works unchanged against both cores. The
  bump is major-in-spirit because the *documented* interface lost a field —
  a bundle at 0.2.x read alongside core 0.4.0 would describe a ctx that no
  longer exists.
- `search`: dropped the `.help` export so bare `f search` prints usage from
  `run()` without the G8 interceptor's `search  rank ucks…` header; `--help`
  and `-h` are handled as tokens instead.
- `skills`: bare `f skills` now lists skills, which was the useful default.
  Reading the default skill is explicit: `f skills show default`.
- `uck`: the N6 warning names both sides — registered name and dir — instead of
  only the dir.

### Added
- CHANGELOG.md.

## [0.2.1]

### Changed
- Added the `fcli-uck` keyword to package.json for npm search.
- `assemble` wipes `dist/` before copying, preventing stale files in the published bundle.
- `assemble` lists every uck in the manifest, not just those with dependencies.

### Fixed
- Removed `ls` and `w` ucks (superseded by `f`'s own index and `f v`).
- Moved discovery ranking out of core into the `search` uck.

## [0.2.0]

### Added
- Initial tagged release as `@fcli.dev/ucks` on npm.
- **creds** — encrypted credential store with TTL daemon, provider layer (Vaultwarden, local files), packed files (`f creds files pack/unpack/ls/rm`), cross-terminal cred supply (wait/request), passkey verifier, redaction by default.
- **skills** — markdown instruction files loaded into context on demand; per-uck skill exports merged with config skills.
- **config** — `f config add/remove/get/ls` with JSONPath; refuses uck sources that point into the store.
- **fj** — Forgejo/Gitea: all 491 endpoints.
- **gh** — GitHub via @octokit/rest.
- **ha** — Home Assistant: states, scenes, automations, history, weather, calendars.
- **vaultwarden** — read secrets from a Vaultwarden vault.
- **ssh** — ssh/scp/rsync with a key from the creds store (never touches disk).
- **pi-models** — save/restore `~/.pi/agent/models.json` in the encrypted store.
- **df** — disk usage report.
- **grocy** — stock, shopping list, recipes, chores, tasks.
- **search** — ranks installed ucks against a query (moved out of core in 0.2.1).
- **v** — version info.

### Fixed
- creds: `set` reads value from stdin; mirror deletes carry provenance.
- creds: `ls --json` respected; mirror metadata displayed.
- creds: unknown `--flag` no longer became unlock's passkey.
- creds: successful `set` no longer exited 1.
- creds: 25 tests; suite was silently skipping everything appended after the first.
- creds: stop provider discovery from recursing into itself.
- config: `add` no longer silently discards the value (C7).
- uck: quote-free description no longer broke YAML frontmatter parsing.
