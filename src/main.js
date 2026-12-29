'use strict';

const path = require('node:path');
const fs = require('node:fs/promises');
const { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, safeStorage, shell, Tray } = require('electron');
const { AgentRuntime } = require('./lib/agent-runtime');
const { NvidiaClient } = require('./lib/nvidia-client');
const { Store } = require('./lib/store');

let mainWindow;
let store;
let runtime;
let tray;
let isQuitting = false;
let backgroundNoticeShown = false;
const isSmokeTest = process.argv.includes('--smoke-test');

if (isSmokeTest) {
  const temp = require('node:fs').mkdtempSync(path.join(app.getPath('temp'), 'agent-studio-test-'));
  app.setPath('userData', temp);
}
const hasLock = app.requestSingleInstanceLock();
if (!hasLock) app.quit();

function broadcast() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('state:changed', store.publicState());
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 1050,
    minHeight: 680,
    backgroundColor: '#0b0d0c',
    title: 'NVIDIA Agent Studio',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      devTools: !app.isPackaged
    }
  });
  mainWindow.removeMenu();
  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  if (!isSmokeTest) mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://build.nvidia.com/') || url.startsWith('https://docs.api.nvidia.com/')) {
      shell.openExternal(url);
    }
    return { action: 'deny' };
  });
  mainWindow.on('close', (event) => {
    if (isQuitting) return;
    event.preventDefault();
    mainWindow.hide();
    if (!backgroundNoticeShown && process.platform === 'win32') {
      tray?.displayBalloon({
        title: 'NVIDIA Agent Studio arbeitet weiter',
        content: 'Laufende Aufgaben bleiben im Hintergrund aktiv. Über das Tray-Symbol kannst du die App wieder öffnen.'
      });
      backgroundNoticeShown = true;
    }
  });
  if (isSmokeTest) {
    mainWindow.webContents.once('did-finish-load', async () => {
      try {
        await new Promise((resolve) => setTimeout(resolve, 700));
        const loaded = await mainWindow.webContents.executeJavaScript(
          "document.readyState === 'complete' && document.body.innerText.trim().length > 30"
        );
        if (!loaded) throw new Error('Empty application view');
        const screenshot = await mainWindow.capturePage();
        const target = process.env.AGENT_STUDIO_SMOKE_PATH || path.join(app.getPath('temp'), 'nvidia-agent-studio-smoke.png');
        await fs.writeFile(target, screenshot.toPNG());
        process.stdout.write(`SMOKE_OK ${target}\n`);
        isQuitting = true;
        app.quit();
      } catch (error) {
        process.stderr.write(`SMOKE_FAILED ${error.stack || error.message}\n`);
        isQuitting = true;
        app.exit(1);
      }
    });
  }
}

function createTray() {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#111611"/><path d="M7 9l8 5 9-6M7 16l8 5 10-6M9 23l6 4 8-5" fill="none" stroke="#9ee640" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const icon = nativeImage.createFromDataURL(`data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`).resize({ width: 16, height: 16 });
  tray = new Tray(icon);
  tray.setToolTip('NVIDIA Agent Studio');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Agent Studio öffnen', click: () => { mainWindow?.show(); mainWindow?.focus(); } },
    { type: 'separator' },
    { label: 'Beenden', click: () => { isQuitting = true; app.quit(); } }
  ]));
  tray.on('double-click', () => { mainWindow?.show(); mainWindow?.focus(); });
}

function registerIpc() {
  ipcMain.handle('state:get', () => store.publicState());
  ipcMain.handle('keys:add', async (_event, input) => {
    const added = await store.addKeys(input.label, String(input.keys || '').split(/[\r\n,;]+/));
    await runtime.wakeWaitingTasks();
    broadcast();
    return { added };
  });
  ipcMain.handle('keys:remove', async (_event, id) => {
    const answer = await dialog.showMessageBox(mainWindow, {
      type: 'warning',
      title: 'API-Key entfernen',
      message: 'Diesen verschlüsselten API-Key wirklich entfernen?',
      buttons: ['Abbrechen', 'Entfernen'],
      defaultId: 0,
      cancelId: 0
    });
    if (answer.response !== 1) return { removed: false };
    await store.removeKey(id);
    broadcast();
    return { removed: true };
  });
  ipcMain.handle('keys:toggle', async (_event, id) => {
    await store.toggleKey(id);
    await runtime.wakeWaitingTasks();
    broadcast();
  });
  ipcMain.handle('keys:test', async (_event, id) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 45_000);
    try {
      const response = await runtime.client.testKey(id, controller.signal);
      broadcast();
      return { response };
    } finally {
      clearTimeout(timer);
    }
  });

  ipcMain.handle('settings:save', async (_event, input) => {
    await store.updateSettings(input);
    broadcast();
  });

  ipcMain.handle('tasks:create', async (_event, input) => {
    const task = await store.createTask(input);
    broadcast();
    return { id: task.id };
  });
  ipcMain.handle('tasks:start', async (_event, id) => runtime.startTask(id));
  ipcMain.handle('tasks:pause', async (_event, id) => runtime.pauseTask(id));
  ipcMain.handle('tasks:stop', async (_event, id) => runtime.stopTask(id));
  ipcMain.handle('tasks:extend', async (_event, id) => runtime.extendTask(id, 25));
  ipcMain.handle('tasks:approve', async (_event, id) => runtime.approveCommand(id));
  ipcMain.handle('tasks:deny', async (_event, id) => runtime.denyCommand(id));
  ipcMain.handle('tasks:open-workspace', async (_event, id) => {
    const task = store.getTask(id);
    if (!task) throw new Error('Aufgabe nicht gefunden.');
    const error = await shell.openPath(task.workspaceDir);
    if (error) throw new Error(error);
  });
}

app.whenReady().then(async () => {
  app.setAppUserModelId('local.agentfoundry.nvidia');
  store = new Store(app.getPath('userData'), safeStorage);
  await store.init();
  await store.recoverTasks();
  const client = new NvidiaClient(store);
  runtime = new AgentRuntime(store, client);
  runtime.on('state-changed', broadcast);
  registerIpc();
  createWindow();
  if (!isSmokeTest) createTray();
  runtime.kick();

  app.on('activate', () => {
    if (!mainWindow || mainWindow.isDestroyed()) createWindow();
    else { mainWindow.show(); mainWindow.focus(); }
  });
}).catch((error) => {
  dialog.showErrorBox('NVIDIA Agent Studio konnte nicht starten', error.stack || error.message);
  app.quit();
});

app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
});
app.on('before-quit', () => {
  isQuitting = true;
  runtime?.shutdown();
});
app.on('window-all-closed', () => {});
