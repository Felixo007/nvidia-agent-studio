'use strict';

const { EventEmitter } = require('node:events');
const {
  buildStepPrompt,
  buildSystemPrompt,
  buildVerifierPrompt,
  parseAgentResponse,
  parseVerifierResponse
} = require('./agent-protocol');
const {
  listFiles,
  readFile,
  replaceInFile,
  runCommand,
  snapshotWorkspace,
  writeFile
} = require('./workspace');

function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(Object.assign(new Error('Abgebrochen'), { name: 'AbortError' }));
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(Object.assign(new Error('Abgebrochen'), { name: 'AbortError' }));
    }, { once: true });
  });
}

class AgentRuntime extends EventEmitter {
  constructor(store, client) {
    super();
    this.store = store;
    this.client = client;
    this.activeTaskId = null;
    this.controller = null;
    this.shuttingDown = false;
    this.schedulerPending = false;
  }

  notify() {
    this.emit('state-changed', this.store.publicState());
  }

  async startTask(id) {
    const task = this.store.getTask(id);
    if (!task) throw new Error('Aufgabe nicht gefunden.');
    if (task.status === 'complete') throw new Error('Diese Aufgabe ist bereits abgeschlossen.');
    await this.store.patchTask(id, {
      status: 'queued',
      statusReason: 'In Warteschlange',
      pendingApproval: null
    });
    await this.store.addLog(id, 'system', task.stepCount ? 'Aufgabe fortgesetzt.' : 'Aufgabe gestartet.');
    this.notify();
    this.kick();
  }

  async pauseTask(id) {
    const task = this.store.getTask(id);
    if (!task) throw new Error('Aufgabe nicht gefunden.');
    await this.store.patchTask(id, { status: 'paused', statusReason: 'Vom Benutzer pausiert' });
    if (this.activeTaskId === id) this.controller?.abort();
    await this.store.addLog(id, 'system', 'Aufgabe pausiert.');
    this.notify();
  }

  async stopTask(id) {
    const task = this.store.getTask(id);
    if (!task) throw new Error('Aufgabe nicht gefunden.');
    await this.store.patchTask(id, { status: 'stopped', statusReason: 'Vom Benutzer gestoppt', pendingApproval: null });
    if (this.activeTaskId === id) this.controller?.abort();
    await this.store.addLog(id, 'system', 'Aufgabe gestoppt. Sie kann später erneut gestartet werden.');
    this.notify();
  }

  async extendTask(id, amount = 25) {
    const task = this.store.getTask(id);
    if (!task) throw new Error('Aufgabe nicht gefunden.');
    const extra = Math.min(500, Math.max(1, Number(amount) || 25));
    await this.store.patchTask(id, { maxSteps: Math.min(5000, task.maxSteps + extra) });
    await this.store.addLog(id, 'system', `Schrittlimit um ${extra} erhöht.`);
    this.notify();
  }

  async approveCommand(id) {
    const task = this.store.getTask(id);
    const pending = task?.pendingApproval;
    if (!task || task.status !== 'awaiting_approval' || !pending) {
      throw new Error('Für diese Aufgabe wartet kein Befehl auf Freigabe.');
    }
    await this.store.patchTask(id, { status: 'running', statusReason: 'Freigegebenen Befehl ausführen', pendingApproval: null });
    await this.store.addLog(id, 'approval', 'Befehl einmalig freigegeben.', `${pending.program} ${(pending.args || []).join(' ')}`);
    try {
      const result = await runCommand(task.workspaceDir, pending, false);
      await this.store.addLog(id, result.code === 0 ? 'tool' : 'error', `Befehl beendet (Code ${result.code}).`, result.output);
    } catch (error) {
      await this.store.addLog(id, 'error', `Befehl konnte nicht ausgeführt werden: ${error.message}`);
    }
    this.notify();
    this.kick();
  }

  async denyCommand(id) {
    const task = this.store.getTask(id);
    if (!task?.pendingApproval) throw new Error('Keine offene Befehlsfreigabe.');
    const pending = task.pendingApproval;
    await this.store.patchTask(id, { status: 'running', statusReason: 'Befehl abgelehnt; Alternative suchen', pendingApproval: null });
    await this.store.addLog(id, 'approval', 'Befehl abgelehnt.', `${pending.program} ${(pending.args || []).join(' ')}`);
    this.notify();
    this.kick();
  }

  async wakeWaitingTasks() {
    for (const task of this.store.state.tasks) {
      if (task.status === 'waiting_key') {
        task.status = 'queued';
        task.statusReason = 'Neuer aktiver Key verfügbar';
      }
    }
    await this.store.save();
    this.notify();
    this.kick();
  }

  kick() {
    if (this.schedulerPending || this.shuttingDown) return;
    this.schedulerPending = true;
    setImmediate(async () => {
      this.schedulerPending = false;
      if (this.activeTaskId || this.shuttingDown) return;
      const next = this.store.state.tasks.find((task) => task.status === 'queued' || task.status === 'running');
      if (!next) return;
      this.activeTaskId = next.id;
      try {
        await this.processTask(next.id);
      } catch (error) {
        if (error.name !== 'AbortError') {
          await this.store.addLog(next.id, 'error', `Interner Agentenfehler: ${error.message}`);
          const current = this.store.getTask(next.id);
          if (current?.status === 'running') {
            await this.store.patchTask(next.id, { status: 'paused', statusReason: 'Interner Fehler' });
          }
        }
      } finally {
        this.controller = null;
        this.activeTaskId = null;
        this.notify();
        this.kick();
      }
    });
  }

  async processTask(id) {
    await this.store.patchTask(id, { status: 'running', statusReason: 'Agent arbeitet' });
    this.notify();
    let consecutiveErrors = 0;

    while (!this.shuttingDown) {
      const task = this.store.getTask(id);
      if (!task || task.status !== 'running') return;
      if (task.stepCount >= task.maxSteps) {
        await this.store.patchTask(id, { status: 'paused', statusReason: 'Schrittlimit erreicht – prüfen oder erweitern' });
        await this.store.addLog(id, 'system', `Sicherheitslimit von ${task.maxSteps} Schritten erreicht.`);
        return;
      }

      this.controller = new AbortController();
      const recentLogs = (task.logs || []).slice(-14);
      try {
        const response = await this.client.complete([
          { role: 'system', content: buildSystemPrompt(task.permissionMode) },
          { role: 'user', content: buildStepPrompt(task, recentLogs) }
        ], {}, this.controller.signal);

        await this.store.patchTask(id, { stepCount: task.stepCount + 1, statusReason: `Schritt ${task.stepCount + 1} ausführen` });
        consecutiveErrors = 0;
        let decision;
        try {
          decision = parseAgentResponse(response.content);
        } catch (error) {
          await this.store.addLog(id, 'error', `Modellformat ungültig: ${error.message}`, response.content.slice(0, 4000));
          await delay(this.store.state.settings.stepDelayMs, this.controller.signal);
          continue;
        }
        await this.store.addLog(id, 'agent', decision.message, `Aktion: ${decision.action.type}`);
        this.notify();
        const shouldContinue = await this.executeAction(this.store.getTask(id), decision.action);
        this.notify();
        if (!shouldContinue) return;
        await delay(this.store.state.settings.stepDelayMs, this.controller.signal);
      } catch (error) {
        const current = this.store.getTask(id);
        if (error.name === 'AbortError' || !current || current.status !== 'running' || this.shuttingDown) return;
        consecutiveErrors += 1;
        const noKey = error.message.includes('Kein aktiver API-Key');
        await this.store.addLog(id, 'error', error.message, noKey ? 'Füge einen gültigen Key hinzu oder aktiviere einen vorhandenen Key.' : 'Der Agent versucht es mit kontrolliertem Abstand erneut.');
        if (noKey) {
          await this.store.patchTask(id, { status: 'waiting_key', statusReason: 'Wartet auf aktiven API-Key' });
          return;
        }
        const retryMs = Math.min(5 * 60_000, Math.max(error.retryAfterMs || 0, 3000 * (2 ** Math.min(consecutiveErrors, 6))));
        await this.store.patchTask(id, { statusReason: `API-Fehler – neuer Versuch in ${Math.ceil(retryMs / 1000)} s` });
        this.notify();
        await delay(retryMs, this.controller.signal);
      }
    }
  }

  async executeAction(task, action) {
    const id = task.id;
    try {
      switch (action.type) {
        case 'list_files': {
          const result = await listFiles(task.workspaceDir, action.path || '.');
          await this.store.addLog(id, 'tool', `Dateien in ${action.path || '.'} aufgelistet.`, result);
          return true;
        }
        case 'read_file': {
          const result = await readFile(task.workspaceDir, action.path);
          await this.store.addLog(id, 'tool', `${action.path} gelesen.`, result);
          return true;
        }
        case 'write_file': {
          const result = await writeFile(task.workspaceDir, action.path, action.content, false);
          await this.store.addLog(id, 'tool', result);
          return true;
        }
        case 'append_file': {
          const result = await writeFile(task.workspaceDir, action.path, action.content, true);
          await this.store.addLog(id, 'tool', result);
          return true;
        }
        case 'replace_in_file': {
          const result = await replaceInFile(task.workspaceDir, action.path, action.search, action.replacement);
          await this.store.addLog(id, 'tool', result);
          return true;
        }
        case 'run_command': {
          if (task.permissionMode === 'files') {
            await this.store.addLog(id, 'approval', 'Befehl blockiert: Diese Aufgabe erlaubt nur Dateiaktionen.');
            return true;
          }
          if (task.permissionMode === 'ask') {
            await this.store.patchTask(id, {
              status: 'awaiting_approval',
              statusReason: 'Wartet auf Befehlsfreigabe',
              pendingApproval: {
                program: String(action.program || ''),
                args: Array.isArray(action.args) ? action.args.map(String) : [],
                cwd: String(action.cwd || '.'),
                requestedAt: new Date().toISOString()
              }
            });
            return false;
          }
          const result = await runCommand(task.workspaceDir, action, true);
          await this.store.addLog(id, result.code === 0 ? 'tool' : 'error', `Befehl beendet (Code ${result.code}).`, result.output);
          return true;
        }
        case 'wait': {
          const seconds = Math.min(60, Math.max(1, Number(action.seconds) || 5));
          await this.store.addLog(id, 'tool', `Agent wartet ${seconds} Sekunden.`, action.reason || '');
          await delay(seconds * 1000, this.controller.signal);
          return true;
        }
        case 'finish':
          return this.verifyCompletion(task, action);
        default:
          throw new Error(`Aktion nicht unterstützt: ${action.type}`);
      }
    } catch (error) {
      if (error.name === 'AbortError') throw error;
      await this.store.addLog(id, 'error', `Werkzeugfehler bei ${action.type}: ${error.message}`);
      return true;
    }
  }

  async verifyCompletion(task, finishAction) {
    await this.store.patchTask(task.id, { statusReason: 'Abschluss unabhängig prüfen' });
    const snapshot = await snapshotWorkspace(task.workspaceDir);
    try {
      const response = await this.client.complete([
        { role: 'system', content: 'Du bist ein strenger, unabhängiger Ergebnisprüfer. Akzeptiere nur konkrete Nachweise.' },
        { role: 'user', content: buildVerifierPrompt(task, snapshot, finishAction) }
      ], { temperature: 0, max_tokens: Math.min(1024, this.store.state.settings.maxTokens) }, this.controller.signal);
      const verdict = parseVerifierResponse(response.content);
      if (verdict.passed) {
        await this.store.addLog(task.id, 'success', finishAction.summary || 'Aufgabe erfüllt.', verdict.reason);
        await this.store.patchTask(task.id, {
          status: 'complete',
          statusReason: 'Erfolgskriterien geprüft und erfüllt',
          completedAt: new Date().toISOString()
        });
        return false;
      }
      await this.store.addLog(task.id, 'verifier', 'Abschlussprüfung nicht bestanden; Agent arbeitet weiter.', verdict.reason);
      return true;
    } catch (error) {
      if (error.name === 'AbortError') throw error;
      await this.store.addLog(task.id, 'error', `Abschlussprüfung fehlgeschlagen: ${error.message}`);
      return true;
    }
  }

  shutdown() {
    this.shuttingDown = true;
    this.controller?.abort();
  }
}

module.exports = { AgentRuntime, delay };
