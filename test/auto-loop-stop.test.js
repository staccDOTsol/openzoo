import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const grokuiUrl = pathToFileURL(path.join(root, 'lib/grokui.mjs')).href;

// grokui.mjs starts background timers, so exercise its exported guards in a
// short-lived child that exits immediately. HOME is a temp dir so saveThreads
// never touches the real ~/.openzoo store.
function runGrokui(script) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'oz-autoloop-'));
  const code = `
import assert from 'node:assert/strict';
const g = await import(${JSON.stringify(grokuiUrl)});
const dir = ${JSON.stringify(home)};
${script}
process.exit(0);
`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    env: { ...process.env, HOME: home, OPENZOO_NO_OPEN: '1' },
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(r.status, 0, `grokui guard child failed (status ${r.status}): ${r.stderr || r.stdout}`);
}

test('Auto never injects Ask-mode WRITE:/RUN: directives into Claude Code', () => {
  runGrokui(`
    assert.equal(g.isAskHarnessInjection(g.AUTO_DIRECTIVE), true);
    assert.equal(g.isAskHarnessInjection(g.NUDGE), true);
    assert.equal(g.isAskHarnessInjection(g.AUTO_CONTINUE), true);
    assert.equal(g.isAskHarnessInjection('fix the parser bug'), false);
    const t = { runMode: 'auto', history: [], messages: [], memory: [], todos: [] };
    assert.equal(g.autoClaudePrompt(t, g.AUTO_DIRECTIVE), '');
    assert.equal(g.autoClaudePrompt(t, g.NUDGE), '');
    assert.equal(g.autoClaudePrompt(t, 'fix the parser bug'), 'fix the parser bug');
    const stopped = { runMode: 'auto', history: [], messages: [] };
    assert.equal(g.enqueueAutoHop(stopped, 'tid', g.AUTO_DIRECTIVE, () => {}), false);
    assert.equal(stopped.autoStopped, true);
    const nudged = { runMode: 'auto', history: [], messages: [] };
    assert.equal(g.enqueueAutoHop(nudged, 'tid', g.NUDGE, () => {}), false);
    assert.equal(nudged.autoStopped, true);
  `);
});

test('Auto parks on failed exec output and repeated identical commands', () => {
  runGrokui(`
    assert.equal(g.shouldKeepAuto({ runMode: 'auto' }, 'still working', 'x'), true);
    assert.equal(g.shouldKeepAuto({ runMode: 'auto', autoStopped: true }, 'still working', 'x'), false);
    assert.equal(g.shouldKeepAuto({ runMode: 'auto', lastRunFailed: true }, 'still working', 'x'), false);
    assert.equal(g.shouldKeepAuto({ runMode: 'auto' }, 'bash: foo: command not found', 'x'), false);
    const t = { runMode: 'auto' };
    assert.equal(g.rememberAutoCommand(t, 'ls -la'), 1);
    assert.equal(g.rememberAutoCommand(t, 'ls -la'), 2);
    assert.equal(g.identicalCommandCapped(t), true);
    assert.equal(g.shouldKeepAuto(t, 'still working', 'x'), false);
  `);
});

test('RUN: WRITE: is refused instead of being bashed as a shell command', () => {
  runGrokui(`
    assert.equal(g.parseRun('RUN: WRITE:5d_chess.py'), null);
    assert.equal(g.parseRun('RUN: READ:README.md'), null);
    assert.equal(g.parseRun('RUN: echo hi'), 'echo hi');
    const t = { runMode: 'auto', history: [], messages: [] };
    const res = g.applyWriteDirective(null, 'WRITE:foo.txt | hello', dir);
    assert.match(res, /^Wrote foo\\.txt/);
    assert.equal((await import('node:fs')).readFileSync(dir + '/foo.txt', 'utf8').trim(), 'hello');
  `);
});
