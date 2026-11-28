'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const { promisify } = require('node:util');
const { parseGitNumstat, parseGitStatusPorcelain } = require('../src/core/git');
const { captureGitEnd, captureGitStart } = require('../src/vscode/gitSnapshot');
const { createTempWorkspace, removeTempDir } = require('./helpers');

const execFileAsync = promisify(execFile);

test('parseGitNumstat handles binary rows (-\\t-\\tpath) and renames without NaN', () => {
  const sample = [
    '12\t3\tsrc\\core\\app.js',
    '-\t-\t.vibelog/media/shot_1.png',
    '4\t1\tsrc/{old.js => new.js}',
  ].join('\n');

  const res = parseGitNumstat(sample);
  assert.equal(res.linesAdded, 16);
  assert.equal(res.linesRemoved, 4);
  assert.equal(Number.isNaN(res.linesAdded), false);
  assert.equal(Number.isNaN(res.linesRemoved), false);
  assert.deepEqual(res.filesTouched, [
    '.vibelog/media/shot_1.png',
    'src/core/app.js',
    'src/new.js',
  ]);
});

test('parseGitStatusPorcelain distinguishes untracked and modified files', () => {
  const stdout = [' M src\\app.js', '?? notes/todo.txt', 'R  a.js -> b.js'].join('\n');
  const status = parseGitStatusPorcelain(stdout);
  assert.equal(status.dirty, true);
  assert.deepEqual(status.untracked, ['notes/todo.txt']);
  assert.deepEqual(status.changedFiles, ['b.js', 'src/app.js']);
});

test('captureGitStart and captureGitEnd degrade cleanly on non-git folder, missing git, and untrusted workspace', async () => {
  const ws = await createTempWorkspace();
  try {
    const nonGitStart = await captureGitStart(ws, { isTrusted: true });
    assert.equal(nonGitStart.branch, null);
    assert.equal(nonGitStart.head_before, null);
    assert.equal(nonGitStart.dirty_baseline, null);

    const missingBin = await captureGitStart(ws, { isTrusted: true, gitBin: 'nonexistent-git-exe-999' });
    assert.equal(missingBin.branch, null);

    const untrusted = await captureGitEnd(ws, nonGitStart, { isTrusted: false });
    assert.equal(untrusted.branch, null);
  } finally {
    await removeTempDir(ws);
  }
});

test('captureGitStart and captureGitEnd handle unborn HEAD and committed changes cleanly', async () => {
  const ws = await createTempWorkspace();
  try {
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: ws, windowsHide: true });
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: ws, windowsHide: true });
    await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: ws, windowsHide: true });

    // Unborn HEAD (0 commits) with 1 untracked file
    await fs.writeFile(path.join(ws, 'draft.txt'), 'hello\n', 'utf8');
    const unbornStart = await captureGitStart(ws, { isTrusted: true });
    assert.equal(unbornStart.branch, 'main');
    assert.equal(unbornStart.head_before, null);
    assert.equal(unbornStart.dirty_baseline, true);
    assert.deepEqual(unbornStart.untracked_before, ['draft.txt']);

    // Stage file and check unborn HEAD end snapshot
    await execFileAsync('git', ['add', 'draft.txt'], { cwd: ws, windowsHide: true });
    const unbornEnd = await captureGitEnd(ws, unbornStart, { isTrusted: true });
    assert.equal(unbornEnd.head_after, null);
    assert.deepEqual(unbornEnd.files_touched, ['draft.txt']);
    assert.equal(unbornEnd.lines_added, 1);
    assert.equal(unbornEnd.lines_removed, 0);

    // Commit baseline, then start & end a normal session with edits + binary file
    await execFileAsync('git', ['commit', '-m', 'init'], { cwd: ws, windowsHide: true });
    const startSnap = await captureGitStart(ws, { isTrusted: true });
    assert.equal(startSnap.dirty_baseline, false);
    assert.ok(startSnap.head_before);

    await fs.writeFile(path.join(ws, 'draft.txt'), 'hello\nworld\n', 'utf8');
    await fs.writeFile(path.join(ws, 'image.bin'), Buffer.from([0, 1, 2, 3, 4]));
    await execFileAsync('git', ['add', 'draft.txt', 'image.bin'], { cwd: ws, windowsHide: true });
    await execFileAsync('git', ['commit', '-m', 'update'], { cwd: ws, windowsHide: true });

    const endSnap = await captureGitEnd(ws, startSnap, { isTrusted: true });
    assert.notEqual(endSnap.head_after, startSnap.head_before);
    assert.deepEqual(endSnap.files_touched, ['draft.txt', 'image.bin']);
    assert.equal(endSnap.lines_added, 1);
    assert.equal(endSnap.lines_removed, 0);
  } finally {
    await removeTempDir(ws);
  }
});
