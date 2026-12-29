'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { AgentRuntime } = require('../src/lib/agent-runtime');
const { Store } = require('../src/lib/store');

const fakeSafeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: (value) => Buffer.from(value, 'utf8'),
  decryptString: (buffer) => buffer.toString('utf8')
};

async function waitFor(predicate, timeoutMs = 2000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Zeitüberschreitung im Laufzeittest.');
}

test('runs a persistent task through file creation and independent completion verification', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-studio-runtime-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = new Store(root, fakeSafeStorage);
  await store.init();
  store.state.settings.stepDelayMs = 1;
  const task = await store.createTask({
    title: 'Integrationslauf',
    objective: 'Lege result.txt an.',
    successCriteria: 'result.txt enthält fertig.',
    permissionMode: 'files',
    maxSteps: 5
  });

  let workerCalls = 0;
  const client = {
    complete: async (messages) => {
      if (messages[0].content.includes('Ergebnisprüfer')) {
        return { content: '{"passed":true,"reason":"result.txt ist im Arbeitsordner nachgewiesen."}' };
      }
      workerCalls += 1;
      if (workerCalls === 1) {
        return { content: '{"message":"Ich erstelle das Ergebnis.","action":{"type":"write_file","path":"result.txt","content":"fertig"}}' };
      }
      return { content: '{"message":"Ziel ist erfüllt.","action":{"type":"finish","summary":"result.txt erstellt","evidence":["result.txt enthält fertig"]}}' };
    }
  };
  const runtime = new AgentRuntime(store, client);
  t.after(() => runtime.shutdown());
  await runtime.startTask(task.id);
  await waitFor(() => store.getTask(task.id).status === 'complete');
  assert.equal(await fs.readFile(path.join(task.workspaceDir, 'result.txt'), 'utf8'), 'fertig');
  assert.equal(store.getTask(task.id).stepCount, 2);
  assert.match(store.getTask(task.id).statusReason, /geprüft und erfüllt/);
});
