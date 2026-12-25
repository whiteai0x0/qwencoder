const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { buildProjectContext, resolveWorkspacePath } = require('./context-engine.cjs');

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-context-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

test('builds bounded project context with instructions, manifest, and source tree', async t => {
  const root = await fixture(t);
  await fs.writeFile(path.join(root, 'AGENTS.md'), 'Use TypeScript and add tests.');
  await fs.writeFile(path.join(root, 'package.json'), '{"name":"sample"}');
  await fs.mkdir(path.join(root, 'src'));
  await fs.writeFile(path.join(root, 'src', 'App.tsx'), 'export default function App() {}');
  const context = await buildProjectContext(root);
  assert.match(context, /Use TypeScript and add tests/);
  assert.match(context, /"name":"sample"/);
  assert.match(context, /src\/App\.tsx/);
  assert.ok(context.length <= 42 * 1024);
});

test('omits dependency and generated folders', async t => {
  const root = await fixture(t);
  await fs.mkdir(path.join(root, 'node_modules', 'hidden'), { recursive: true });
  await fs.writeFile(path.join(root, 'node_modules', 'hidden', 'secret.js'), 'not context');
  await fs.mkdir(path.join(root, 'src'));
  await fs.writeFile(path.join(root, 'src', 'index.js'), 'visible');
  const context = await buildProjectContext(root);
  assert.doesNotMatch(context, /node_modules/);
  assert.match(context, /src\/index\.js/);
});

test('supports a focused subdirectory and task focus', async t => {
  const root = await fixture(t);
  await fs.mkdir(path.join(root, 'src'));
  await fs.writeFile(path.join(root, 'src', 'App.tsx'), 'app source');
  const context = await buildProjectContext(root, { path: 'src', focus: 'Fix the app component' });
  assert.match(context, /FOCUSED PATH: src/);
  assert.match(context, /src\/App\.tsx/);
  assert.match(context, /Fix the app component/);
});

test('rejects paths that escape the selected workspace', async t => {
  const root = await fixture(t);
  assert.throws(() => resolveWorkspacePath(root, '../outside'), /inside the selected project/);
});

test('does not follow symbolic links in the project tree', async t => {
  const root = await fixture(t);
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-outside-'));
  t.after(() => fs.rm(outside, { recursive: true, force: true }));
  await fs.writeFile(path.join(outside, 'private.txt'), 'outside data');
  await fs.symlink(outside, path.join(root, 'linked'), 'junction');
  const context = await buildProjectContext(root);
  assert.doesNotMatch(context, /linked\/private\.txt/);
  assert.doesNotMatch(context, /outside data/);
});
