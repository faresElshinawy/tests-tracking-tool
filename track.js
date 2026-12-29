#!/usr/bin/env node
// Runs tests and records what happens, for the "Test runs" view in VS Code.
//   node track.js [--label "text"] -- php vendor/bin/phpunit [options]
//   node track.js --steps [--label "text"] -- <command that prints "@@step 3/22 ok|missed name">
const fs = require('fs'), path = require('path'), { spawn } = require('child_process');
const { writeFile, readJson, settle } = require('./store');

const home = process.env.TEST_TRACKER_HOME || __dirname;
const args = process.argv.slice(2), cut = args.indexOf('--');
const command = cut < 0 ? [] : args.slice(cut + 1), own = cut < 0 ? args : args.slice(0, cut);
if (!command.length) { console.error('Usage: node track.js [--steps] [--label "text"] -- php vendor/bin/phpunit [options]'); process.exit(2); }

const steps = own.includes('--steps');
const label = own.includes('--label') ? own[own.indexOf('--label') + 1] : (steps ? 'Deliberate breaks' : describe(command));
const project = path.basename(process.cwd());
const now = () => new Date().toISOString();

const started = now();
const id = `${started.replace(/[:.]/g, '-')}-${process.pid}`;
const dir = path.join(home, 'runs', id);
fs.mkdirSync(dir, { recursive: true });

const baselineFile = path.join(home, 'baselines', `${project}.txt`);
const known = fs.existsSync(baselineFile) ? new Set(fs.readFileSync(baselineFile, 'utf8').split(/\r?\n/).filter(Boolean)) : null;

const state = {
  id, label, project, cwd: process.cwd(), kind: steps ? 'steps' : 'tests', status: 'running', pid: process.pid, childPid: null,
  started, updated: started, ended: null, total: null, done: 0, skipped: 0, current: null, hasBaseline: known !== null, failures: [], steps: [],
};
const historyFile = path.join(home, 'history.json');
const changed = new Map(); // test => failure, or null when it passed

settleOldRuns();
save();

const progress = path.join(dir, 'progress.txt');
const child = spawn(command[0], [...command.slice(1), ...(steps ? [] : ['--log-teamcity', progress])], { stdio: ['inherit', 'pipe', 'pipe'] });
state.childPid = child.pid ?? null;
const output = fs.createWriteStream(path.join(dir, 'output.txt'));
let stepText = '';
for (const [from, to] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
  from.on('data', (chunk) => {
    output.write(chunk);
    to.write(chunk);
    if (steps && from === child.stdout) readSteps(chunk.toString());
  });
}

let offset = 0, rest = '', failedNow = false, running = null;
const timer = setInterval(() => { readProgress(); save(); }, 2000);

child.on('error', (error) => { console.error(`Could not start ${command[0]}: ${error.message}`); finish('crashed', 127); });
child.on('close', (code) => {
  readProgress();
  const complete = steps ? code === 0 && state.steps.length === state.total : state.total !== null && state.done >= state.total;
  const bad = steps ? state.steps.some((step) => !step.ok) : state.failures.length > 0 || code !== 0;
  finish(!complete ? 'crashed' : bad ? 'failed' : 'passed', code ?? 1);
});
for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK', 'SIGHUP']) process.on(signal, () => { child.kill(); readProgress(); finish('stopped', 130); });

function finish(status, code) {
  if (state.status !== 'running') return;
  clearInterval(timer);
  Object.assign(state, { status, ended: now(), current: null });
  save();
  process.exitCode = code;
  output.end(() => process.exit(code));
}

function describe(parts) {
  const at = parts.indexOf('--filter');
  if (at >= 0) return `Tests matching ${parts[at + 1]}`;
  const paths = parts.filter((part) => /^tests[\\/]/i.test(part));
  return paths.length ? paths.join(', ') : 'All tests';
}

function readSteps(text) {
  stepText += text;
  const lines = stepText.split(/\r?\n/);
  stepText = lines.pop();
  for (const line of lines) {
    const found = line.match(/^@@step (\d+)\/(\d+) (ok|missed) (.*)$/);
    if (!found) continue;
    state.total = +found[2];
    state.steps.push({ name: found[4], ok: found[3] === 'ok' });
    save();
  }
}

function readProgress() {
  if (steps || !fs.existsSync(progress)) return;
  const file = fs.openSync(progress, 'r');
  try {
    const size = fs.fstatSync(file).size - offset;
    if (size <= 0) return;
    const buffer = Buffer.alloc(size), read = fs.readSync(file, buffer, 0, size, offset);
    // keep a half-written last line for the next time
    const end = buffer.lastIndexOf(10, read - 1) + 1;
    offset += end;
    for (const line of buffer.subarray(0, end).toString('utf8').split('\n')) event(line.trim());
  } finally { fs.closeSync(file); }
}

function event(line) {
  const found = line.match(/^##teamcity\[(\w+) (.*)\]$/);
  if (!found) return;
  const attributes = {};
  for (const [, key, value] of found[2].matchAll(/(\w+)='((?:\|.|[^'|])*)'/g)) attributes[key] = plain(value);
  switch (found[1]) {
    case 'testCount': state.total ??= +attributes.count; break;
    case 'testStarted': {
      const [, file, className] = (attributes.locationHint ?? '').match(/^php_qn:\/\/(.*?)::\\?(.*?)::/) ?? [];
      running = { test: `${className ?? '?'}::${attributes.name}`, file: file ?? null };
      state.current = running.test;
      failedNow = false;
      break;
    }
    case 'testIgnored': state.skipped++; break;
    case 'testFailed': fail(attributes); break;
    case 'testFinished':
      state.done++;
      if (running && !failedNow) changed.set(running.test, null);
      state.current = null;
      running = null;
      break;
  }
}

const plain = (text) => text.replace(/\|(0x[0-9A-Fa-f]{4}|.)/g, (_, c) => c.length > 1 ? String.fromCharCode(parseInt(c.slice(2), 16)) : ({ n: '\n', r: '\r' }[c] ?? c));

function fail({ name, message = '', details = '', expected, actual }) {
  failedNow = true;
  const test = running?.test ?? name;
  // the place inside the test itself, else the first one named
  const places = [...details.matchAll(/^(.+?):(\d+)$/gm)].map(([, file, at]) => ({ file, line: +at }));
  const place = places.find((one) => running?.file && one.file.toLowerCase() === running.file.toLowerCase()) ?? places[0] ?? { file: running?.file ?? null, line: 1 };
  let text = message.split('\n').filter((row) => !/^#\d+ /.test(row)).join('\n').trim();
  if (expected !== undefined) text += `\nExpected: ${expected}\nActual:   ${actual}`;
  const failure = { test, message: text.length > 4000 ? text.slice(0, 4000) + ' ...' : text, ...place, known: known ? known.has(test) : null };
  state.failures.push(failure);
  changed.set(test, failure);
}

function save() {
  state.updated = now();
  writeFile(path.join(dir, 'state.json'), JSON.stringify(state));
  if (!steps) {
    writeFile(path.join(dir, 'failures.md'), failuresText());
    saveHistory();
  }
}

function failuresText() {
  const part = (title, list) => list.length ? `\n## ${title} (${list.length})\n` + list.map((one) => `\n### ${one.test}\n\n${one.file}:${one.line}\n\n${one.message.replace(/^/gm, '    ')}\n`).join('') : '';
  return `# ${state.label}\n\n${project}, started ${new Date(state.started).toLocaleString('sv-SE')}, ${state.status}. ${state.done} of ${state.total ?? '?'} tests done, ${state.failures.length} failed, ${state.skipped} skipped.\n`
    + part(known ? 'New failures' : 'Failures', state.failures.filter((one) => one.known !== true))
    + part('Known failures, also on the untouched code', state.failures.filter((one) => one.known === true));
}

/** Every test that ever failed: since when, how often, and when it passed again. */
function saveHistory() {
  if (!changed.size) return;
  const history = readJson(historyFile, {});
  let touched = false;
  for (const [test, failure] of changed) {
    const key = `${project} ${test}`, before = history[key];
    if (failure) {
      history[key] = { project, test, firstFailed: before?.failing ? before.firstFailed : now(), lastFailed: now(), times: (before?.times ?? 0) + 1, failing: true, passedAgain: null, known: failure.known, message: failure.message.split('\n')[0], file: failure.file, line: failure.line };
      touched = true;
    } else if (before?.failing) {
      Object.assign(before, { failing: false, passedAgain: now() });
      touched = true;
    }
  }
  changed.clear();
  if (!touched) return;
  writeFile(historyFile, JSON.stringify(history, null, 1));
  const all = Object.values(history).sort((a, b) => b.lastFailed.localeCompare(a.lastFailed));
  const day = (time) => time ? new Date(time).toLocaleString('sv-SE').slice(0, 16) : '';
  const cell = (text) => String(text ?? '').replace(/\|/g, '\\|').slice(0, 200);
  const table = (title, list, last, value) => `\n## ${title} (${list.length})\n\n| Test | Project | Since | Times | ${last} | Message |\n|---|---|---|---|---|---|\n`
    + list.map((one) => `| ${cell(one.test)} | ${one.project} | ${day(one.firstFailed)} | ${one.times} | ${value(one)} | ${cell(one.message)} |\n`).join('');
  writeFile(path.join(home, 'failures-history.md'), '# Every test that failed\n\nWritten by track.js.\n'
    + table('Failing now', all.filter((one) => one.failing), 'Known', (one) => one.known === null ? '' : one.known ? 'yes' : 'NEW')
    + table('Passing again', all.filter((one) => !one.failing), 'Passed again', (one) => day(one.passedAgain)));
}

/** Writes "stopped" into runs that were cut off. */
function settleOldRuns() {
  for (const name of fs.readdirSync(path.join(home, 'runs'))) {
    const file = path.join(home, 'runs', name, 'state.json'), run = readJson(file, null);
    if (run && settle(run) !== run) writeFile(file, JSON.stringify(settle(run)));
  }
}
