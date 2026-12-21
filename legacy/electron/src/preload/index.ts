import { contextBridge, ipcRenderer } from 'electron';
import type { BrowserApi, BrowserCommand, BrowserState, ComponentsState } from '../shared/types';

const api: BrowserApi = {
  initialState: () => ipcRenderer.invoke('browser:state'),
  command: (command: BrowserCommand) => ipcRenderer.invoke('browser:command', command),
  setViewport: bounds => ipcRenderer.send('browser:viewport', bounds),
  onState: listener => {
    const callback = (_event: Electron.IpcRendererEvent, state: BrowserState) => listener(state);
    ipcRenderer.on('browser:state', callback);
    return () => ipcRenderer.removeListener('browser:state', callback);
  },
  managerState: () => ipcRenderer.invoke('manager:state'),
  managerActivate: version => ipcRenderer.invoke('manager:activate', version),
  managerLaunch: headless => ipcRenderer.invoke('manager:launch', headless),
  managerLaunchRemote: headless => ipcRenderer.invoke('manager:launch-remote', headless),
  managerStop: id => ipcRenderer.invoke('manager:stop', id),
  flightEvents: target => ipcRenderer.invoke('flight:events', target),
  flightKeyframe: (name, target) => ipcRenderer.invoke('flight:keyframe', name, target),
  managerPersonas: () => ipcRenderer.invoke('manager:personas'),
  managerCreatePersona: spec => ipcRenderer.invoke('manager:create-persona', spec),
  managerValidatePersona: id => ipcRenderer.invoke('manager:validate-persona', id),
  managerLaunchPersona: (id, headless) => ipcRenderer.invoke('manager:launch-persona', id, headless),
  managerAuditPersona: id => ipcRenderer.invoke('manager:audit-persona', id),
  managerDeletePersona: id => ipcRenderer.invoke('manager:delete-persona', id),
  managerLaunchContainer: (spec, source) => ipcRenderer.invoke('manager:launch-container', spec, source),
  managerContainerSnapshot: id => ipcRenderer.invoke('manager:container-snapshot', id),
  managerContainerSnapshots: id => ipcRenderer.invoke('manager:container-snapshots', id),
  managerContainerRestoreLatest: id => ipcRenderer.invoke('manager:container-restore-latest', id),
  managerContainerRestore: (id, snapshotId) => ipcRenderer.invoke('manager:container-restore', id, snapshotId),
  managerContainerShape: (id, options) => ipcRenderer.invoke('manager:container-shape', id, options),
  componentsState: () => ipcRenderer.invoke('components:state'),
  componentStart: id => ipcRenderer.invoke('components:start', id),
  componentStop: () => ipcRenderer.invoke('components:stop'),
  onComponents: listener => {
    const callback = (_event: Electron.IpcRendererEvent, state: ComponentsState) => listener(state);
    ipcRenderer.on('components:state', callback);
    return () => ipcRenderer.removeListener('components:state', callback);
  }
};

contextBridge.exposeInMainWorld('browserApi', api);
ipcRenderer.on('browser:focus-address', () => window.dispatchEvent(new Event('browser:focus-address')));
