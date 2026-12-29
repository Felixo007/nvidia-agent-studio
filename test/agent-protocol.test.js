'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseAgentResponse, parseVerifierResponse } = require('../src/lib/agent-protocol');

test('parses a strict agent action', () => {
  const result = parseAgentResponse('{"message":"Ich lege die Datei an.","action":{"type":"write_file","path":"README.md","content":"Hallo"}}');
  assert.equal(result.action.type, 'write_file');
  assert.equal(result.action.path, 'README.md');
});

test('accepts a fenced JSON response from less strict models', () => {
  const result = parseAgentResponse('```json\n{"message":"Prüfen","action":{"type":"list_files","path":"."}}\n```');
  assert.equal(result.action.type, 'list_files');
});

test('rejects unknown tools', () => {
  assert.throws(() => parseAgentResponse('{"message":"x","action":{"type":"delete_everything"}}'), /Unbekannte Aktion/);
});

test('parses verifier verdicts', () => {
  assert.deepEqual(parseVerifierResponse('{"passed":false,"reason":"Tests fehlen."}'), {
    passed: false,
    reason: 'Tests fehlen.'
  });
});
