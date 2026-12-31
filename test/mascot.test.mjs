import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as asarMod from '../lib/asar.mjs';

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

const ALIGN4 = (n) => Math.ceil(n / 4) * 4;

/** 构造与 Antigravity 2.42 同构的 CommonJS mock app.asar。 */
function buildMockAsar({
  lsDefaults = "exports.LS_CLOUD_CODE_ENDPOINT = 'https://daily-cloudcode-pa.googleapis.com';\nexports.LS_API_SERVER_URL = 'https://generativelanguage.googleapis.com';\nfunction baseLsArgs(){ return ['--cloud_code_endpoint', exports.LS_CLOUD_CODE_ENDPOINT]; }\n",
  ipcHandlers = '"use strict";\nObject.defineProperty(exports, "__esModule", { value: true });\nconst electron_1 = require("electron");\nfunction registerIpcHandlers(){ electron_1.ipcMain.handle("ping", () => "ok"); }\nexports.registerIpcHandlers = registerIpcHandlers;\n',
  preload = '"use strict";\nObject.defineProperty(exports, "__esModule", { value: true });\nconst electron_1 = require("electron");\nfunction installWcvThreeLayerHoleReporter(){ electron_1.contextBridge.exposeInMainWorld("x", {}); }\n',
} = {}) {
  const pkg = Buffer.from('{"name":"antigravity","version":"2.42.0"}', 'utf8');
  const files = [
    ['package.json', pkg],
    ['dist/ipcHandlers.js', Buffer.from(ipcHandlers, 'utf8')],
    ['dist/lsDefaults.js', Buffer.from(lsDefaults, 'utf8')],
    ['dist/preload.js', Buffer.from(preload, 'utf8')],
  ];
  const tree = { files: { dist: { files: {} } } };
  let cursor = 0;
  for (const [p, buf] of files) {
    cursor = ALIGN4(cursor);
    const meta = { size: buf.length, offset: String(cursor) };
    if (p.startsWith('dist/')) tree.files.dist.files[p.slice(5)] = meta;
    else tree.files[p] = meta;
    cursor += buf.length;
  }
  const json = JSON.stringify(tree);
  const jsonLen = Buffer.byteLength(json);
  const payloadAligned = ALIGN4(4 + jsonLen);
  const headerTotal = payloadAligned + 4;
  const dataStart = 8 + headerTotal;
  const out = Buffer.alloc(ALIGN4(dataStart + cursor), 0);
  out.writeUInt32LE(4, 0);
  out.writeUInt32LE(headerTotal, 4);
  out.writeUInt32LE(payloadAligned, 8);
  out.writeUInt32LE(jsonLen, 12);
  out.write(json, 16, 'utf8');
  let c = 0;
  for (const [, buf] of files) {
    c = ALIGN4(c);
    buf.copy(out, dataStart + c);
    c += buf.length;
  }
  return out;
}

test('asar 协调：ensureAsarBackup 仅在纯净原版或无备份时刷新，绝不覆盖已打补丁的备份', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-mascot-asar-'));
  const file = path.join(dir, 'app.asar');
  const original = buildMockAsar();
  fs.writeFileSync(file, original);

  const b1 = asarMod.ensureAsarBackup(file);
  assert.equal(b1.refreshed, true);
  assert.deepEqual(fs.readFileSync(b1.backup), original);

  // 打入 divert 补丁后再调 ensureAsarBackup：绝不能把已打补丁的 asar 覆盖进 .bak
  const plan = asarMod.planDivert(file, 50100);
  const orig = asarMod.openAsar(file);
  const packed = asarMod.packAsar(orig, new Map([[plan.path, plan.override]]));
  asarMod.writeAsarAtomic(file, packed);

  const b2 = asarMod.ensureAsarBackup(file);
  assert.equal(b2.refreshed, false);
  assert.deepEqual(fs.readFileSync(b1.backup), original, '已有备份必须保持纯净原版字节');

  // 模拟宿主升级：用新的纯净原版覆盖 app.asar → 必须刷新备份
  const upgraded = buildMockAsar({ lsDefaults: "exports.LS_CLOUD_CODE_ENDPOINT = 'https://daily-cloudcode-pa.googleapis.com';\n// v2.43\nfunction baseLsArgs(){ return ['--cloud_code_endpoint', exports.LS_CLOUD_CODE_ENDPOINT]; }\n" });
  fs.writeFileSync(file, upgraded);
  const b3 = asarMod.ensureAsarBackup(file);
  assert.equal(b3.refreshed, true);
  assert.deepEqual(fs.readFileSync(b3.backup), upgraded);
});

test('asar 协调：divert 与 mascot 共存时 revertDivertAsar 仅还原端点并保留 mascot 与备份，全撤后清理备份', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-mascot-coexist-'));
  const file = path.join(dir, 'app.asar');
  const original = buildMockAsar();
  fs.writeFileSync(file, original);

  asarMod.ensureAsarBackup(file);
  const orig = asarMod.openAsar(file);
  const dPlan = asarMod.planDivert(file, 50100);
  const ipcOrig = asarMod.readEntry(orig, '/dist/ipcHandlers.js').toString('utf8');
  const preOrig = asarMod.readEntry(orig, '/dist/preload.js').toString('utf8');
  const ipcPatched = `${ipcOrig}\n${asarMod.MASCOT_IPC_START_PREFIX}abc123def456 */\n(() => {})();\n${asarMod.MASCOT_IPC_END}\n`;
  const prePatched = `${preOrig}\n${asarMod.MASCOT_PRELOAD_START_PREFIX}fed654cba321 */\n(() => {})();\n${asarMod.MASCOT_PRELOAD_END}\n`;
  const overrides = new Map([
    [dPlan.path, dPlan.override],
    ['/dist/ipcHandlers.js', Buffer.from(ipcPatched, 'utf8')],
    ['/dist/preload.js', Buffer.from(prePatched, 'utf8')],
  ]);
  const both = asarMod.packAsar(orig, overrides);
  assert.equal(asarMod.verifyPacked(orig, both, overrides).ok, true);
  asarMod.writeAsarAtomic(file, both);

  const stBefore = asarMod.asarPatchState(file);
  assert.equal(stBefore.divert.local, true);
  assert.equal(stBefore.mascot.applied, true);
  assert.equal(stBefore.clean, false);

  // 撤销 divert：必须走 surgical 模式，保留 mascot 与原版 .bak
  const rev = asarMod.revertDivertAsar(file);
  assert.equal(rev.ok, true, rev.why);
  assert.equal(rev.changed, true);
  assert.equal(rev.mode, 'surgical');
  const stAfter = asarMod.asarPatchState(file);
  assert.equal(stAfter.divert.local, false);
  assert.equal(stAfter.mascot.applied, true, '撤 divert 不能破坏 mascot');
  assert.equal(fs.existsSync(asarMod.asarBackupPath(file)), true, '仍有 mascot 在位时必须保留原版备份');
});

test('asar 协调：无备份时 revertDivertAsar 仍可安全退化还原且不损坏 mascot', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-mascot-nobak-'));
  const file = path.join(dir, 'app.asar');
  fs.writeFileSync(file, buildMockAsar());
  const orig = asarMod.openAsar(file);
  const dPlan = asarMod.planDivert(file, 50100);
  const ipcPatched = `${asarMod.readEntry(orig, '/dist/ipcHandlers.js').toString('utf8')}\n${asarMod.MASCOT_IPC_START_PREFIX}111111111111 */\n(() => {})();\n${asarMod.MASCOT_IPC_END}\n`;
  const prePatched = `${asarMod.readEntry(orig, '/dist/preload.js').toString('utf8')}\n${asarMod.MASCOT_PRELOAD_START_PREFIX}222222222222 */\n(() => {})();\n${asarMod.MASCOT_PRELOAD_END}\n`;
  const both = asarMod.packAsar(
    orig,
    new Map([
      [dPlan.path, dPlan.override],
      ['/dist/ipcHandlers.js', Buffer.from(ipcPatched, 'utf8')],
      ['/dist/preload.js', Buffer.from(prePatched, 'utf8')],
    ]),
  );
  asarMod.writeAsarAtomic(file, both);
  // 故意不建 .bak
  const rev = asarMod.revertDivertAsar(file);
  assert.equal(rev.ok, true, rev.why);
  assert.equal(rev.mode, 'surgical');
  const st = asarMod.asarPatchState(file);
  assert.equal(st.divert.local, false);
  assert.equal(st.mascot.applied, true);
});

test('asar 协调：writeAsarAtomic 落盘完整且不留 .agypurge.tmp', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-mascot-atomic-'));
  const file = path.join(dir, 'app.asar');
  const payload = buildMockAsar();
  asarMod.writeAsarAtomic(file, payload);
  assert.deepEqual(fs.readFileSync(file), payload);
  assert.equal(fs.existsSync(`${file}.agypurge.tmp`), false);
});
