// Stands in for a published Codex launcher: it starts the native app-server
// (here fake-app-server.cjs) as its own child with inherited stdio.
// argv: <mode> <log path> <child behaviour>. Modes: `wait` waits for its child,
// `exit-first` exits right after starting it and leaves it running,
// `deaf-child` waits for a child that never receives the exchange on stdin.

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const MODES = new Set(['wait', 'exit-first', 'deaf-child']);

const [mode, logPath, childBehaviour] = process.argv.slice(2);

if (!MODES.has(mode) || typeof logPath !== 'string' || typeof childBehaviour !== 'string') {
  process.exitCode = 2;
} else {
  const server = path.join(__dirname, 'fake-app-server.cjs');
  const stdio = mode === 'deaf-child' ? ['ignore', 'inherit', 'inherit'] : 'inherit';
  const child = spawn(process.execPath, [server, childBehaviour, logPath], { stdio });
  fs.appendFileSync(logPath, `child ${child.pid}\n`);
  if (mode === 'exit-first') {
    child.unref();
  } else {
    child.on('exit', (code) => {
      process.exitCode = code ?? 1;
    });
  }
}
