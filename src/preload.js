'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('agentStudio', {
  getState: () => ipcRenderer.invoke('state:get'),
  addKeys: (input) => ipcRenderer.invoke('keys:add', input),
  removeKey: (id) => ipcRenderer.invoke('keys:remove', id),
  toggleKey: (id) => ipcRenderer.invoke('keys:toggle', id),
  testKey: (id) => ipcRenderer.invoke('keys:test', id),
  saveSettings: (input) => ipcRenderer.invoke('settings:save', input),
  createTask: (input) => ipcRenderer.invoke('tasks:create', input),
  startTask: (id) => ipcRenderer.invoke('tasks:start', id),
  pauseTask: (id) => ipcRenderer.invoke('tasks:pause', id),
  stopTask: (id) => ipcRenderer.invoke('tasks:stop', id),
  extendTask: (id) => ipcRenderer.invoke('tasks:extend', id),
  approveCommand: (id) => ipcRenderer.invoke('tasks:approve', id),
  denyCommand: (id) => ipcRenderer.invoke('tasks:deny', id),
  openWorkspace: (id) => ipcRenderer.invoke('tasks:open-workspace', id),
  onStateChanged: (callback) => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('state:changed', listener);
    return () => ipcRenderer.removeListener('state:changed', listener);
  }
});
