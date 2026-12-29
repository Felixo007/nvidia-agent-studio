'use strict';

const ACTION_TYPES = new Set([
  'list_files',
  'read_file',
  'write_file',
  'append_file',
  'replace_in_file',
  'run_command',
  'finish',
  'wait'
]);

function stripCodeFence(value) {
  const text = String(value || '').trim();
  const fenced = text.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return fenced ? fenced[1].trim() : text;
}

function extractJson(value) {
  const text = stripCodeFence(value);
  try {
    return JSON.parse(text);
  } catch {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start >= 0 && end > start) return JSON.parse(text.slice(start, end + 1));
    throw new Error('Das Modell hat kein gültiges JSON geliefert.');
  }
}

function parseAgentResponse(value) {
  const parsed = extractJson(value);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Die Agentenantwort muss ein JSON-Objekt sein.');
  }
  if (typeof parsed.message !== 'string' || !parsed.message.trim()) {
    throw new Error('Die Agentenantwort enthält keine verständliche Statusmeldung.');
  }
  if (!parsed.action || typeof parsed.action !== 'object') {
    throw new Error('Die Agentenantwort enthält keine Aktion.');
  }
  if (!ACTION_TYPES.has(parsed.action.type)) {
    throw new Error(`Unbekannte Aktion: ${parsed.action.type || 'leer'}`);
  }
  return {
    message: parsed.message.trim(),
    action: parsed.action
  };
}

function parseVerifierResponse(value) {
  const parsed = extractJson(value);
  if (typeof parsed.passed !== 'boolean' || typeof parsed.reason !== 'string') {
    throw new Error('Die Prüferantwort ist unvollständig.');
  }
  return { passed: parsed.passed, reason: parsed.reason.trim() };
}

function buildSystemPrompt(permissionMode) {
  const commandRule = permissionMode === 'files'
    ? 'run_command ist nicht erlaubt.'
    : permissionMode === 'unattended'
      ? 'run_command ist erlaubt, bleibt aber auf den Aufgabenordner und eine Programmliste begrenzt.'
      : 'run_command darf vorgeschlagen werden, wird aber erst nach menschlicher Freigabe ausgeführt.';

  return `Du bist ein ausdauernder, zielorientierter Arbeitsagent in einer Windows-Desktop-App.
Arbeite in kleinen, überprüfbaren Schritten ausschließlich im bereitgestellten Aufgabenordner.
Behaupte niemals, etwas ausgeführt oder geprüft zu haben, wenn es nicht in den Werkzeugergebnissen steht.
Beende erst, wenn Ziel UND Erfolgskriterien nachweisbar erfüllt sind. ${commandRule}

Antworte ausschließlich als ein JSON-Objekt ohne Markdown:
{"message":"kurzer Status für den Menschen","action":{"type":"..."}}

Pro Antwort ist exakt eine Aktion erlaubt:
- {"type":"list_files","path":"."}
- {"type":"read_file","path":"relativer/pfad.txt"}
- {"type":"write_file","path":"relativer/pfad.txt","content":"vollständiger Inhalt"}
- {"type":"append_file","path":"relativer/pfad.txt","content":"Inhalt"}
- {"type":"replace_in_file","path":"relativer/pfad.txt","search":"exakter alter Text","replacement":"neuer Text"}
- {"type":"run_command","program":"npm","args":["test"],"cwd":"."}
- {"type":"wait","seconds":10,"reason":"warum"}
- {"type":"finish","summary":"Ergebnis","evidence":["konkreter Nachweis"]}

Verwende nur relative Pfade. Lies Dateien vor gezielten Änderungen. Führe nach Möglichkeit Tests aus. Antworte knapp.`;
}

function buildStepPrompt(task, recentLogs) {
  const history = recentLogs.map((entry) => {
    const details = entry.details ? `\n${entry.details}` : '';
    return `[${entry.kind}] ${entry.message}${details}`;
  }).join('\n\n');

  return `AUFGABE: ${task.title}\n\nZIEL:\n${task.objective}\n\nERFOLGSKRITERIEN:\n${task.successCriteria || 'Das Ergebnis erfüllt das beschriebene Ziel und wurde sinnvoll geprüft.'}\n\nSCHRITT: ${task.stepCount + 1} von ${task.maxSteps}\n\nLETZTE EREIGNISSE:\n${history || 'Noch keine Aktionen.'}\n\nWähle jetzt genau den nächsten besten Schritt.`;
}

function buildVerifierPrompt(task, snapshot, finishAction) {
  return `Prüfe streng, ob die Aufgabe tatsächlich abgeschlossen ist. Antworte nur als JSON:
{"passed":true|false,"reason":"konkrete Begründung"}

ZIEL:\n${task.objective}

ERFOLGSKRITERIEN:\n${task.successCriteria || 'Ziel vollständig erfüllt und Ergebnis sinnvoll geprüft.'}

ABSCHLUSSBEHAUPTUNG:\n${finishAction.summary || ''}

ANGEGEBENE NACHWEISE:\n${JSON.stringify(finishAction.evidence || [])}

ARBEITSORDNER-AUSZUG:\n${snapshot}`;
}

module.exports = {
  ACTION_TYPES,
  buildStepPrompt,
  buildSystemPrompt,
  buildVerifierPrompt,
  extractJson,
  parseAgentResponse,
  parseVerifierResponse
};
