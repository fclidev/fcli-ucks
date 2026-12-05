#!/bin/sh
# RED/GREEN proof for the `f fj runs/joblogs` argument fault (fcli#11).
#
# The SAME test files run twice; only the uck under test changes, through
# FJ_UNDER_TEST. A RED produced by a different test file would prove nothing.
#
# The pre-fix uck is BUILT, not committed: fj/test/build-prefix.py takes
# `git show HEAD:fj/index.js` and adds only the ctx stream seam, so the in-process
# harness can read it. That keeps the RED honest -- it is the code that shipped,
# not a hand-copy that could drift from it.
#
#   sh fj/test/red-green.sh
set -u
cd "$(dirname "$0")/../.." # the uck repo root; this file is fj/test/

# --test-reporter=tap on purpose. The default spec reporter indents its per-test
# lines, so a grep for them matches NOTHING and a failing suite prints like a suite
# that never ran. That is the same class of bug this branch fixes, so the reporter
# is stated rather than inherited.
tap() { node --test --test-reporter=tap "$@" 2>&1 | grep -E "^(ok|not ok|# (tests|pass|fail))"; }

count() { node --test --test-reporter=tap "$@" 2>&1 | sed -n 's/^# fail \([0-9]*\).*/\1/p' | tail -1; }

echo "=============== build the pre-fix uck from git HEAD"
python3 fj/test/build-prefix.py || exit 1
PREFIX=fj/prefix.js

echo
echo "=============== RED: the same suite against the pre-fix uck"
echo "=============== (failures are the point: 0 failures = a vacuous suite)"
FJ_UNDER_TEST="$PREFIX" tap fj/test/joblogs-args.test.mjs
echo
echo "=============== RED, exit codes (child process)"
echo "=============== (the pre-fix err() calls process.exit(), which the"
echo "===============  in-process suite cannot survive at all)"
FJ_UNDER_TEST="$PREFIX" tap fj/test/joblogs-exit.test.mjs

echo
echo "=============== what each build does to the report (children, real streams)"
echo "--- pre-fix:"
node fj/test/report-loss.mjs "$PREFIX" 2>&1 | grep -E "^  [a-z—]|exit |hits seen|glued|blames"
echo "--- fixed:"
node fj/test/report-loss.mjs 2>&1 | grep -E "^  [a-z—]|exit |hits seen|glued|blames"

echo
echo "=============== GREEN: this working tree"
tap fj/test/joblogs-args.test.mjs
echo
tap fj/test/joblogs-exit.test.mjs
