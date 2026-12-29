// Shared by the script (writes) and the VS Code extension (reads).
const fs = require('fs'), path = require('path');

const STALE_MS = 60_000; // the script signs in every 2 seconds

function writeFile(file, text) {
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, text);
  for (let i = 0; ; i++) {
    try { return fs.renameSync(temp, file); }
    catch (error) { if (i >= 20) throw error; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25); } // Windows: someone is reading it
  }
}

const readJson = (file, fallback) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } };
const isAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };

/** A run that was cut off cannot say so itself. */
function settle(run, now = Date.now(), alive = isAlive) {
  if (run.status !== 'running' || (alive(run.pid) && now - Date.parse(run.updated) < STALE_MS)) return run;
  return { ...run, status: 'stopped', ended: run.updated, current: null };
}

const plainPath = (name) => process.platform === 'win32' ? path.resolve(name).toLowerCase() : path.resolve(name); // F: and f: are the same drive

/** Was this run started in one of these folders, or somewhere below it? */
function isIn(run, folders) {
  const cwd = plainPath(run.cwd);
  return folders.map(plainPath).some((folder) => cwd === folder || cwd.startsWith(folder.endsWith(path.sep) ? folder : folder + path.sep));
}

const finished = new Map(); // file => run: it does not change any more, and the list is read every second

function readRun(file) {
  if (finished.has(file)) return finished.get(file);
  const run = readJson(file, null);
  if (run && run.status !== 'running') finished.set(file, run);
  return run;
}

/** The newest runs of the projects in these folders, newest first. */
function listRuns(home, folders, limit = 20) {
  const dir = path.join(home, 'runs'), runs = [];
  let names = [];
  try { names = fs.readdirSync(dir).sort().reverse(); } catch { return []; }
  for (const name of names) {
    if (runs.length >= limit) break;
    const run = readRun(path.join(dir, name, 'state.json'));
    if (run && isIn(run, folders)) runs.push(settle(run));
  }
  return runs;
}

/** Stopping the script can leave the tests themselves running; asked for a day, since numbers are used again. */
const leftover = (run) => run.status === 'stopped' && run.childPid && Date.now() - Date.parse(run.ended) < 86_400_000 && isAlive(run.childPid) ? run.childPid : null;

const newFailures = (run) => run.failures.filter((failure) => failure.known !== true);

function minutes(run, now = Date.now()) {
  const seconds = Math.max(0, Math.round(((run.ended ? Date.parse(run.ended) : now) - Date.parse(run.started)) / 1000));
  return seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min`;
}

/** One line: what happened, in words. */
function summary(run, now = Date.now()) {
  if (run.kind === 'steps') {
    const missed = run.steps.filter((step) => !step.ok).length;
    const text = `${run.steps.length}/${run.total ?? '?'} breaks checked, ${missed ? missed + ' NOT noticed' : 'all noticed'}`;
    return `${text}, ${minutes(run, now)}${{ stopped: ', stopped', crashed: ', ended with an error' }[run.status] ?? ''}`;
  }
  const fresh = newFailures(run).length, known = run.failures.length - fresh;
  const failed = [fresh ? `${fresh} ${run.hasBaseline ? 'new ' : ''}failed` : null, known ? `${known} known` : null].filter(Boolean).join(', ') || (run.done || run.status !== 'running' ? 'none failed' : 'starting');
  const end = { stopped: ', stopped before the end', crashed: ', ended before the last test' }[run.status] ?? '';
  return `${run.done}/${run.total ?? '?'}, ${failed}, ${minutes(run, now)}${end}`;
}

module.exports = { writeFile, readJson, isAlive, settle, isIn, listRuns, newFailures, leftover, summary, minutes };
