const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');

const IGNORED = new Set([
  '.git', 'node_modules', 'dist', 'build', 'coverage', '.next', '.nuxt',
  '.venv', 'venv', '__pycache__', '.pytest_cache', '.mypy_cache', '.turbo',
  'vendor', 'target', 'out', '.idea', '.vscode'
]);
const IMPORTANT_FILES = [
  'AGENTS.md', 'README.md', 'package.json', 'pyproject.toml', 'Cargo.toml',
  'go.mod', 'requirements.txt', 'Pipfile', 'tsconfig.json', 'vite.config.ts',
  'vite.config.js', 'next.config.js', 'next.config.ts', 'next.config.mjs',
  'electron/main.cjs', 'src/main.tsx', 'src/App.tsx', 'app.py', 'main.py'
];
const MAX_FILE_BYTES = 24 * 1024;
const MAX_CONTEXT_CHARS = 42 * 1024;
const MAX_TREE_ENTRIES = 220;

function inside(root, target) {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function resolveWorkspacePath(rootPath, relativePath = '') {
  if (typeof relativePath !== 'string' || path.isAbsolute(relativePath)) {
    throw new Error('Use a project-relative path.');
  }
  const root = fsSync.realpathSync.native(path.resolve(rootPath));
  let target = path.resolve(root, relativePath || '.');
  // Resolve the nearest existing ancestor so symlinks cannot escape the workspace.
  let current = target;
  const tail = [];
  while (true) {
    try {
      fsSync.lstatSync(current);
      break;
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
      const parent = path.dirname(current);
      if (parent === current) throw new Error('Unable to resolve workspace path.');
      tail.unshift(path.basename(current));
      current = parent;
    }
  }
  const real = fsSync.realpathSync.native(current);
  target = path.join(real, ...tail);
  if (!inside(root, target)) throw new Error('Context path must remain inside the selected project.');
  return { root, target };
}

async function readBoundedFile(root, relativePath) {
  let target;
  try { target = resolveWorkspacePath(root, relativePath).target; } catch { return null; }
  let stat;
  try { stat = await fs.stat(target); } catch { return null; }
  if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return null;
  try {
    const content = await fs.readFile(target, 'utf8');
    if (content.includes('\0')) return null;
    return content.length > MAX_FILE_BYTES ? content.slice(0, MAX_FILE_BYTES) : content;
  } catch { return null; }
}

async function buildTree(root, startPath = '') {
  const { target } = resolveWorkspacePath(root, startPath);
  const entries = [];
  async function walk(dir, rel) {
    if (entries.length >= MAX_TREE_ENTRIES) return;
    let children;
    try { children = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    children.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
    for (const child of children) {
      if (entries.length >= MAX_TREE_ENTRIES) break;
      if (child.name.startsWith('.') || IGNORED.has(child.name)) continue;
      // Do not follow symbolic links, even when they point back into the project.
      if (child.isSymbolicLink()) continue;
      const childRel = path.join(rel, child.name).replace(/\\/g, '/');
      entries.push(`${child.isDirectory() ? '📁' : '📄'} ${childRel}${child.isDirectory() ? '/' : ''}`);
      if (child.isDirectory()) await walk(path.join(dir, child.name), childRel);
    }
  }
  await walk(target, startPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, ''));
  return { entries, truncated: entries.length >= MAX_TREE_ENTRIES };
}

async function buildProjectContext(rootPath, options = {}) {
  const root = fsSync.realpathSync.native(path.resolve(rootPath));
  const focus = typeof options.path === 'string' ? options.path : '';
  const focusLabel = focus ? focus.replace(/\\/g, '/') : '.';
  const { target: focusTarget } = resolveWorkspacePath(root, focus);
  const tree = await buildTree(root, focus);
  const sections = [
    `PROJECT ROOT: ${root}`,
    `FOCUSED PATH: ${focusLabel}`,
    '',
    'PROJECT TREE (bounded; generated/dependency folders and hidden entries omitted):',
    tree.entries.length ? tree.entries.join('\n') : '(No visible entries found.)'
  ];
  if (tree.truncated) sections.push(`(Tree truncated at ${MAX_TREE_ENTRIES} entries.)`);

  const candidates = focus
    ? IMPORTANT_FILES.filter(p => p.startsWith(`${focus.replace(/\\/g, '/').replace(/\/$/, '')}/`)).map(p => p)
    : IMPORTANT_FILES;
  // Include root instructions and manifests even when a subdirectory is focused.
  const files = [...new Set(['AGENTS.md', 'README.md', ...candidates])];
  let used = sections.join('\n').length;
  const included = [];
  for (const rel of files) {
    if (used >= MAX_CONTEXT_CHARS) break;
    const content = await readBoundedFile(root, rel);
    if (content === null) continue;
    const block = `\n\n--- ${rel} ---\n${content}`;
    if (used + block.length > MAX_CONTEXT_CHARS) {
      const remaining = MAX_CONTEXT_CHARS - used;
      if (remaining > 300) included.push(block.slice(0, remaining) + '\n[Context truncated.]');
      break;
    }
    included.push(block);
    used += block.length;
  }
  sections.push(...included);
  if (options.focus) sections.push(`\nUSER TASK FOCUS: ${String(options.focus).slice(0, 1000)}`);
  return sections.join('\n').slice(0, MAX_CONTEXT_CHARS);
}

module.exports = { buildProjectContext, resolveWorkspacePath };
