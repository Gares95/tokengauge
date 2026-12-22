// Stands in for `codex app-server` in tests. The guarded test spawn starts it
// only as `process.execPath` with this file. argv: <behaviour> <log path>.
// The log holds only this process's pid and the method names it received.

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
]);

const [behaviour, logPath] = process.argv.slice(2);
const fixtureFile = path.join(__dirname, 'app-server-ratelimits.json');
const fixture = JSON.parse(fs.readFileSync(fixtureFile, 'utf8'));

// A valid epoch-seconds integer whose millisecond date lies beyond the largest
// date JavaScript can represent (8.64e15 ms).
const OUT_OF_RANGE_RESET_S = 9_000_000_000_000;

function withOutOfRangeReset(limits) {
  return { ...limits, primary: { ...limits.primary, resetsAt: OUT_OF_RANGE_RESET_S } };
}

function rateLimitsResult() {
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

function stayAlive() {
  setInterval(() => {}, 60_000);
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

if (!BEHAVIOURS.has(behaviour) || typeof logPath !== 'string') {
  process.exitCode = 2;
} else {
  log(`pid ${process.pid}`);
  if (behaviour === 'stdin-deaf') {
    stayAlive();
  } else if (behaviour !== 'exit-early') {
    serve();
  }
}
