// Stands in for `codex app-server` in tests. The guarded test spawn starts it
// only as `process.execPath` with this file. argv: <behaviour> <log path>
// [<window> <used percent> <reset epoch seconds>]..., where <window> is
// `primary` (5 hours) or `secondary` (weekly). Windows are accepted only with
// `reply`; given any, the reply carries exactly those windows instead of the
// fixture's, so a window left out is omitted from the reply.
// The log holds only this process's pid and the method names it received,
// plus, for `stdin-deaf`, a late-reply line and a stop line with its pid, and,
// with TG_FAKE_KEEP_ALIVE=1, an input-closed line and a stop line.
// `error-initialize` and `error-ratelimits` answer that request with a JSON-RPC
// error whose message and data carry a canary that must never surface.

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

const BEHAVIOURS = new Set([
  'reply',
  'hang-initialize',
  'hang-ratelimits',
  'drift',
  'exit-early',
  'close-stdin',
  'stdin-deaf',
  'out-of-range-reset',
  'error-initialize',
  'error-ratelimits',
]);

const ERROR_REPLY_CANARY = 'TG-CANARY-ERRREPLY-401';

const [behaviour, logPath, ...windowArgs] = process.argv.slice(2);
const fixtureFile = path.join(__dirname, 'app-server-ratelimits.json');
const fixture = JSON.parse(fs.readFileSync(fixtureFile, 'utf8'));

const WINDOW_MINUTES = { primary: 300, secondary: 10080 };

// undefined when the arguments are malformed: the process then exits 2.
function parseWindows(args) {
  if (args.length % 3 !== 0) return undefined;
  const windows = {};
  for (let i = 0; i < args.length; i += 3) {
    const [name, used, reset] = args.slice(i, i + 3);
    const usedPercent = Number(used);
    const resetsAt = Number(reset);
    if (!Object.hasOwn(WINDOW_MINUTES, name) || Object.hasOwn(windows, name)) return undefined;
    if (!Number.isInteger(usedPercent) || !Number.isInteger(resetsAt)) return undefined;
    windows[name] = { usedPercent, windowDurationMins: WINDOW_MINUTES[name], resetsAt };
  }
  return windows;
}

const windows = parseWindows(windowArgs);

// A valid epoch-seconds integer whose millisecond date lies beyond the largest
// date JavaScript can represent (8.64e15 ms).
const OUT_OF_RANGE_RESET_S = 9_000_000_000_000;

function withOutOfRangeReset(limits) {
  return { ...limits, primary: { ...limits.primary, resetsAt: OUT_OF_RANGE_RESET_S } };
}

function rateLimitsResult() {
  if (windowArgs.length > 0) {
    const limits = { limitId: 'codex', ...windows, planType: 'plus', rateLimitReachedType: null };
    return { rateLimits: limits, rateLimitsByLimitId: { codex: { limitId: 'codex', ...windows } } };
  }
  if (behaviour !== 'out-of-range-reset') {
    return { rateLimits: fixture.rateLimits, rateLimitsByLimitId: fixture.rateLimitsByLimitId };
  }
  const codex = withOutOfRangeReset(fixture.rateLimitsByLimitId.codex);
  return { rateLimits: withOutOfRangeReset(fixture.rateLimits), rateLimitsByLimitId: { codex } };
}

function log(line) {
  fs.appendFileSync(logPath, `${line}\n`);
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function sendError(id) {
  send({
    jsonrpc: '2.0',
    id,
    error: {
      code: -32603,
      message: `backend usage request failed: 401 Unauthorized ${ERROR_REPLY_CANARY}`,
      data: { reason: ERROR_REPLY_CANARY },
    },
  });
}

function stayAlive() {
  setInterval(() => {}, 60_000);
}

const STOP_POLL_MS = 50;
const MAX_LIFETIME_MS = 60_000;

// TokenGauge may leave this process running (a launcher that exits first), so
// the harness ends it without a signal: `<log>.stop` makes it exit, and the
// lifetime bound ends it if no harness ever does. `<log>.reply` asks it once
// for a reply nobody requested on the inherited stdout; a test creates that
// file only after the launcher's exit was reported.
function stayDeaf() {
  let replied = false;
  let reported = false;
  const reportReply = () => {
    if (reported) return;
    reported = true;
    log(`late reply ${process.pid}`);
  };
  process.on('SIGPIPE', () => {});
  process.stdout.on('error', reportReply);
  setInterval(() => {
    if (fs.existsSync(`${logPath}.stop`)) {
      log(`stopped ${process.pid}`);
      process.exit(0);
    }
    if (!replied && fs.existsSync(`${logPath}.reply`)) {
      replied = true;
      const line = `${JSON.stringify({ jsonrpc: '2.0', id: 1, result: fixture.initialize })}\n`;
      process.stdout.write(line, reportReply);
    }
  }, STOP_POLL_MS);
  setTimeout(() => process.exit(0), MAX_LIFETIME_MS).unref();
}

// With TG_FAKE_KEEP_ALIVE=1 a serving fake outlives the end of its input, as a
// process that ignores a closed stdin does, so only the harness ends it: through
// `<log>.stop` or the lifetime bound, never a signal.
function stayUntilStopped() {
  setInterval(() => {
    if (fs.existsSync(`${logPath}.stop`)) {
      log(`stopped ${process.pid}`);
      process.exit(0);
    }
  }, STOP_POLL_MS);
  setTimeout(() => process.exit(0), MAX_LIFETIME_MS).unref();
}

function reply(id, method) {
  if (method === 'initialize') {
    send({ jsonrpc: '2.0', id, result: fixture.initialize });
    return;
  }
  if (method === 'account/rateLimits/read') {
    send({ jsonrpc: '2.0', id, result: rateLimitsResult() });
  }
}

function onRequest(lines, message) {
  if (behaviour === 'hang-initialize') return;
  if (
    (behaviour === 'error-initialize' && message.method === 'initialize') ||
    (behaviour === 'error-ratelimits' && message.method === 'account/rateLimits/read')
  ) {
    sendError(message.id);
    return;
  }
  if (behaviour === 'hang-ratelimits' && message.method !== 'initialize') return;
  if (behaviour === 'drift') {
    process.stdout.write('not a json-rpc line\n');
    if (message.method === 'initialize') {
      reply(message.id, message.method);
    } else {
      send({ jsonrpc: '2.0', id: message.id, result: { rateLimits: 'drift' } });
    }
    return;
  }
  if (behaviour === 'close-stdin' && message.method === 'initialize') {
    // libuv never closes fds 0-2 when their stream is destroyed, so close fd 0
    // here: the parent's next write must fail as it does for a real process.
    process.stdin.once('close', () => {
      fs.closeSync(0);
      log('stdin closed');
    });
    lines.close();
    process.stdin.destroy();
    stayAlive();
  }
  reply(message.id, message.method);
}

function serve() {
  const lines = readline.createInterface({ input: process.stdin });
  if (process.env.TG_FAKE_KEEP_ALIVE === '1') {
    lines.once('close', () => {
      log('input closed');
      stayUntilStopped();
    });
  }
  lines.on('line', (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message === null || typeof message !== 'object') return;
    if (typeof message.method !== 'string') return;
    log(`method ${message.method}`);
    if (typeof message.id === 'number') {
      onRequest(lines, message);
    }
  });
}

const windowsAllowed = windowArgs.length === 0 || (behaviour === 'reply' && windows !== undefined);

if (!BEHAVIOURS.has(behaviour) || typeof logPath !== 'string' || !windowsAllowed) {
  process.exitCode = 2;
} else {
  log(`pid ${process.pid}`);
  if (behaviour === 'stdin-deaf') {
    stayDeaf();
  } else if (behaviour !== 'exit-early') {
    serve();
  }
}
