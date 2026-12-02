// Small JSON-file stores under the app's data folder.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { EnvInfo, Settings } from '@shared/types';

export class JsonFile<T extends object> {
  value: T;
  constructor(private file: string, defaults: T) {
    let loaded: Partial<T> = {};
    try {
      loaded = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {}
    this.value = { ...defaults, ...loaded };
  }
  save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = this.file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(this.value, null, 2));
      fs.renameSync(tmp, this.file);
    } catch (e) {
      console.error('could not save', this.file, e);
    }
  }
}

/** A first name to greet the user by. Asks git, so it is only called when no name has been saved yet. */
export function guessName(): string {
  try {
    const n = execFileSync('git', ['config', '--global', 'user.name'], { encoding: 'utf8', windowsHide: true, timeout: 3000 }).trim();
    if (n) return n.split(/\s+/)[0];
  } catch {}
  const u = process.env.USERNAME || os.userInfo().username || 'there';
  const first = u.replace(/([a-z])([A-Z])/g, '$1 $2').split(/[\s._-]+/)[0];
  return first ? first[0].toUpperCase() + first.slice(1) : 'there';
}

export function defaultSettings(): Settings {
  return {
    displayName: '',
    environments: [{ id: 'local', kind: 'local', name: 'Local' }],
    defaultEnvId: 'local',
    defaultModel: null,
    defaultEffort: null,
    defaultMode: 'default',
    allowBypass: false,
    groupBy: 'date',
    panelOpen: true,
    sidebarOpen: true,
    lastFolder: {},
    recentFolders: {},
    sshPath: null,
    showThinking: true,
    autoContinue: true,
    notify: true,
  };
}

export interface AppState {
  archived: Record<string, boolean>;
  /** Which environment a session we started belongs to (remote sessions are not discoverable otherwise until indexed). */
  envOf: Record<string, string>;
  envInfo: Record<string, EnvInfo>;
  /** Where the window was when it was last closed. */
  window?: { x: number; y: number; width: number; height: number; maximized: boolean };
}
export const defaultState = (): AppState => ({ archived: {}, envOf: {}, envInfo: {} });
