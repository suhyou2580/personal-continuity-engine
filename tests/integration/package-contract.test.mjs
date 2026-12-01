import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..', '..');

test('包入口导出了文档承诺的公开能力', async () => {
  const pkg = await import('../../src/index.js');
  for (const name of [
    'apply',
    'createPceCore',
    'createCaptureQueue',
    'createIdentity',
    'createProjectTracker',
    'createEngineAdapter',
    'createLlmSynthesizer',
    'loadEngineService',
    'userScope',
    'groupScope',
    'resolveTurnScope',
  ]) {
    assert.ok(name in pkg, `src/index.js 缺少导出：${name}`);
  }
  assert.equal(typeof pkg.apply, 'function');
  assert.equal(typeof pkg.default, 'object');
});

test('package.json 的 exports 与 dsh.bundle 指向真实文件', async () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.dsh?.bundle?.patch, './cordis.patch.yml');
  assert.ok(fs.existsSync(path.join(ROOT, pkg.dsh.bundle.patch)), 'bundle patch 必须存在');
  for (const [key, target] of Object.entries(pkg.exports)) {
    if (key === './package.json') continue;
    const resolved = target.replace('./', '');
    if (resolved.includes('*')) continue;
    assert.ok(fs.existsSync(path.join(ROOT, resolved)), `exports["${key}"] 指向不存在的文件：${target}`);
  }
  assert.equal(pkg.exports['.'], './src/host/dsh-plugin.js', '包入口必须是插件入口（DSH 按 "." 加载）');
});

test('cordis.patch.yml 的最小结构正确（id/name）', () => {
  const patch = fs.readFileSync(path.join(ROOT, 'cordis.patch.yml'), 'utf8');
  assert.match(patch, /- insert:/);
  assert.match(patch, /id: personal-continuity-engine/);
  assert.match(patch, /name: personal-continuity-engine/);
});

test('config.example.json 可解析，且能解释"默认空转"', () => {
  const example = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.example.json'), 'utf8'));
  assert.ok('presets' in example);
  assert.ok('scope' in example);
  assert.equal(example.adapterModule, '');
  assert.match(example._comment, /空转/);
});

test('文档与代码对齐：DECISIONS 有实现进度附录，README 有已实现清单', () => {
  const decisions = fs.readFileSync(path.join(ROOT, 'DECISIONS.md'), 'utf8');
  assert.match(decisions, /## 附录 C：实现进度/);
  assert.match(decisions, /C\.5 已知差距/);
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  assert.match(readme, /What is implemented/);
  assert.match(readme, /Install \(DSH bundle\)/);
  // 状态入口必须存在，且给出可执行的验证命令
  const status = fs.readFileSync(path.join(ROOT, 'docs', 'STATUS.md'), 'utf8');
  assert.match(status, /npm test/);
  assert.match(status, /npm run eval/);
  assert.match(status, /docs\/eval\.md/);

  // 文档间的测试数必须一致（改测试后两处一起改，避免一处悄悄过期）
  const readmeCount = /with \*\*(\d+) passing tests\*\*/.exec(readme)?.[1];
  const statusCount = /\*\*(\d+) \/ \d+ 通过\*\*/.exec(status)?.[1];
  assert.ok(readmeCount, 'README 必须写出测试数');
  assert.equal(readmeCount, statusCount, 'README 与 STATUS 的测试数必须一致');
  // README 里的命令块也不能写旧数字
  const blockCount = /node --test, (\d+) cases/.exec(readme)?.[1];
  assert.equal(blockCount, readmeCount, 'README 命令块的用例数必须与标题一致');
});

test('协议文件（DECISIONS/README/源码）无替换字符（编码体检）', () => {
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(md|js|mjs|json|yml)$/.test(entry.name)) files.push(full);
    }
  };
  walk(ROOT);
  assert.ok(files.length > 20);
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    assert.ok(!text.includes('\uFFFD'), `${path.relative(ROOT, file)} 含替换字符（编码损坏）`);
  }
});
