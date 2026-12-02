// Packages the built app into release/MyClaude-win32-x64/MyClaude.exe.
// MYCLAUDE_RELEASE_DIR puts it somewhere else, for building a release without
// replacing (or tripping over) the copy that is in use.
import { packager } from '@electron/packager';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const keep = ['/out', '/resources', '/package.json'];
const paths = await packager({
  dir: root,
  out: process.env.MYCLAUDE_RELEASE_DIR || path.join(root, 'release'),
  name: 'MyClaude',
  platform: 'win32',
  arch: 'x64',
  icon: path.join(root, 'resources', 'icon.ico'),
  overwrite: true,
  asar: true,
  prune: true,
  appCopyright: 'Personal tool. Drives the Claude Code CLI.',
  win32metadata: { ProductName: 'MyClaude', FileDescription: 'MyClaude' },
  // Everything the app needs at run time is bundled into out/.
  ignore: (p) => p !== '' && !keep.some((k) => p === k || p.startsWith(k + '/')),
});
console.log('packaged:', paths.join(', '));
