'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const DEFAULT_SETTINGS = Object.freeze({
  baseUrl: 'https://integrate.api.nvidia.com/v1/chat/completions',
  model: 'nvidia/llama-3.1-nemotron-nano-8b-v1',
  temperature: 0.2,
  maxTokens: 2048,
  defaultMaxSteps: 50,
  stepDelayMs: 1200,
  resumeOnLaunch: true
});

function now() {
  return new Date().toISOString();
}

class Store {
  constructor(dataDir, safeStorage) {
    this.dataDir = dataDir;
    this.file = path.join(dataDir, 'state.json');
    this.workspacesDir = path.join(dataDir, 'workspaces');
    this.safeStorage = safeStorage;
    this.state = null;
    this.writeQueue = Promise.resolve();
  }

  async init() {
    await fs.mkdir(this.workspacesDir, { recursive: true });
    try {
      this.state = JSON.parse(await fs.readFile(this.file, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') {
        const backup = `${this.file}.broken-${Date.now()}`;
        await fs.rename(this.file, backup).catch(() => {});
      }
      this.state = { version: 1, keys: [], tasks: [], settings: { ...DEFAULT_SETTINGS } };
    }
    this.state.keys ||= [];
    this.state.tasks ||= [];
    this.state.settings = { ...DEFAULT_SETTINGS, ...(this.state.settings || {}) };
    await this.save();
  }

  save() {
    this.writeQueue = this.writeQueue.then(async () => {
      const temp = `${this.file}.tmp`;
      await fs.writeFile(temp, JSON.stringify(this.state, null, 2), 'utf8');
      await fs.rename(temp, this.file);
    });
    return this.writeQueue;
  }

  publicState() {
    return {
      settings: { ...this.state.settings },
      keys: this.state.keys.map(({ encryptedKey, ...key }) => ({ ...key })),
      tasks: this.state.tasks.map((task) => ({
        ...task,
        logs: (task.logs || []).slice(-250)
      }))
    };
  }

  async addKeys(label, rawKeys) {
    if (!this.safeStorage.isEncryptionAvailable()) {
      throw new Error('Windows-Schlüsselschutz ist momentan nicht verfügbar. Keys wurden nicht gespeichert.');
    }
    const candidates = [...new Set(rawKeys.map((value) => String(value).trim()).filter(Boolean))];
    if (!candidates.length) throw new Error('Bitte mindestens einen API-Key eingeben.');
    if (candidates.some((value) => value.length < 12 || value.length > 1000)) {
      throw new Error('Mindestens ein API-Key hat eine unplausible Länge.');
    }
    const existingFingerprints = new Set(this.state.keys.map((key) => key.fingerprint));
    let added = 0;
    for (const secret of candidates) {
      const fingerprint = crypto.createHash('sha256').update(secret).digest('hex');
      if (existingFingerprints.has(fingerprint)) continue;
      const encrypted = this.safeStorage.encryptString(secret).toString('base64');
      this.state.keys.push({
        id: crypto.randomUUID(),
        label: candidates.length === 1 ? String(label || 'NVIDIA Key').trim() : `${String(label || 'NVIDIA Key').trim()} ${added + 1}`,
        hint: secret.slice(-4),
        fingerprint,
        encryptedKey: encrypted,
        enabled: true,
        createdAt: now(),
        lastUsedAt: null,
        cooldownUntil: null,
        errorCount: 0,
        lastError: null
      });
      existingFingerprints.add(fingerprint);
      added += 1;
    }
    await this.save();
    return added;
  }

  decryptKey(id) {
    const key = this.state.keys.find((item) => item.id === id);
    if (!key) throw new Error('API-Key nicht gefunden.');
    return this.safeStorage.decryptString(Buffer.from(key.encryptedKey, 'base64'));
  }

  async removeKey(id) {
    this.state.keys = this.state.keys.filter((item) => item.id !== id);
    await this.save();
  }

  async toggleKey(id) {
    const key = this.state.keys.find((item) => item.id === id);
    if (!key) throw new Error('API-Key nicht gefunden.');
    key.enabled = !key.enabled;
    key.cooldownUntil = null;
    await this.save();
  }

  selectKey() {
    const timestamp = Date.now();
    const candidates = this.state.keys
      .filter((key) => key.enabled && (!key.cooldownUntil || Date.parse(key.cooldownUntil) <= timestamp))
      .sort((a, b) => Date.parse(a.lastUsedAt || 0) - Date.parse(b.lastUsedAt || 0));
    return candidates[0] || null;
  }

  async recordKeyResult(id, result) {
    const key = this.state.keys.find((item) => item.id === id);
    if (!key) return;
    key.lastUsedAt = now();
    if (result.ok) {
      key.errorCount = 0;
      key.lastError = null;
      key.cooldownUntil = null;
    } else {
      key.errorCount += 1;
      key.lastError = String(result.error || 'Unbekannter Fehler').slice(0, 300);
      if (result.disable) key.enabled = false;
      if (result.cooldownMs) key.cooldownUntil = new Date(Date.now() + result.cooldownMs).toISOString();
    }
    await this.save();
  }

  async updateSettings(input) {
    const baseUrl = String(input.baseUrl || '').trim();
    if (!baseUrl.startsWith('https://')) throw new Error('Die API-Adresse muss HTTPS verwenden.');
    const parsed = new URL(baseUrl);
    if (!parsed.hostname) throw new Error('Ungültige API-Adresse.');
    const model = String(input.model || '').trim();
    if (!model) throw new Error('Bitte ein Modell angeben.');
    this.state.settings = {
      baseUrl,
      model,
      temperature: Math.min(1, Math.max(0, Number(input.temperature ?? 0.2))),
      maxTokens: Math.min(8192, Math.max(128, Math.round(Number(input.maxTokens || 2048)))),
      defaultMaxSteps: Math.min(1000, Math.max(1, Math.round(Number(input.defaultMaxSteps || 50)))),
      stepDelayMs: Math.min(60_000, Math.max(250, Math.round(Number(input.stepDelayMs || 1200)))),
      resumeOnLaunch: Boolean(input.resumeOnLaunch)
    };
    await this.save();
  }

  async createTask(input) {
    const objective = String(input.objective || '').trim();
    if (!objective) throw new Error('Bitte ein Ziel für die Aufgabe eingeben.');
    const id = crypto.randomUUID();
    const workspaceDir = path.join(this.workspacesDir, id);
    await fs.mkdir(workspaceDir, { recursive: true });
    const task = {
      id,
      title: String(input.title || objective.slice(0, 60) || 'Neue Aufgabe').trim(),
      objective,
      successCriteria: String(input.successCriteria || '').trim(),
      permissionMode: ['files', 'ask', 'unattended'].includes(input.permissionMode) ? input.permissionMode : 'ask',
      status: 'draft',
      statusReason: 'Bereit zum Start',
      stepCount: 0,
      maxSteps: Math.min(1000, Math.max(1, Math.round(Number(input.maxSteps || this.state.settings.defaultMaxSteps)))),
      workspaceDir,
      pendingApproval: null,
      logs: [],
      createdAt: now(),
      updatedAt: now(),
      completedAt: null
    };
    this.state.tasks.unshift(task);
    await this.save();
    return task;
  }

  getTask(id) {
    return this.state.tasks.find((task) => task.id === id) || null;
  }

  async patchTask(id, patch) {
    const task = this.getTask(id);
    if (!task) throw new Error('Aufgabe nicht gefunden.');
    Object.assign(task, patch, { updatedAt: now() });
    await this.save();
    return task;
  }

  async addLog(id, kind, message, details = '') {
    const task = this.getTask(id);
    if (!task) return;
    task.logs ||= [];
    task.logs.push({
      id: crypto.randomUUID(),
      at: now(),
      kind,
      message: String(message).slice(0, 1000),
      details: String(details || '').slice(0, 15_000)
    });
    if (task.logs.length > 500) task.logs = task.logs.slice(-500);
    task.updatedAt = now();
    await this.save();
  }

  async recoverTasks() {
    if (!this.state.settings.resumeOnLaunch) return;
    for (const task of this.state.tasks) {
      if (task.status === 'running' || task.status === 'queued') {
        task.status = 'queued';
        task.statusReason = 'Nach App-Neustart wieder aufgenommen';
      }
    }
    await this.save();
  }
}

module.exports = { DEFAULT_SETTINGS, Store };
