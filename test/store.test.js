'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../src/lib/store');

const fakeSafeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: (value) => Buffer.from(`protected:${value}`, 'utf8'),
  decryptString: (buffer) => buffer.toString('utf8').replace(/^protected:/, '')
};

test('stores API keys encrypted and never exposes ciphertext publicly', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-studio-store-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = new Store(root, fakeSafeStorage);
  await store.init();
  const added = await store.addKeys('Test', ['nvapi-example-secret-1234', 'nvapi-example-secret-1234']);
  assert.equal(added, 1);
  assert.equal(store.decryptKey(store.state.keys[0].id), 'nvapi-example-secret-1234');
  assert.equal(store.publicState().keys[0].encryptedKey, undefined);
  const persisted = await fs.readFile(path.join(root, 'state.json'), 'utf8');
  assert.doesNotMatch(persisted, /nvapi-example-secret-1234/);
});

test('creates a durable isolated workspace for every task', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-studio-task-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = new Store(root, fakeSafeStorage);
  await store.init();
  const task = await store.createTask({ objective: 'Erzeuge eine Datei.', permissionMode: 'ask', maxSteps: 12 });
  const stat = await fs.stat(task.workspaceDir);
  assert.equal(stat.isDirectory(), true);
  assert.equal(task.maxSteps, 12);
  assert.equal(task.status, 'draft');
});
