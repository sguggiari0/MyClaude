// Files offered for @-completion in a session's folder.
import fs from 'node:fs';
import path from 'node:path';

/** Folders that hold what is built or downloaded rather than written. */
const SKIP = new Set(['.git', 'node_modules', '.venv', '__pycache__', 'dist', 'out', 'build', '.next', 'target']);
export const MAX_FILES = 15_000;
const MAX_DEPTH = 8;
/** Folders read at the same time. */
const BATCH = 24;

/**
 * Files under a folder as forward-slash relative paths. Level by level, so that when a tree is
 * too large to list in full it is the files nearest the top that are kept, and without blocking:
 * the same process is relaying live sessions to the window.
 */
export async function walkFiles(root: string, max = MAX_FILES): Promise<string[]> {
  const files: string[] = [];
  let level: { dir: string; rel: string }[] = [{ dir: root, rel: '' }];
  for (let depth = 0; level.length && depth <= MAX_DEPTH; depth++) {
    const next: { dir: string; rel: string }[] = [];
    for (let i = 0; i < level.length; i += BATCH) {
      const batch = level.slice(i, i + BATCH);
      const listed = await Promise.all(batch.map((d) => fs.promises.readdir(d.dir, { withFileTypes: true }).catch(() => [] as fs.Dirent[])));
      for (let k = 0; k < batch.length; k++) {
        for (const e of listed[k]) {
          const rel = batch[k].rel ? `${batch[k].rel}/${e.name}` : e.name;
          if (e.isDirectory()) {
            if (!SKIP.has(e.name)) next.push({ dir: path.join(batch[k].dir, e.name), rel });
          } else {
            files.push(rel);
            if (files.length >= max) return files;
          }
        }
      }
    }
    level = next;
  }
  return files;
}

/** The best matches for what has been typed after `@`: by file name first, then anywhere in the path. */
export function rank(files: string[], query: string, limit = 20): string[] {
  const ql = query.toLowerCase();
  const scored: [number, string][] = [];
  for (const f of files) {
    const fl = f.toLowerCase();
    const base = fl.slice(fl.lastIndexOf('/') + 1);
    let s = -1;
    if (!ql) s = f.split('/').length;
    else if (base.startsWith(ql)) s = 0;
    else if (base.includes(ql)) s = 1;
    else if (fl.includes(ql)) s = 2;
    if (s >= 0) scored.push([s * 1000 + f.length, f]);
  }
  return scored
    .sort((a, b) => a[0] - b[0])
    .slice(0, limit)
    .map((x) => x[1]);
}

const lists = new Map<string, { at: number; files: Promise<string[]> }>();

/**
 * One listing per folder, shared by everyone who asks while it is being made and for a while
 * after: every keystroke after `@` asks. A listing that failed is not kept.
 */
export function cachedFiles(key: string, ttlMs: number, load: () => Promise<string[]>): Promise<string[]> {
  const hit = lists.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.files;
  const entry = { at: Date.now(), files: load() };
  lists.set(key, entry);
  entry.files.catch(() => {
    if (lists.get(key) === entry) lists.delete(key);
  });
  return entry.files;
}
