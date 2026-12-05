// Is a uck that writes to the REAL process streams invisible to the sink
// injection? This proves the injection only observes what goes through the uck's
// own seam -- which is why the suites also run the uck in a child process, where
// the real streams are the evidence.
import { Writable } from "node:stream";

class Sink extends Writable {
  constructor() { super(); this.buf = ""; }
  _write(c, _e, cb) { this.buf += String(c); cb(); }
}

const sinkOut = new Sink();
const sinks = { stdout: sinkOut, stderr: new Sink() };

// the seam, as fj/index.js defines it
let _sinks = null;
const setStreamSink = (s) => { _sinks = s && s.stdout && s.stderr ? s : null; };
const outTo = () => (_sinks ? _sinks.stdout : process.stdout);

setStreamSink(sinks);
outTo().write("through the seam\n");
process.stdout.write("through the real stream\n");
setStreamSink(null);
outTo().write("after the reset, to the real stream\n");

console.log(JSON.stringify({
  captured: sinkOut.buf,
  // The two real-stream writes must NOT be in `captured`; if they were, the
  // injection would be a global takeover and the test runner would be the next
  // thing to lose its output.
  tookOverTheProcessStream: sinkOut.buf.includes("through the real stream"),
}));
