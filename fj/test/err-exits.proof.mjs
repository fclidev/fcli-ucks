/**
 * Non-vacuity proof for the err() change. Run it both ways:
 *
 *   node fj/test/err-exits.proof.mjs        # current: err() throws
 *   node fj/test/err-exits.proof.mjs old    # before: err() called process.exit(1)
 *
 * Under `old` the process is gone at the failure: the caller's own stdout is cut
 * off and nothing after the failure runs. Under `current` the failure is a value
 * the caller can see. joblogs-args.test.mjs asserts a catchable throw at all
 * ("a uck failure is a catchable throw, not process.exit()"); without that, its
 * green assertions would say nothing about which of the two shapes is in the
 * file, because a stub that never reached the failure path passes either way.
 */
const mode = process.argv[2] === "old" ? "old" : "current";

function err(msg) {
  if (mode === "old") {
    process.stderr.write("f: " + msg + "\n");
    process.exit(1);
  }
  throw new Error(msg);
}

// A report printed BEFORE the failure -- the shape `--joblogs <pat> --out dir`
// has: hits first, then a failure. This is the output exit() puts at risk.
process.stdout.write("REPORT: the lines the command found\n");
try {
  err("boom");
} catch (e) {
  process.stdout.write(`caught: ${e.message}\n`);
}
process.stdout.write("REACHED-THE-END\n");
