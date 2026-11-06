'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('antboxDesktop', {
  shell: process.platform === 'darwin' ? 'mac' : 'win',
  windowControls: {
    minimize: () => ipcRenderer.send('window-control', 'minimize'),
    toggleMaximize: () => ipcRenderer.send('window-control', 'toggle-maximize'),
    close: () => ipcRenderer.send('window-control', 'close'),
    isMaximized: () => ipcRenderer.invoke('window-state'),
    onMaximizedChange: (callback) => {
      ipcRenderer.on('window-state', (_event, state) => callback(state));
    },
  },
  print: {
    listPrinters: () => ipcRenderer.invoke('list-printers'),
    printDocument: (html, options) => ipcRenderer.invoke('print-document', { html, options }),
  },
});
