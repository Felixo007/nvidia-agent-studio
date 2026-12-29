'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { listFiles, readFile, replaceInFile, resolveInside, sanitizeProgram, writeFile } = require('../src/lib/workspace');

test('keeps all paths inside the task workspace', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-studio-workspace-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  assert.equal(resolveInside(root, 'src/index.js'), path.join(root, 'src', 'index.js'));
  assert.throws(() => resolveInside(root, '../secret.txt'), /verlässt den Aufgabenordner/);
  assert.throws(() => resolveInside(root, path.resolve(root, 'absolute.txt')), /relative Pfade/);
});

test('supports bounded file operations', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-studio-files-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await writeFile(root, 'notes/result.txt', 'alpha beta');
  assert.equal(await readFile(root, 'notes/result.txt'), 'alpha beta');
  await replaceInFile(root, 'notes/result.txt', 'beta', 'gamma');
  assert.equal(await readFile(root, 'notes/result.txt'), 'alpha gamma');
  assert.match(await listFiles(root, 'notes'), /result\.txt/);
});

test('unattended commands use a narrow program allowlist', () => {
  assert.equal(sanitizeProgram('node', true), 'node');
  assert.throws(() => sanitizeProgram('powershell', true), /nicht erlaubt/);
  assert.throws(() => sanitizeProgram('..\\tool.exe', false), /einfacher Programmname/);
});
