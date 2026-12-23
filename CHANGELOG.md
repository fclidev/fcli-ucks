## [Unreleased]

### Fixed

- **`creds`: a redacted `f creds get` can no longer be consumed as a value.** Without
  `--secrets` the command printed the fixed string `[redacted — pass --secrets to reveal]`
  on **stdout** and exited **0** — the same channel, the same exit code and the same
  plausible-string shape as a real credential. Two consequences were measured, not
  theorised: piping `f creds get X` into a config stored that prose as a live credential
  (every consumer then died on the em-dash, code 8212), and a caller that noticed the
  string was not a token concluded the credential was **revoked** and escalated a dead end
  against a healthy store — while `--raw` made it worse by promising bytes and returning
  the identical prose at exit 0.
  A redacted read is now a **verdict, not a value**: stdout is **empty**, stderr says
  `REDACTED ... NOT missing, NOT revoked`, and the exit code is **5**. `get` also **refuses
  `--raw` by name** instead of silently ignoring it (`--raw` is a `lookup` flag and must not
  become a redaction override — `--secrets` is the only way to see a secret, CONTRACT.md
  N17). `--secrets` is unchanged: exit 0, value on stdout. `get` exit codes are now
  `0` printed, `5` redacted, `4` degraded, `1` no such cred, `3` locked.
  **Breaking for scripts** that treated a bare `f creds get` as a value source: they now
  see empty stdout and 5, which is the bug being fixed, not a new failure. Pass `--secrets`.
- **`creds`: a closed reader no longer turns a command into a node crash.** With stdout
  piped, `process.stdout` IS a `net.Socket`, so when the READER hangs up the pipe reaches
  EOF while our write end stays open, and the next flush reports `EPIPE` as an **unhandled
  'error' event**: an uncaught exception, a page of node internals on stderr and rc=1.
  Which commands, measured on 0.4.3 with `(f creds X 2>err | head -1) >/dev/null` — it is
  the commands that write **two or more** lines, because the second write lands after
  `head` has hung up: `status` (1061 bytes of node frames), `ls` (1061) and `providers`
  (1088) all crash; single-write commands (`get`, `has`) do not. rc=1 plus a node stack is
  exactly how "the credential store is broken" looks, so a closed pipe manufactured a false
  outage report — the same failure family as the placeholder above: an exit code and an
  output channel a caller cannot read correctly.
  The guard is an `error` listener installed in `run()` and exposed as
  `credsApi.installPipeGuards()`, and it exits **0**: a closed reader is not a failure of
  the command, the answer went exactly as far as the reader wanted (the coreutils
  convention). Measured, not assumed — a `try/catch` around `process.stdout.write` **cannot
  catch this**: with the reader gone the synchronous write returns normally and the EPIPE
  arrives later as a stream event. A mutant with the `try/catch` deleted left the whole
  suite green; a mutant with only the listener removed went red. So there is no
  `try/catch`, and the guard is a listener rather than a wrapper. Installed from `run()`,
  never at module load, because CONTRACT.md N3 keeps `index.js` side-effect free for
  commands that never run this uck.
 notable changes to the default uck bundle.

## [Unreleased]

### Fixed
- **`creds`: an unreachable provider no longer certifies a healthy store — new exit 6,
  UNVERIFIED** (issue #18 consequence 1, second half). The first follow-up made a
  provider that ANSWERED "not mine" exit 4 and fixed what the delete verbs said. The other
  half of the same consequence was still open: a provider that could not be reached at all
  served the mirror at **exit 0**, which is precisely the test the fleet worker bootstrap
  uses to prove its credentials. Measured on the shipped code:

  | read, during a provider outage | before | now |
  |---|---|---|
  | `get X --secrets` | 0, value, "serving the last mirror" | **6**, same value, "serving the last mirror UNVERIFIED" |
  | `has X` | 0, "the provider still answers for it" | **6**, "no provider was reachable to confirm it" |
  | `lookup X` | 0, `X\tmirror (stale)` | 0, `X\tmirror (stale)\tunverified` |
  | `forget X` | 0, deletes | **0, still deletes** (unchanged, deliberately) |

  `0` now means a provider (or the box) confirmed the value; `4` means a provider was
  reached and says the mirror is the LAST COPY; `6` means nobody could confirm it. The
  value is still printed for 4 and 6 — these grade the EVIDENCE, they do not withhold the
  credential. `get`, `has` and `rm` use the same number for the same state.

  **Why 6 and not 4, and why not non-zero-for-anything.** A caller that only asks "is this
  store provably healthy?" tests `degraded || unverified`; a caller that decides whether to
  DELETE must test `degraded` alone. An outage recovers by itself on the next read; a
  dropped credential never does. Folding them into one code would make every vault hiccup
  read as an unrecoverable loss, which is a worse failure than the one being fixed.

  **The timeout this required, and a bug it exposed.** `resolve` is an arbitrary async
  function supplied by a plugin and nothing bounded it: measured, a provider that never
  settled did not produce a slow read, it produced NO read — `f creds get` hung until
  killed at 15s. "Unreachable" and "silent" were the same emergency with opposite
  symptoms. Provider reads are now bounded by `PROVIDER_TIMEOUT_MS` (**5000 ms**,
  `F_CREDS_PROVIDER_TIMEOUT_MS`): one authenticated round trip is what a credential read
  costs, so past that a process is stuck, not slow. A timeout is reported through the same
  channel as an error, because both mean "could not answer", and it is never recorded as a
  miss. Two failures found while wiring this: the deadline timer was `unref()`'d, so node
  exited with **13** and an "unsettled top-level await" page instead of reporting the
  timeout (an idle event loop is exactly what a hung provider looks like, so the timer must
  be able to outlive one); and the unverified read left the mirror's freshness window
  intact, which would have served the same unconfirmed value at exit 0 for the rest of the
  TTL — the certification problem moved from one read to the next. The mirror's ENTRY now
  expires (its value is never touched), so the next read asks again, and a provider coming
  back restores exit 0.

  **Unchanged on purpose**: `forget` performs no provider call, so an outage store stays
  maintainable and a delete never waits behind a vault that is down — the read reports 6
  while the delete stays 0. A timeout leaves a `unknown` verdict, never `dropped`, so a
  network blip can never make a mirror undeletable or a healthy token look lost.

  Tests: 5 new cases in `last-copy-delete-guard.test.mjs` (outage is 6, healing, the
  timeout, no verdict from a timeout, an in-window mirror) and 3 in
  `stale-mirror-degraded.test.mjs` (6-vs-4-vs-0 identity of the code, the hang, the
  documented 5000 ms default). The probe is 47 assertions. All green; the outage cases are
  RED on the pre-change tree.
 The previous fix made a last-copy read exit 4 and reworded its
  warning. That was necessary and not sufficient: the warning's own suggested remedy was
  still an *executable* command, and the state stopped at the first read.

  **What was actually wrong (each reproduced before it was fixed).**

  1. **`f creds forget <name>` still deleted the credential.** Its handler began
     `if (force) await dropMirror(key)`, where `force` was a pre-existing GLOBAL flag
     belonging to `files pack/unpack`. Without it the command printed
     `would remove the mirror — re-run with --force`, and **`--force` then deleted the
     only copy**. One issue comment had asked for exactly this gate and it was never
     written. `forget` now REFUSES (exit 4) a name a provider was reached about and no
     longer has, explains that the mirror is the LAST COPY, and points at re-provisioning
     (`f creds set <name> <value>`); `--force`, or typing the mirror key
     (`forget mirror:<name>`), confirms the delete and it still exits 4 and names what
     went with it. The name-less sweep — "clear the cache" — skips those names, drops the
     rest, and exits 4 so it cannot read as a clean run.
  2. **`f creds get X --vault` printed the mirror at exit 0, with no warning at all.** A
     quieter, more trust-inspiring version of the reported bug: `--vault` means "the
     provider's answer, now", and it fell through to a local file. It now refuses — exit
     4, **stdout empty** — and names `f creds get X --secrets` as the way to ask for the
     mirror on purpose.
  3. **`has` promised, right before the delete, that "the provider still answers for
     it".** That sentence is inferred from the mirror existing, and a mirror exists in
     BOTH states; it is exactly false in the one that matters. `has` now reports
     `rm <name> DELETES THE LAST COPY` and exits 4 there, keeping its original wording
     where it is true.
  4. **`rm <name>` printed "this only dropped the local cache — the provider still
     answers for it; the next get re-mirrors it"** *after* the credential was already
     gone. `rm` reads the verdict, asks the recorded provider when there is no verdict,
     and only promises re-mirroring when a provider confirmed it; otherwise it exits 4 and
     says the value is GONE.
  5. **The degraded warning asserted a fact it had not established.** It appended
     "another provider was unreachable, so this name is not negative-cached" on every
     degraded read — including single-provider stores where nothing was unreachable and
     the claim was fabricated. Removed; the message now states only what was observed.
  6. **The last-copy verdict was never durable.** It lived on the mirror's `stale` flag,
     and a degraded read stamps the mirror at ~5s so the next read revalidates. By the
     time an operator read the warning and ran `forget`, the basis for the warning had
     expired and `forget` saw a plain cache entry. Worse, the stopgap that looked like a
     fix — `recordMiss` on that path — is a BACKOFF: `askProviders` honours a backoff by
     answering later reads WITHOUT contacting the provider, so the ladder returned the
     same stale mirror without `degraded` and `get` was exit 0 again, while a transient
     outage left a permanent "no provider has it" claim that no provider coming back
     could clear. Provider ANSWERS are now stored separately from backoffs, under
     `seen:<name>` as `dropped` / `holds` / `unknown`, written by the real provider round
     trip and cleared by a re-provision.

  **Deliberate non-changes, so a future reader does not "fix" them.** A provider
  *outage* is still not degraded and still exits 0. `lookup` stays exit 0 on a degraded
  hit — a degraded hit is still the hit a multi-name caller wanted (`f gh` tries
  `host:port`, then the bare host), so a non-zero exit would throw away a usable token;
  the state now rides in `lookup`'s own output as a third tab field, `name<TAB>source` +
  `degraded`, so it is testable without matching stderr prose. `f creds forget` performs
  NO provider call in its delete path: an outage probe can take seconds, and a delete
  that spends them before saying "no" is worse than a refusal the operator can read.

  Exit codes now mean one state per verb: 4 = degraded, everywhere (`get` serves the
  last copy, `has` is about to let you delete one, `rm` deleted one, `forget` refused,
  `--vault` refused to impersonate the provider).

  Tests: `creds/test/stale-mirror-degraded.test.mjs` extended to 10 cases (adds the
  exit-code's identity, the outage case, `--vault`, `lookup`, and a healthy-read
  regression guard) and `creds/test/last-copy-delete-guard.test.mjs` added with 11 cases
  over the delete verbs and the re-provisioning remedy. Both files are RED on the
  unfixed tree and green after, and the existing 169 creds assertions are unchanged.
  Also shipped: `creds/test/stale-mirror-surface.probe.mjs`, an executable measurement
  of the whole surface (44 assertions, `node creds/test/stale-mirror-surface.probe.mjs`,
  deliberately not `*.test.mjs` so `node --test` ignores it). Most consequences below were
  only visible as output text, and text is what an operator actually reads.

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
