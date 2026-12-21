// Stands in for the user's login shell asked `command -v codex`. argv as a
// login shell receives them: `-lc` or `-c`, then the command. TG_FAKE_SHELL
// picks the answer: `print <absolute path>`, `empty`, `invalid` or `hang`.
// TG_FAKE_LOG, when set, receives this process's pid.

const fs = require('node:fs');

const [flag, command] = process.argv.slice(2);
const behaviour = process.env.TG_FAKE_SHELL ?? '';
const logPath = process.env.TG_FAKE_LOG;

if (logPath !== undefined) {
  fs.appendFileSync(logPath, `pid ${process.pid}\n`);
}

if ((flag !== '-lc' && flag !== '-c') || typeof command !== 'string') {
  process.exitCode = 2;
} else if (behaviour.startsWith('print ')) {
  process.stdout.write(`${behaviour.slice('print '.length)}\n`);
} else if (behaviour === 'invalid') {
  process.stdout.write('not-codex\n');
} else if (behaviour === 'hang') {
  setInterval(() => {}, 60_000);
} else if (behaviour !== 'empty') {
  process.exitCode = 2;
}
