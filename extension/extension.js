const vscode = require('vscode'), fs = require('fs'), os = require('os'), path = require('path');
const { listRuns, newFailures, leftover, summary } = require('./store');

const home = () => vscode.workspace.getConfiguration('testRunTracker').get('folder') || path.join(os.homedir(), 'test-run-tracker');
const folders = () => (vscode.workspace.workspaceFolders ?? []).filter((folder) => folder.uri.scheme === 'file').map((folder) => folder.uri.fsPath);
const icon = (name, color) => new vscode.ThemeIcon(name, color ? new vscode.ThemeColor(color) : undefined);
const shortName = (test) => test.replace(/^.*\\/, '');

/** [icon, colour]: only new failures count as bad, known ones were there before. */
function look(run) {
  if (run.status === 'running') return ['sync~spin', null];
  if (run.status === 'stopped') return ['debug-stop', 'testing.iconSkipped'];
  if (run.status === 'crashed') return ['warning', 'testing.iconErrored'];
  const bad = run.kind === 'steps' ? run.steps.some((step) => !step.ok) : newFailures(run).length > 0 || (run.status === 'failed' && !run.failures.length);
  return bad ? ['error', 'testing.iconFailed'] : ['pass', 'testing.iconPassed'];
}

class Runs {
  constructor() { this.emitter = new vscode.EventEmitter(); this.onDidChangeTreeData = this.emitter.event; this.runs = []; }

  getChildren(node) {
    if (!node) return this.runs.map((run) => ({ type: 'run', run }));
    if (node.type === 'known') return node.list.map((failure) => ({ type: 'failure', failure, run: node.run }));
    if (node.type !== 'run') return [];
    const { run } = node, known = run.failures.filter((failure) => failure.known === true);
    return [
      ...(run.current ? [{ type: 'text', id: 'now', text: shortName(run.current), about: 'running now', icon: 'play', run }] : []),
      ...(leftover(run) ? [{ type: 'text', id: 'left', text: `Process ${leftover(run)} may still be running`, about: '', icon: 'warning', run }] : []),
      ...newFailures(run).map((failure) => ({ type: 'failure', failure, run })),
      ...(known.length ? [{ type: 'known', list: known, run }] : []),
      ...run.steps.map((step) => ({ type: 'text', id: `step ${step.name}`, text: step.name, about: step.ok ? 'noticed' : 'NOT noticed', icon: step.ok ? 'pass' : 'error', color: step.ok ? 'testing.iconPassed' : 'testing.iconFailed', run })),
    ];
  }

  getTreeItem(node) {
    const { None, Collapsed, Expanded } = vscode.TreeItemCollapsibleState;
    if (node.type === 'run') {
      const { run } = node, first = this.runs[0] === run;
      const item = new vscode.TreeItem(run.label, first ? Expanded : Collapsed);
      Object.assign(item, { id: run.id, description: summary(run), iconPath: icon(...look(run)), contextValue: run.kind, tooltip: `${run.project}\nStarted ${new Date(run.started).toLocaleString()}\n${summary(run)}` });
      return item;
    }
    if (node.type === 'known') {
      const item = new vscode.TreeItem('Known failures', Collapsed);
      return Object.assign(item, { id: `${node.run.id} known`, description: `${node.list.length}, also on the untouched code`, iconPath: icon('circle-slash') });
    }
    if (node.type === 'failure') {
      const { failure, run } = node, item = new vscode.TreeItem(shortName(failure.test), None);
      Object.assign(item, { id: `${run.id} ${failure.test}`, description: failure.message.split('\n')[0], tooltip: `${failure.test}\n\n${failure.message}`, iconPath: icon('error', failure.known === true ? undefined : 'testing.iconFailed') });
      if (failure.file) item.command = { command: 'vscode.open', title: 'Open', arguments: [vscode.Uri.file(failure.file), { selection: new vscode.Range(failure.line - 1, 0, failure.line - 1, 0) }] };
      return item;
    }
    const item = new vscode.TreeItem(node.text, None);
    return Object.assign(item, { id: `${node.run.id} ${node.id}`, description: node.about, iconPath: icon(node.icon, node.color) });
  }
}

function activate(context) {
  const runs = new Runs(), bar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 0);
  bar.command = 'testRunTracker.show';
  let last = '';
  const refresh = () => {
    runs.runs = listRuns(home(), folders()); // only of the project open in this window
    const run = runs.runs[0];
    if (!run) { bar.hide(); } else {
      const [name] = look(run);
      bar.text = `$(${name}) ${run.kind === 'steps' ? '' : 'Tests '}${summary(run)}`;
      bar.tooltip = `${run.label}\n${run.project}`;
      bar.backgroundColor = name === 'error' ? new vscode.ThemeColor('statusBarItem.errorBackground') : undefined;
      bar.show();
    }
    const text = JSON.stringify(runs.runs, (key, value) => key === 'updated' ? undefined : value) + (run?.status === 'running' ? bar.text : '');
    if (text !== last) { last = text; runs.emitter.fire(); }
  };
  const open = async (file) => {
    if (!fs.existsSync(file)) return vscode.window.showInformationMessage('Nothing was recorded yet.');
    await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(file));
  };
  const timer = setInterval(refresh, 1000);
  context.subscriptions.push(bar, { dispose: () => clearInterval(timer) },
    vscode.window.registerTreeDataProvider('testRunTracker.runs', runs),
    vscode.commands.registerCommand('testRunTracker.show', () => vscode.commands.executeCommand('testRunTracker.runs.focus')),
    vscode.commands.registerCommand('testRunTracker.history', () => open(path.join(home(), 'failures-history.md'))),
    vscode.commands.registerCommand('testRunTracker.failures', (node) => open(path.join(home(), 'runs', node.run.id, 'failures.md'))),
    vscode.commands.registerCommand('testRunTracker.output', (node) => open(path.join(home(), 'runs', node.run.id, 'output.txt'))));
  refresh();
}

module.exports = { activate, deactivate() {}, Runs };
