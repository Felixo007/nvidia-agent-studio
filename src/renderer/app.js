'use strict';

const api = window.agentStudio;
let state = { keys: [], tasks: [], settings: {} };
let selectedTaskId = null;
let settingsInitialized = false;
let toastTimer;

const statusLabels = {
  draft: 'Entwurf',
  queued: 'Warteschlange',
  running: 'Läuft',
  paused: 'Pausiert',
  stopped: 'Gestoppt',
  complete: 'Erfüllt',
  awaiting_approval: 'Freigabe nötig',
  waiting_key: 'Wartet auf Key'
};

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}

function cleanError(error) {
  return String(error?.message || error || 'Unbekannter Fehler')
    .replace(/^Error invoking remote method '[^']+': Error: /, '')
    .replace(/^Error: /, '');
}

function showToast(message, type = 'success') {
  const toast = document.querySelector('#toast');
  toast.textContent = message;
  toast.className = `toast ${type === 'error' ? 'error' : ''} show`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.className = 'toast'; }, 4200);
}

function formatDate(value, includeTime = true) {
  if (!value) return 'Noch nie';
  try {
    return new Intl.DateTimeFormat('de-DE', includeTime
      ? { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }
      : { day: '2-digit', month: '2-digit', year: 'numeric' }).format(new Date(value));
  } catch { return '–'; }
}

function statusChip(status) {
  return `<span class="status ${escapeHtml(status)}">${escapeHtml(statusLabels[status] || status)}</span>`;
}

function setPage(page, focusId) {
  const names = {
    dashboard: ['ARBEITSZENTRALE', 'Übersicht'],
    keys: ['SICHERER ZUGANG', 'API-Keys'],
    tasks: ['AGENTENLAUFZEIT', 'Aufgaben'],
    settings: ['KONFIGURATION', 'Einstellungen']
  };
  document.querySelectorAll('.page').forEach((element) => element.classList.toggle('active', element.id === `page-${page}`));
  document.querySelectorAll('.nav-item').forEach((element) => element.classList.toggle('active', element.dataset.page === page));
  document.querySelector('#page-eyebrow').textContent = names[page]?.[0] || '';
  document.querySelector('#page-title').textContent = names[page]?.[1] || '';
  if (focusId) setTimeout(() => document.getElementById(focusId)?.focus(), 40);
}

function renderStats() {
  const activeKeys = state.keys.filter((key) => key.enabled).length;
  const running = state.tasks.filter((task) => ['running', 'queued'].includes(task.status)).length;
  const complete = state.tasks.filter((task) => task.status === 'complete').length;
  const steps = state.tasks.reduce((sum, task) => sum + Number(task.stepCount || 0), 0);
  document.querySelector('#dashboard-stats').innerHTML = `
    <div class="stat"><small>Aktive Keys</small><strong class="green">${activeKeys}</strong><span>${state.keys.length} sicher gespeichert</span></div>
    <div class="stat"><small>Agenten aktiv</small><strong>${running}</strong><span>eine Aufgabe gleichzeitig</span></div>
    <div class="stat"><small>Erfüllt</small><strong>${complete}</strong><span>mit Abschlussprüfung</span></div>
    <div class="stat"><small>Schritte gesamt</small><strong>${steps}</strong><span>voll protokolliert</span></div>`;
  document.querySelector('#nav-key-count').textContent = state.keys.length;
  document.querySelector('#nav-task-count').textContent = state.tasks.length;
}

function renderRecentTasks() {
  const target = document.querySelector('#recent-tasks');
  if (!state.tasks.length) {
    target.innerHTML = '<div class="recent-empty">Noch keine Aufgabe.<br>Formuliere links dein erstes Ziel.</div>';
    return;
  }
  target.innerHTML = state.tasks.slice(0, 5).map((task) => `
    <button class="recent-item" data-select-task="${task.id}">
      <span class="task-orb">${task.status === 'complete' ? '✓' : '↗'}</span>
      <span><strong>${escapeHtml(task.title)}</strong><small>${task.stepCount} / ${task.maxSteps} Schritte · ${formatDate(task.updatedAt)}</small></span>
      ${statusChip(task.status)}
    </button>`).join('');
}

function renderKeys() {
  const active = state.keys.filter((key) => key.enabled).length;
  document.querySelector('#key-summary').textContent = `${active} aktiv`;
  const target = document.querySelector('#key-list');
  if (!state.keys.length) {
    target.innerHTML = '<div class="empty">Noch keine Keys gespeichert.<br>Importiere links einen oder mehrere NVIDIA-API-Keys.</div>';
    return;
  }
  target.innerHTML = state.keys.map((key) => {
    const cooling = key.cooldownUntil && Date.parse(key.cooldownUntil) > Date.now();
    const status = !key.enabled ? ['off', 'Deaktiviert'] : cooling ? ['paused', 'Sperrzeit'] : ['running', 'Bereit'];
    return `<div class="key-row">
      <span class="key-icon">⌘</span>
      <span class="key-main"><strong>${escapeHtml(key.label)}</strong><small>•••• •••• •••• ${escapeHtml(key.hint)}</small></span>
      <span class="status ${status[0]}">${status[1]}</span>
      <span class="key-meta">Zuletzt<br>${formatDate(key.lastUsedAt)}</span>
      <span class="key-actions">
        <button class="icon-button" title="Key testen" data-action="test-key" data-id="${key.id}">↻</button>
        <button class="icon-button" title="Aktivieren/deaktivieren" data-action="toggle-key" data-id="${key.id}">${key.enabled ? 'Ⅱ' : '▶'}</button>
        <button class="icon-button delete" title="Entfernen" data-action="remove-key" data-id="${key.id}">×</button>
      </span>
    </div>`;
  }).join('');
}

function taskControls(task) {
  const controls = [];
  if (['draft', 'paused', 'stopped', 'waiting_key'].includes(task.status)) {
    controls.push(`<button class="button primary small" data-action="start-task" data-id="${task.id}">${task.stepCount ? 'Fortsetzen' : 'Starten'} ▶</button>`);
  }
  if (['running', 'queued'].includes(task.status)) {
    controls.push(`<button class="button small" data-action="pause-task" data-id="${task.id}">Ⅱ Pausieren</button>`);
  }
  if (!['complete', 'stopped', 'draft'].includes(task.status)) {
    controls.push(`<button class="button danger small" data-action="stop-task" data-id="${task.id}">■ Stoppen</button>`);
  }
  controls.push(`<button class="button small" data-action="extend-task" data-id="${task.id}">+25 Schritte</button>`);
  controls.push(`<button class="button small" data-action="open-workspace" data-id="${task.id}">Ordner öffnen ↗</button>`);
  return controls.join('');
}

function renderTaskList() {
  const target = document.querySelector('#task-list');
  if (!state.tasks.length) {
    target.innerHTML = '<div class="empty">Keine Aufgaben vorhanden.</div>';
    return;
  }
  if (!selectedTaskId || !state.tasks.some((task) => task.id === selectedTaskId)) selectedTaskId = state.tasks[0].id;
  target.innerHTML = state.tasks.map((task) => {
    const progress = Math.min(100, (task.stepCount / Math.max(1, task.maxSteps)) * 100);
    return `<button class="task-card ${task.id === selectedTaskId ? 'active' : ''}" data-select-task="${task.id}">
      <strong>${escapeHtml(task.title)}</strong>${statusChip(task.status)}
      <small>${escapeHtml(task.statusReason)} · ${task.stepCount}/${task.maxSteps}</small>
      <span class="task-progress"><i style="width:${progress}%"></i></span>
    </button>`;
  }).join('');
}

function renderTaskDetail() {
  const target = document.querySelector('#task-detail');
  const task = state.tasks.find((item) => item.id === selectedTaskId);
  if (!task) {
    target.innerHTML = '<div class="empty">Wähle eine Aufgabe aus.</div>';
    return;
  }
  const approval = task.pendingApproval ? `<div class="approval-card">
    <strong>Dieser lokale Befehl wartet auf deine Freigabe</strong>
    <code>${escapeHtml(`${task.pendingApproval.program} ${(task.pendingApproval.args || []).join(' ')}`)}\nArbeitsordner: ${escapeHtml(task.pendingApproval.cwd || '.')}</code>
    <div class="approval-actions">
      <button class="button primary small" data-action="approve-command" data-id="${task.id}">Einmalig freigeben</button>
      <button class="button danger small" data-action="deny-command" data-id="${task.id}">Ablehnen</button>
    </div>
  </div>` : '';
  const logs = (task.logs || []).map((log) => `<div class="log-entry ${escapeHtml(log.kind)}">
    <time>${formatDate(log.at)}</time>
    <div><strong>${escapeHtml(log.message)}</strong>${log.details ? `<pre>${escapeHtml(log.details)}</pre>` : ''}</div>
  </div>`).join('');
  target.innerHTML = `
    <div class="detail-head"><div><p class="eyebrow">AUFGABENDETAIL</p><h3>${escapeHtml(task.title)}</h3></div>${statusChip(task.status)}</div>
    <div class="detail-summary">
      <div class="detail-box"><span>Ziel</span><p>${escapeHtml(task.objective)}</p></div>
      <div class="detail-box"><span>Erfolgskriterien</span><p>${escapeHtml(task.successCriteria || 'Ziel erfüllt und Ergebnis sinnvoll geprüft.')}</p></div>
    </div>
    <div class="detail-box"><span>Aktueller Zustand</span><p>${escapeHtml(task.statusReason)} · ${task.stepCount} von ${task.maxSteps} Schritten · Modus: ${task.permissionMode === 'ask' ? 'Befehle freigeben' : task.permissionMode === 'files' ? 'Nur Dateien' : 'Unbeaufsichtigt'}</p></div>
    <div class="task-controls">${taskControls(task)}</div>
    ${approval}
    <div class="log-title"><h4>Arbeitsprotokoll</h4><span>${(task.logs || []).length} Ereignisse</span></div>
    <div class="log-stream">${logs || '<div class="empty">Noch keine Agentenschritte.</div>'}</div>`;
  const stream = target.querySelector('.log-stream');
  if (stream) stream.scrollTop = stream.scrollHeight;
}

function renderTasks() {
  renderTaskList();
  renderTaskDetail();
}

function renderSettings() {
  if (settingsInitialized) return;
  document.querySelector('#setting-model').value = state.settings.model || '';
  document.querySelector('#setting-base-url').value = state.settings.baseUrl || '';
  document.querySelector('#setting-temperature').value = state.settings.temperature ?? 0.2;
  document.querySelector('#setting-max-tokens').value = state.settings.maxTokens ?? 2048;
  document.querySelector('#setting-max-steps').value = state.settings.defaultMaxSteps ?? 50;
  document.querySelector('#setting-delay').value = state.settings.stepDelayMs ?? 1200;
  document.querySelector('#setting-resume').checked = Boolean(state.settings.resumeOnLaunch);
  document.querySelector('#task-max-steps').value = state.settings.defaultMaxSteps ?? 50;
  settingsInitialized = true;
}

function applyState(nextState) {
  state = nextState;
  renderStats();
  renderRecentTasks();
  renderKeys();
  renderTasks();
  renderSettings();
}

async function runButton(button, action) {
  const original = button.textContent;
  button.disabled = true;
  button.textContent = 'Bitte warten …';
  try {
    await action();
  } catch (error) {
    showToast(cleanError(error), 'error');
  } finally {
    if (button.isConnected) {
      button.disabled = false;
      button.textContent = original;
    }
  }
}

document.addEventListener('click', (event) => {
  const pageButton = event.target.closest('[data-page]');
  if (pageButton) {
    setPage(pageButton.dataset.page, pageButton.dataset.focus);
    return;
  }
  const taskButton = event.target.closest('[data-select-task]');
  if (taskButton) {
    selectedTaskId = taskButton.dataset.selectTask;
    renderTasks();
    setPage('tasks');
    return;
  }
  const button = event.target.closest('[data-action]');
  if (!button) return;
  const id = button.dataset.id;
  const actions = {
    'test-key': async () => {
      const result = await api.testKey(id);
      showToast(`Key funktioniert. Antwort: ${result.response}`);
    },
    'toggle-key': async () => { await api.toggleKey(id); showToast('Key-Status geändert.'); },
    'remove-key': async () => {
      const result = await api.removeKey(id);
      if (result.removed) showToast('Key sicher entfernt.');
    },
    'start-task': async () => { await api.startTask(id); showToast('Aufgabe gestartet.'); },
    'pause-task': async () => { await api.pauseTask(id); showToast('Aufgabe pausiert.'); },
    'stop-task': async () => { await api.stopTask(id); showToast('Aufgabe gestoppt.'); },
    'extend-task': async () => { await api.extendTask(id); showToast('Schrittlimit um 25 erhöht.'); },
    'open-workspace': async () => api.openWorkspace(id),
    'approve-command': async () => { await api.approveCommand(id); showToast('Befehl einmalig freigegeben.'); },
    'deny-command': async () => { await api.denyCommand(id); showToast('Befehl abgelehnt; Agent sucht eine Alternative.'); }
  };
  if (actions[button.dataset.action]) runButton(button, actions[button.dataset.action]);
});

document.querySelector('#task-permission').addEventListener('change', (event) => {
  document.querySelector('#unattended-warning').hidden = event.target.value !== 'unattended';
});

document.querySelector('#task-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const submit = event.submitter;
  await runButton(submit, async () => {
    const result = await api.createTask({
      title: document.querySelector('#task-title').value,
      objective: document.querySelector('#new-objective').value,
      successCriteria: document.querySelector('#task-criteria').value,
      permissionMode: document.querySelector('#task-permission').value,
      maxSteps: document.querySelector('#task-max-steps').value
    });
    selectedTaskId = result.id;
    await api.startTask(result.id);
    event.target.reset();
    document.querySelector('#task-permission').value = 'ask';
    document.querySelector('#task-max-steps').value = state.settings.defaultMaxSteps || 50;
    document.querySelector('#unattended-warning').hidden = true;
    setPage('tasks');
    showToast('Aufgabe angelegt und gestartet.');
  });
});

document.querySelector('#key-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const submit = event.submitter;
  await runButton(submit, async () => {
    const result = await api.addKeys({
      label: document.querySelector('#key-label').value,
      keys: document.querySelector('#key-input').value
    });
    document.querySelector('#key-input').value = '';
    showToast(`${result.added} neue${result.added === 1 ? 'r' : ''} Key${result.added === 1 ? '' : 's'} verschlüsselt gespeichert.`);
  });
});

document.querySelector('#settings-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const submit = event.submitter;
  await runButton(submit, async () => {
    await api.saveSettings({
      model: document.querySelector('#setting-model').value,
      baseUrl: document.querySelector('#setting-base-url').value,
      temperature: document.querySelector('#setting-temperature').value,
      maxTokens: document.querySelector('#setting-max-tokens').value,
      defaultMaxSteps: document.querySelector('#setting-max-steps').value,
      stepDelayMs: document.querySelector('#setting-delay').value,
      resumeOnLaunch: document.querySelector('#setting-resume').checked
    });
    document.querySelector('#settings-status').textContent = `Gespeichert um ${new Date().toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' })}`;
    showToast('Einstellungen gespeichert.');
  });
});

api.onStateChanged(applyState);
api.getState().then(applyState).catch((error) => showToast(cleanError(error), 'error'));
