import { contextBridge, ipcRenderer, webUtils } from 'electron';

const invoke = (name: string) => (...args: unknown[]) => ipcRenderer.invoke(name, ...args);
const methods = [
  'getSettings', 'setSettings', 'listSessions', 'liveStatuses', 'envErrors', 'loadSession', 'startSession', 'sendMessage', 'interrupt', 'stopSession', 'setMode', 'setModel', 'setEffort',
  'answerPermission', 'renameSession', 'archiveSession', 'deleteSession', 'forkSession', 'contextUsage', 'envInfo', 'testEnvironment', 'listDir',
  'fileSuggestions', 'pickFolder', 'pickFiles', 'readFile', 'openPath', 'showInFolder', 'openTerminal', 'openExternal', 'search', 'windowAction',
];
const api: Record<string, unknown> = {};
for (const m of methods) api[m] = invoke(m);
api.on = (channel: string, cb: (payload: unknown) => void) => {
  const listener = (_e: unknown, payload: unknown) => cb(payload);
  ipcRenderer.on(`ev:${channel}`, listener);
  return () => ipcRenderer.removeListener(`ev:${channel}`, listener);
};
api.pathForFile = (f: File) => webUtils.getPathForFile(f);
contextBridge.exposeInMainWorld('api', api);
