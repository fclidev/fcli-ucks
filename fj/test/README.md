# `f fj` uck tests

Everything here is OFFLINE: no instance, no credential store, no network. A
throwaway HTTP server plays the Forgejo instance, a throwaway `HOME` stands in for
the store, and `HOME` / `FORGEJO_URL` are always STATED rather than inherited.

| file | what it establishes |
|---|---|
| `joblogs-args.test.mjs` | how `runs … --joblogs` / `joblogs` bind their arguments — which repo is targeted, which pattern is searched. In-process, through the uck's stream seam. |
| `joblogs-exit.test.mjs` | the same failures as a **child process**, where the real stdout/stderr and the exit code are the evidence. |
| `red-green.sh` | runs both suites against two builds of the uck: the shipped pre-fix one and this tree. |
| `build-prefix.py` | builds the pre-fix uck from `git show HEAD:fj/index.js`, adding only the stream seam. Generated, never committed. |
| `err-exits.proof.mjs` | non-vacuity for `err()`: what a process looks like when a failure calls `process.exit(1)` instead of throwing. |
| `stream-seam.proof.mjs` | non-vacuity for the capture: the seam sees the uck's writes and does **not** take over the process streams. |
| `README.md` | this file. |

Run everything:

    cd fj && node --test test/ && sh test/red-green.sh

## Two suites, because one channel cannot prove the other

The in-process suite **cannot assert an exit code**: there is one process per test
file, and a uck that calls `process.exit()` takes the runner down with it — the
file is reported as one opaque failure with no test named and no reason. The child
suite cannot see the argument decisions in detail, because it can only read what
the uck printed. Each failure path therefore gets both: the decision asserted
in-process, the exit code asserted in a child.

This is also what the pre-fix code looks like from the in-process suite: `err()`
called `process.exit(1)`, so the first failing command killed the test process and
node:test printed

    # f: usage: f fj joblogs ...
    not ok 1 - fj/test/joblogs-args.test.mjs   error: 'test failed'

`joblogs-args.test.mjs` asserts a failure is *observable* (`a failing log command
reports failure`) precisely so that regression shows up as a named failure instead
of an unreadable file.

## Why output is captured through a seam

Assigning `process.stdout.write` to capture a uck's output looks like it works and
silently breaks the runner. Measured on node 26: the suite printed five passes,
then died before its summary reporting the whole file as one failure, `error:
'test failed'` — no test named, no reason. `node:test` reports through those same
globals.

So the uck resolves its streams through `outTo()` / `errTo()` (`../index.js`) and a
caller may hand it a pair via `ctx.stdout` / `ctx.stderr`. Core does not, so
production keeps writing to `process.stdout` / `process.stderr`. The seam only sees
what the uck writes *through* it — that limit is what `stream-seam.proof.mjs`
states, and it is the second reason the child-process suite exists.

## The red/green run

`sh test/red-green.sh` runs the same test files twice, switching only
`FJ_UNDER_TEST`:

1. **RED** — against the pre-fix uck built from `git show HEAD:fj/index.js`.
   Failures are the point: they say the assertions bite on shipped code and not on
   a fixture. A build that produces ZERO failures means the suite is vacuous, and
   `red-green.sh` says so.
2. **GREEN** — against this working tree: all pass.

`FJ_UNDER_TEST` is unset in normal use and in CI, where both suites run against
`../index.js`.

## rescue/

`fj-joblogs-fix.tar` (+ `.b64`) is the same tree plus HEAD's `fj/index.js` as
`fj/index.HEAD.js`, so the diff can be read without access to the box that
produced it. It exists only because that box is ephemeral; md5 is in the
commit message and on the board key `claims:maw-worker-1`.
