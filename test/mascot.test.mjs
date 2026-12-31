import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REQUIRED_STATES = [
  'idle',
  'greet',
  'coffee',
  'sleep',
  'thinking',
  'running',
  'tool',
  'success',
  'alert',
  'petHead',
  'petBelly',
  'drag',
];

function measurePack(packId) {
  const dir = path.join(REPO_ROOT, 'assets', 'mascots', packId);
  const manifestPath = path.join(dir, 'manifest.json');
  assert.ok(fs.existsSync(manifestPath), `缺少 ${packId}/manifest.json`);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(manifest.id, packId);
  assert.ok(typeof manifest.name === 'string' && manifest.name.trim().length > 0);
  assert.ok(manifest.states && typeof manifest.states === 'object');
  assert.ok(manifest.lines && typeof manifest.lines === 'object');

  let totalBytes = 0;
  for (const state of REQUIRED_STATES) {
    const rel = manifest.states[state];
    assert.ok(typeof rel === 'string' && rel.length > 0, `${packId} 缺少状态 ${state}`);
    const abs = path.join(dir, rel);
    assert.ok(fs.existsSync(abs), `${packId} 缺少素材文件 ${rel}`);
    const stat = fs.statSync(abs);
    assert.ok(stat.size > 0, `${packId} 素材文件为空 ${rel}`);
    totalBytes += stat.size;
  }
  return { manifest, totalBytes };
}

test('内置皮肤包：whale 与 doro 完整存在、体积符合预算且 NOTICE.md 保留署名', () => {
  const whale = measurePack('whale');
  const doro = measurePack('doro');

  assert.equal(whale.manifest.license, 'MIT');
  assert.equal(whale.manifest.sourceCommit, 'ab40261107d4d1701aeec02a96f27ddfa20c5533');
  assert.ok(whale.totalBytes <= 1.85 * 1024 * 1024, `whale 体积超限：${whale.totalBytes} B`);

  assert.equal(doro.manifest.license, 'MIT');
  assert.ok(doro.totalBytes < 40 * 1024, `doro SVG 体积超限：${doro.totalBytes} B`);
  assert.ok(whale.totalBytes + doro.totalBytes <= 2.0 * 1024 * 1024, '双内置皮肤总二进制超出 2.0 MB 预算');

  const notice = fs.readFileSync(path.join(REPO_ROOT, 'NOTICE.md'), 'utf8');
  assert.match(notice, /Sutera-Diffusus\/dsh-whale-musume/);
  assert.match(notice, /Copyright \(c\) 2026 Sutera-Diffusus/);
  assert.match(notice, /ab40261107d4d1701aeec02a96f27ddfa20c5533/);
});
