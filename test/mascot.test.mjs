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

test('mascot 配置：saveMascotConfig 过滤非法/系统字段并夹紧 scale/opacity', async () => {
  const mascot = await import('../lib/mascot.mjs');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-mcfg-'));

  const initial = mascot.mascotConfig(dataDir);
  assert.equal(initial.exists, false);
  assert.equal(initial.applied, false);
  assert.equal(initial.packId, 'whale');

  const sig0 = mascot.computeConfigSig(dataDir);
  const saved = mascot.saveMascotConfig(dataDir, {
    applied: true,
    pluginAssetsDir: '/evil',
    packId: 'doro',
    scale: 9.9,
    opacity: 0.01,
    muted: true,
    unknownField: 'drop-me',
  });
  assert.equal(saved.applied, false, '未传 allowSystem 时禁止改写系统字段 applied');
  assert.equal(saved.pluginAssetsDir, null, '未传 allowSystem 时禁止改写 pluginAssetsDir');
  assert.equal(saved.packId, 'doro');
  assert.equal(saved.scale, 2.5, 'scale 夹紧到上限 2.5');
  assert.equal(saved.opacity, 0.2, 'opacity 夹紧到下限 0.2');
  assert.equal(saved.muted, true);
  assert.equal('unknownField' in saved, false);

  const sig1 = mascot.computeConfigSig(dataDir);
  assert.notEqual(sig1, sig0, '写配置后 configSig 必须变化');

  const assetsPath = path.join(dataDir, 'plugin-assets');
  const sysSaved = mascot.saveMascotConfig(dataDir, { applied: true, pluginAssetsDir: assetsPath }, { allowSystem: true });
  assert.equal(sysSaved.applied, true);
  assert.equal(sysSaved.pluginAssetsDir, path.resolve(assetsPath));
});

test('mascot 皮肤加载：内置 whale/doro 正常返回 data URI，用户同名目录覆盖内置皮肤', async () => {
  const mascot = await import('../lib/mascot.mjs');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-mpack-'));
  const packs = mascot.listMascotPacks({ dataDir, repoRoot: REPO_ROOT });
  assert.ok(packs.some((p) => p.id === 'whale' && p.origin === 'bundled'));
  assert.ok(packs.some((p) => p.id === 'doro' && p.origin === 'bundled'));

  const loadedWhale = mascot.loadMascotPack('whale', { dataDir, repoRoot: REPO_ROOT });
  assert.equal(loadedWhale.ok, true);
  assert.match(loadedWhale.assets.idle, /^data:image\/webp;base64,/);

  const loadedDoro = mascot.loadMascotPack('doro', { dataDir, repoRoot: REPO_ROOT });
  assert.equal(loadedDoro.ok, true);
  assert.match(loadedDoro.assets.idle, /^data:image\/svg\+xml;base64,/);

  // 用户同名目录覆盖内置 doro
  const customDoroDir = path.join(mascot.userMascotsDir(dataDir), 'doro');
  fs.mkdirSync(customDoroDir, { recursive: true });
  fs.writeFileSync(path.join(customDoroDir, 'custom.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><circle r="5"/></svg>', 'utf8');
  fs.writeFileSync(
    path.join(customDoroDir, 'manifest.json'),
    JSON.stringify({ id: 'doro', name: '自定义 Doro', states: { idle: 'custom.svg' } }),
    'utf8',
  );
  const packs2 = mascot.listMascotPacks({ dataDir, repoRoot: REPO_ROOT });
  const doroEntry = packs2.find((p) => p.id === 'doro');
  assert.equal(doroEntry.origin, 'user');
  assert.equal(doroEntry.name, '自定义 Doro');
  const loadedCustom = mascot.loadMascotPack('doro', { dataDir, repoRoot: REPO_ROOT });
  assert.equal(loadedCustom.pack.name, '自定义 Doro');
  assert.match(loadedCustom.assets.idle, /^data:image\/svg\+xml;base64,/);
});

test('mascot 安全护栏：拒绝非法 packId、拦截 ../ 与绝对路径穿越、跳过超 2MB 图片并附 warnings', async () => {
  const mascot = await import('../lib/mascot.mjs');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-msec-'));

  assert.equal(mascot.isValidPackId('../etc'), false);
  assert.equal(mascot.isValidPackId('bad id'), false);
  assert.equal(mascot.isValidPackId('good_pack-1'), true);
  assert.equal(mascot.loadMascotPack('../etc', { dataDir, repoRoot: REPO_ROOT }).ok, false);

  // 造一个包含路径穿越与超大图的恶意皮肤包
  const evilDir = path.join(mascot.userMascotsDir(dataDir), 'evil');
  fs.mkdirSync(evilDir, { recursive: true });
  fs.writeFileSync(path.join(mascot.userMascotsDir(dataDir), 'secret.png'), Buffer.from('SECRET'));
  fs.writeFileSync(path.join(evilDir, 'ok.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>', 'utf8');
  fs.writeFileSync(path.join(evilDir, 'huge.png'), Buffer.alloc(mascot.MAX_IMAGE_BYTES + 16, 0x41));
  fs.writeFileSync(
    path.join(evilDir, 'manifest.json'),
    JSON.stringify({
      id: 'evil',
      name: 'Evil',
      states: {
        idle: 'ok.svg',
        greet: '../secret.png',
        coffee: path.resolve(mascot.userMascotsDir(dataDir), 'secret.png'),
        sleep: 'huge.png',
      },
    }),
    'utf8',
  );

  const loaded = mascot.loadMascotPack('evil', { dataDir, repoRoot: REPO_ROOT });
  assert.equal(loaded.ok, true);
  assert.ok(loaded.assets.idle);
  assert.equal(loaded.assets.greet, undefined, '相对路径穿越必须拦截');
  assert.equal(loaded.assets.coffee, undefined, '绝对路径穿越必须拦截');
  assert.equal(loaded.assets.sleep, undefined, '超 2MB 图片必须跳过');
  assert.ok(loaded.warnings.length >= 3, `应记录拦截与超限 warnings：${loaded.warnings.join('; ')}`);
});

test('mascot 导入：importMascotPack 支持多图关键词映射、单图自动回落 idle、空目录返回失败', async () => {
  const mascot = await import('../lib/mascot.mjs');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-mimp-'));

  // 空目录失败
  const emptySrc = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-mempty-'));
  const emptyRes = mascot.importMascotPack(emptySrc, { dataDir, id: 'empty' });
  assert.equal(emptyRes.ok, false);

  // 单图任意命名目录 → 自动回落 idle
  const singleSrc = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-msingle-'));
  fs.writeFileSync(path.join(singleSrc, '01.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const singleRes = mascot.importMascotPack(singleSrc, { dataDir, id: 'doro-mini', name: '迷你 Doro' });
  assert.equal(singleRes.ok, true, singleRes.error);
  assert.equal(singleRes.importedCount, 1);
  assert.equal(singleRes.states.idle, '01.png');

  // 多图关键词映射 + 跳过超 2MB
  const multiSrc = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-mmulti-'));
  const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  fs.writeFileSync(path.join(multiSrc, 'idle_cute.png'), pngHeader);
  fs.writeFileSync(path.join(multiSrc, 'thinking.gif'), Buffer.from('GIF89a'));
  fs.writeFileSync(path.join(multiSrc, 'sleep_zzz.webp'), Buffer.from('RIFF'));
  fs.writeFileSync(path.join(multiSrc, 'angry_alert.png'), pngHeader);
  fs.writeFileSync(path.join(multiSrc, 'too_big.png'), Buffer.alloc(mascot.MAX_IMAGE_BYTES + 10, 0));
  const multiRes = mascot.importMascotPack(multiSrc, { dataDir, id: 'my-pet', name: '我的桌宠' });
  assert.equal(multiRes.ok, true, multiRes.error);
  assert.equal(multiRes.states.idle, 'idle_cute.png');
  assert.equal(multiRes.states.thinking, 'thinking.gif');
  assert.equal(multiRes.states.sleep, 'sleep_zzz.webp');
  assert.equal(multiRes.states.alert, 'angry_alert.png');
  assert.ok(multiRes.warnings.length >= 1, '超大文件应产生 warning');
});

test('mascot 状态回退链：resolveStateAsset 正确回退 thinking→running→idle 与缺图兜底', async () => {
  const mascot = await import('../lib/mascot.mjs');
  const assets1 = { idle: 'data:idle', running: 'data:run' };
  assert.equal(mascot.resolveStateAsset(assets1, 'thinking'), 'data:run');
  assert.equal(mascot.resolveStateAsset(assets1, 'tool'), 'data:run');
  assert.equal(mascot.resolveStateAsset(assets1, 'sleep'), 'data:idle');
  assert.equal(mascot.resolveStateAsset(assets1, 'alert'), 'data:idle');

  const assets2 = { greet: 'data:greet' };
  assert.equal(mascot.resolveStateAsset(assets2, 'thinking'), 'data:greet');
  assert.equal(mascot.resolveStateAsset({}, 'idle'), null);
});

test('overlay 窗口过滤：放行本地回环 Hub 主帧，拒绝 --agy-backend=ssh / iframe / data: / devtools:', async () => {
  const overlay = await import('../lib/mascot-overlay.mjs');
  assert.equal(
    overlay.shouldMountMascotWindow({
      isMainFrame: true,
      argv: ['--agy-wcv-three-layer-stack=1'],
      isTopFrame: true,
      protocol: 'http:',
      hostname: '127.0.0.1',
    }),
    true,
  );
  assert.equal(
    overlay.shouldMountMascotWindow({
      isMainFrame: true,
      argv: [],
      isTopFrame: true,
      protocol: 'https:',
      hostname: 'localhost',
    }),
    true,
  );
  assert.equal(
    overlay.shouldMountMascotWindow({
      isMainFrame: true,
      argv: ['--agy-backend=ssh'],
      isTopFrame: true,
      protocol: 'http:',
      hostname: '127.0.0.1',
    }),
    false,
    'SSH 远程窗口必须排除',
  );
  assert.equal(
    overlay.shouldMountMascotWindow({
      isMainFrame: false,
      argv: [],
      isTopFrame: true,
      protocol: 'http:',
      hostname: '127.0.0.1',
    }),
    false,
    '子帧必须排除',
  );
  assert.equal(
    overlay.shouldMountMascotWindow({
      isMainFrame: true,
      argv: [],
      isTopFrame: false,
      protocol: 'http:',
      hostname: '127.0.0.1',
    }),
    false,
    'iframe 必须排除',
  );
  assert.equal(
    overlay.shouldMountMascotWindow({
      isMainFrame: true,
      argv: [],
      isTopFrame: true,
      protocol: 'data:',
      hostname: '',
    }),
    false,
    'data: 过渡幕布必须排除',
  );
  assert.equal(
    overlay.shouldMountMascotWindow({
      isMainFrame: true,
      argv: [],
      isTopFrame: true,
      protocol: 'devtools:',
      hostname: 'devtools',
    }),
    false,
    'devtools 必须排除',
  );
});

test('overlay 状态机：优先级与去重（drag > pet > alert > success > tool > running > thinking > sleep > coffee > idle）', async () => {
  const overlay = await import('../lib/mascot-overlay.mjs');
  const now = 1_700_000_000_000;
  const recentIso = (deltaMs) => new Date(now - deltaMs).toISOString();

  // drag 最高优先
  assert.equal(
    overlay.computeMascotState({
      dragging: true,
      tempState: { state: 'petHead', until: now + 1000 },
      domRunning: true,
      now,
    }).state,
    'drag',
  );

  // petHead > alert / running
  assert.equal(
    overlay.computeMascotState({
      dragging: false,
      tempState: { state: 'petHead', until: now + 1000 },
      events: [{ ts: recentIso(1000), event: 'PostInvocation:heal' }],
      domRunning: true,
      now,
    }).state,
    'petHead',
  );

  // alert 覆盖 heal / PreToolUse:deny / PostToolUse:error / Stop:continue / hookErrorMtimeMs，且同时间戳不重复触发
  for (const evName of ['PostInvocation:heal', 'PreToolUse:deny', 'PostToolUse:error', 'Stop:continue']) {
    const ts = recentIso(1500);
    const r1 = overlay.computeMascotState({ events: [{ ts, event: evName }], now });
    assert.equal(r1.state, 'alert', `${evName} 应触发 alert`);
    assert.equal(r1.seenEventTs, ts);
    // 过期后且相同时间戳不应重复触发
    const r2 = overlay.computeMascotState({
      events: [{ ts, event: evName }],
      seenEventTs: r1.seenEventTs,
      alertUntil: 0,
      now: now + 6000,
    });
    assert.equal(r2.state, 'idle', `${evName} 去重后不应重复触发`);
  }

  // hook-errors.log mtime 推进触发 alert
  const rErr = overlay.computeMascotState({ hookErrorMtimeMs: now - 1000, seenHookErrorMs: 0, now });
  assert.equal(rErr.state, 'alert');

  // Stop:NO_TOOL_CALL 触发 success
  const rOk = overlay.computeMascotState({ events: [{ ts: recentIso(1000), event: 'Stop:NO_TOOL_CALL' }], now });
  assert.equal(rOk.state, 'success');

  // tool（events 或 domToolRunning）> running > thinking
  assert.equal(
    overlay.computeMascotState({ events: [{ ts: recentIso(1000), event: 'PreToolUse' }], domRunning: true, now }).state,
    'tool',
  );
  assert.equal(overlay.computeMascotState({ domRunning: true, domToolRunning: true, now }).state, 'tool');
  assert.equal(overlay.computeMascotState({ domRunning: true, now }).state, 'running');
  assert.equal(
    overlay.computeMascotState({ events: [{ ts: recentIso(2000), event: 'PreInvocation:new-turn' }], now }).state,
    'thinking',
  );
  assert.equal(
    overlay.computeMascotState({ events: [{ ts: recentIso(2000), event: 'PreInvocation:skip' }], now }).state,
    'idle',
    'PreInvocation:skip 不触发 thinking',
  );

  // 空闲态：sleep (≥5m) > coffee (≥90s) > idle
  assert.equal(overlay.computeMascotState({ idleMs: 6 * 60 * 1000, now }).state, 'sleep');
  assert.equal(overlay.computeMascotState({ idleMs: 120 * 1000, now }).state, 'coffee');
  assert.equal(overlay.computeMascotState({ idleMs: 5 * 1000, now }).state, 'idle');
});

test('overlay 生成脚本：合法 JS 语法、不含 eval/new Function/Node 内置模块、含幂等与样式回退', async () => {
  const vm = await import('node:vm');
  const overlay = await import('../lib/mascot-overlay.mjs');
  const src = overlay.buildMascotPreloadRuntimeSource();
  assert.doesNotThrow(() => new vm.Script(src), 'Preload 运行时源码必须是合法 JS');
  assert.doesNotMatch(src, /\beval\s*\(/, '禁止使用 eval');
  assert.doesNotMatch(src, /\bnew\s+Function\s*\(/, '禁止使用 new Function');
  assert.doesNotMatch(src, /require\s*\(\s*['"](?:node:)?(?:fs|path|os|child_process)['"]\s*\)/, '沙箱 preload 禁止调用 Node 内置模块');
  assert.match(src, /__agyPurgeMascotUi/);
  assert.match(src, /adoptedStyleSheets/);
  assert.match(src, /setPointerCapture/);
  assert.match(src, /agy-purge:mascot/);
});

test('mascot asar 完整双补丁矩阵：正反序共存/互撤/幂等/旧指纹漂移原地替换全绿', async () => {
  const mascot = await import('../lib/mascot.mjs');

  // 场景 A：divert → mascot → revertMascot → revertDivert
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-matA-'));
    const asarFile = path.join(dir, 'app.asar');
    const dataDir = path.join(dir, 'data');
    const original = buildMockAsar();
    fs.writeFileSync(asarFile, original);

    // 1) divert apply
    asarMod.ensureAsarBackup(asarFile);
    const dPlan = asarMod.planDivert(asarFile, 50100);
    const o1 = asarMod.openAsar(asarFile);
    asarMod.writeAsarAtomic(asarFile, asarMod.packAsar(o1, new Map([[dPlan.path, dPlan.override]])));

    // 2) mascot apply
    const m1 = mascot.applyMascotAsar(asarFile, { dataDir, pluginAssetsDir: path.join(REPO_ROOT, 'assets', 'mascots') });
    assert.equal(m1.ok, true, m1.why);
    assert.equal(m1.changed, true);
    assert.deepEqual(fs.readFileSync(asarMod.asarBackupPath(asarFile)), original, '原版备份字节不可被污染');

    const stBoth = asarMod.asarPatchState(asarFile);
    assert.equal(stBoth.divert.local, true);
    assert.equal(stBoth.mascot.applied, true);
    assert.equal(mascot.statusMascotAsar(asarFile).state, 'applied');

    // 3) 幂等重跑
    const m2 = mascot.applyMascotAsar(asarFile, { dataDir, pluginAssetsDir: path.join(REPO_ROOT, 'assets', 'mascots') });
    assert.equal(m2.ok, true);
    assert.equal(m2.changed, false, '重复 apply 应严格幂等');

    // 4) 先撤 mascot → divert 仍完好且 .bak 仍保留
    const rm = mascot.revertMascotAsar(asarFile, { dataDir });
    assert.equal(rm.ok, true, rm.why);
    assert.equal(rm.mode, 'surgical');
    assert.equal(asarMod.asarPatchState(asarFile).divert.local, true);
    assert.equal(asarMod.asarPatchState(asarFile).mascot.applied, false);
    assert.equal(fs.existsSync(asarMod.asarBackupPath(asarFile)), true);
    assert.equal(mascot.mascotConfig(dataDir).applied, false);

    // 5) 再撤 divert → 完整还原原版且清理 .bak
    const rd = asarMod.revertDivertAsar(asarFile);
    assert.equal(rd.ok, true);
    assert.equal(rd.mode, 'backup');
    assert.deepEqual(fs.readFileSync(asarFile), original);
    assert.equal(fs.existsSync(asarMod.asarBackupPath(asarFile)), false);
  }

  // 场景 B：mascot → divert → revertDivert → revertMascot + 旧指纹漂移原地替换
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-matB-'));
    const asarFile = path.join(dir, 'app.asar');
    const dataDir = path.join(dir, 'data');
    const original = buildMockAsar();
    fs.writeFileSync(asarFile, original);

    // 模拟旧版指纹标记块 → 应检出 drift，并原地替换而非重复拼接
    const o0 = asarMod.openAsar(asarFile);
    const ipcOld = `${asarMod.readEntry(o0, '/dist/ipcHandlers.js').toString('utf8')}\n${asarMod.MASCOT_IPC_START_PREFIX}000000000000 */\n(() => {})();\n${asarMod.MASCOT_IPC_END}\n`;
    const preOld = `${asarMod.readEntry(o0, '/dist/preload.js').toString('utf8')}\n${asarMod.MASCOT_PRELOAD_START_PREFIX}000000000000 */\n(() => {})();\n${asarMod.MASCOT_PRELOAD_END}\n`;
    asarMod.writeAsarAtomic(
      asarFile,
      asarMod.packAsar(
        o0,
        new Map([
          ['/dist/ipcHandlers.js', Buffer.from(ipcOld, 'utf8')],
          ['/dist/preload.js', Buffer.from(preOld, 'utf8')],
        ]),
      ),
    );
    assert.equal(mascot.statusMascotAsar(asarFile).state, 'drift');

    const upgraded = mascot.applyMascotAsar(asarFile, { dataDir, pluginAssetsDir: path.join(REPO_ROOT, 'assets', 'mascots') });
    assert.equal(upgraded.ok, true, upgraded.why);
    assert.equal(upgraded.changed, true);
    const afterUp = asarMod.openAsar(asarFile);
    const ipcText = asarMod.readEntry(afterUp, '/dist/ipcHandlers.js').toString('utf8');
    assert.equal(ipcText.split(asarMod.MASCOT_IPC_START_PREFIX).length - 1, 1, '旧块必须原地替换而非重复追加');
    assert.equal(mascot.statusMascotAsar(asarFile).state, 'applied');

    // 再叠加 divert，然后先撤 divert 保留 mascot，最后撤 mascot
    const dPlan = asarMod.planDivert(asarFile, 50100);
    asarMod.writeAsarAtomic(asarFile, asarMod.packAsar(afterUp, new Map([[dPlan.path, dPlan.override]])));
    const rd = asarMod.revertDivertAsar(asarFile);
    assert.equal(rd.ok, true);
    assert.equal(asarMod.asarPatchState(asarFile).mascot.applied, true);
    const rm = mascot.revertMascotAsar(asarFile, { dataDir });
    assert.equal(rm.ok, true);
    assert.equal(asarMod.asarPatchState(asarFile).clean, true);
  }
});

test('mascot IPC 生成代码沙箱实测：fail-closed、init、select-pack、save-config 白名单与截断 JSONL 容错', async () => {
  const vm = await import('node:vm');
  const { createRequire } = await import('node:module');
  const mascot = await import('../lib/mascot.mjs');

  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-mipc-'));
  const dataDir = path.join(base, 'data');
  const cfgRoot = path.join(base, 'gemini', 'config');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(cfgRoot, { recursive: true });

  const { code } = mascot.buildMascotIpcSnippet();
  const handlers = new Map();
  const realRequire = createRequire(import.meta.url);
  const fakeRequire = (id) => {
    if (id === 'electron') {
      return {
        ipcMain: {
          handle: (ch, fn) => handlers.set(ch, fn),
          removeHandler: (ch) => handlers.delete(ch),
        },
      };
    }
    return realRequire(id);
  };
  const sandbox = {
    require: fakeRequire,
    process: {
      ...process,
      env: {
        ...process.env,
        AGY_PURGE_DATA: dataDir,
        ANTIGRAVITY_CONFIG_DIR: cfgRoot,
      },
    },
    globalThis: {},
    Buffer,
    console,
    Date,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    Map,
    JSON,
    RegExp,
    Error,
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(code, sandbox);
  const handler = handlers.get('agy-purge:mascot');
  assert.equal(typeof handler, 'function', 'IPC 生成代码必须注册 agy-purge:mascot');

  // 1) 缺 mascot.json → 严格 fail-closed
  const rMissing = await handler({}, { op: 'init' });
  assert.equal(rMissing.ok, true);
  assert.equal(rMissing.enabled, false, '缺失 mascot.json 必须 fail-closed');

  // 2) 损坏 mascot.json → 严格 fail-closed 且不抛错
  fs.writeFileSync(mascot.mascotConfigPath(dataDir), '{ broken json', 'utf8');
  const rCorrupt = await handler({}, { op: 'init' });
  assert.equal(rCorrupt.ok, true);
  assert.equal(rCorrupt.enabled, false, '损坏 mascot.json 必须 fail-closed');

  // 3) applied: false → fail-closed
  mascot.saveMascotConfig(dataDir, { applied: false, enabled: true, pluginAssetsDir: path.join(REPO_ROOT, 'assets', 'mascots') }, { allowSystem: true });
  const rNotApplied = await handler({}, { op: 'init' });
  assert.equal(rNotApplied.enabled, false, 'applied=false 时必须 fail-closed');

  // 4) applied: true, enabled: true → 正常返回皮肤与资产
  mascot.saveMascotConfig(dataDir, { applied: true, enabled: true, pluginAssetsDir: path.join(REPO_ROOT, 'assets', 'mascots') }, { allowSystem: true });
  const rInit = await handler({}, { op: 'init' });
  assert.equal(rInit.ok, true);
  assert.equal(rInit.enabled, true);
  assert.equal(rInit.activePack.id, 'whale');
  assert.match(rInit.assets.idle, /^data:image\/webp;base64,/);
  assert.ok(rInit.packs.some((p) => p.id === 'doro'));

  // 5) select-pack 切换到 doro
  const rSel = await handler({}, { op: 'select-pack', packId: 'doro' });
  assert.equal(rSel.ok, true);
  assert.equal(rSel.activePack.id, 'doro');
  assert.match(rSel.assets.idle, /^data:image\/svg\+xml;base64,/);

  // 6) save-config 仅写入白名单字段，不覆盖 applied/pluginAssetsDir，且更新 configSig
  const rSave = await handler({}, { op: 'save-config', patch: { applied: false, pluginAssetsDir: '/hack', scale: 1.25, muted: true } });
  assert.equal(rSave.ok, true);
  assert.equal(rSave.config.applied, true, 'IPC save-config 不允许覆写 applied');
  assert.equal(rSave.config.scale, 1.25);
  assert.equal(rSave.config.muted, true);
  assert.ok(typeof rSave.configSig === 'string' && rSave.configSig.length > 0);

  // 7) status 尾 4KB 读取：包含首行残缺 JSONL 与合法行，必须跳过坏行返回合法事件
  const logDir = path.join(dataDir, 'log');
  fs.mkdirSync(logDir, { recursive: true });
  const pad = 'x'.repeat(4500);
  const evTs = new Date().toISOString();
  fs.writeFileSync(
    path.join(logDir, 'events.jsonl'),
    `${pad}\n{"broken":true\n${JSON.stringify({ ts: evTs, event: 'PostInvocation:heal', modelName: 'gemini-4-neon' })}\n`,
    'utf8',
  );
  const rSt = await handler({}, { op: 'status' });
  assert.equal(rSt.ok, true);
  assert.equal(rSt.enabled, true);
  assert.ok(rSt.recentEvents.some((e) => e.event === 'PostInvocation:heal' && e.ts === evTs));
});

test('mascot Preload 生成块：语法合法、含起止标记且不引用 Node 内置模块', async () => {
  const vm = await import('node:vm');
  const mascot = await import('../lib/mascot.mjs');
  const { code, hash } = mascot.buildMascotPreloadSnippet();
  assert.match(hash, /^[a-f0-9]{12}$/);
  assert.ok(code.startsWith(`${asarMod.MASCOT_PRELOAD_START_PREFIX}${hash} */`));
  assert.ok(code.trimEnd().endsWith(asarMod.MASCOT_PRELOAD_END));
  assert.doesNotThrow(() => new vm.Script(code));
  assert.doesNotMatch(code, /require\s*\(\s*['"](?:node:)?(?:fs|path|os|child_process)['"]\s*\)/);
});

function withTempEnv(vars, fn) {
  const saved = {};
  for (const k of Object.keys(vars)) {
    saved[k] = process.env[k];
    if (vars[k] === undefined) delete process.env[k];
    else process.env[k] = vars[k];
  }
  const restore = () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  try {
    const out = fn();
    if (out && typeof out.then === 'function') return out.finally(restore);
    restore();
    return out;
  } catch (err) {
    restore();
    throw err;
  }
}

test('reanchor：仅看板娘模式（divert.applied=false, mascot.applied=true）只重锚 mascot，不误开 divert', async () => {
  const { ensureAnchors } = await import('../lib/reanchor.mjs');
  const { saveDivertConfig } = await import('../lib/divert.mjs');
  const mascot = await import('../lib/mascot.mjs');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-re-m-'));
  const hostRoot = path.join(dir, 'host');
  const resDir = path.join(hostRoot, 'resources');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(resDir, { recursive: true });
  const asarFile = path.join(resDir, 'app.asar');
  fs.writeFileSync(asarFile, buildMockAsar());

  saveDivertConfig(dataDir, { applied: false, port: 50100 });
  mascot.saveMascotConfig(dataDir, { applied: true, enabled: true, pluginAssetsDir: path.join(REPO_ROOT, 'assets', 'mascots') }, { allowSystem: true });

  const ctx = { dataDir, installDir: path.join(dir, 'plugin'), repoRoot: REPO_ROOT, host: { root: hostRoot, resources: resDir, asar: asarFile, languageServer: path.join(resDir, 'bin', 'none') } };
  const r = ensureAnchors(ctx, { port: 50100 });
  assert.equal(r.ok, true, r.notes.join(' | '));
  assert.equal(r.changed, true);
  assert.equal(asarMod.asarPatchState(asarFile).mascot.applied, true, '看板娘必须被重锚');
  assert.equal(asarMod.asarPatchState(asarFile).divert.local, false, '显式关闭的 divert 不得被误开');
});

test('reanchor：divert 与 mascot 均启用时宿主升级覆盖 app.asar，ensureAnchors 同时重锚两者并刷新备份', async () => {
  const { ensureAnchors } = await import('../lib/reanchor.mjs');
  const { saveDivertConfig } = await import('../lib/divert.mjs');
  const mascot = await import('../lib/mascot.mjs');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-re-both-'));
  const hostRoot = path.join(dir, 'host');
  const resDir = path.join(hostRoot, 'resources');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(resDir, { recursive: true });
  const asarFile = path.join(resDir, 'app.asar');
  const v2 = buildMockAsar({ lsDefaults: "exports.LS_CLOUD_CODE_ENDPOINT = 'https://daily-cloudcode-pa.googleapis.com';\n// v2.43\nfunction baseLsArgs(){ return ['--cloud_code_endpoint', exports.LS_CLOUD_CODE_ENDPOINT]; }\n" });
  fs.writeFileSync(asarFile, v2);
  // 旧版本备份
  fs.writeFileSync(asarMod.asarBackupPath(asarFile), buildMockAsar());

  saveDivertConfig(dataDir, { applied: true, port: 50100 });
  mascot.saveMascotConfig(dataDir, { applied: true, enabled: true, pluginAssetsDir: path.join(REPO_ROOT, 'assets', 'mascots') }, { allowSystem: true });

  const ctx = { dataDir, installDir: path.join(dir, 'plugin'), repoRoot: REPO_ROOT, host: { root: hostRoot, resources: resDir, asar: asarFile, languageServer: path.join(resDir, 'bin', 'none') } };
  const r = ensureAnchors(ctx, { port: 50100 });
  assert.equal(r.ok, true, r.notes.join(' | '));
  const st = asarMod.asarPatchState(asarFile);
  assert.equal(st.divert.local, true);
  assert.equal(st.mascot.applied, true);
  assert.deepEqual(fs.readFileSync(asarMod.asarBackupPath(asarFile)), v2, '升级后备份必须刷新为新版纯净原件');
});

test('uninstall：默认保留 <dataDir>/mascots 用户皮肤目录，传 purgeMascots: true 时一并删除', async () => {
  const { install, uninstall } = await import('../lib/install.mjs');
  const mascot = await import('../lib/mascot.mjs');

  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-un-m-'));
  const gemini = path.join(base, 'gemini');
  const dataDir = path.join(base, 'data');
  const root = path.join(gemini, 'config');
  fs.mkdirSync(root, { recursive: true });

  await withTempEnv(
    { AGY_PURGE_GEMINI_DIR: gemini, AGY_PURGE_DATA: dataDir, ANTIGRAVITY_CONFIG_DIR: undefined, GEMINI_CONFIG_DIR: undefined, PLUGIN_DATA: undefined, ANTIGRAVITY_INSTALL: path.join(base, 'no-host') },
    () => {
      install({ root, grants: false });
      const customPack = path.join(mascot.userMascotsDir(dataDir), 'my-doro');
      fs.mkdirSync(customPack, { recursive: true });
      fs.writeFileSync(path.join(customPack, 'idle.svg'), '<svg/>', 'utf8');

      // 默认卸载：保留 mascots/
      uninstall({ root, purgeData: true });
      assert.equal(fs.existsSync(path.join(customPack, 'idle.svg')), true, '默认 uninstall 必须保留用户皮肤目录');

      // 带 purgeMascots: true 卸载：删除 mascots/
      install({ root, grants: false });
      uninstall({ root, purgeData: true, purgeMascots: true });
      assert.equal(fs.existsSync(mascot.userMascotsDir(dataDir)), false, 'purgeMascots=true 必须清理用户皮肤目录');
    },
  );
});

test('doctor：未启用时 mascot 项为 pass；启用后校验 asar 锚点与皮肤包完整性', async () => {
  const { install, buildContext } = await import('../lib/install.mjs');
  const { runDoctor } = await import('../lib/doctor.mjs');
  const mascot = await import('../lib/mascot.mjs');

  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-doc-m-'));
  const gemini = path.join(base, 'gemini');
  const dataDir = path.join(base, 'data');
  const hostRoot = path.join(base, 'host');
  const resDir = path.join(hostRoot, 'resources');
  const root = path.join(gemini, 'config');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(resDir, { recursive: true });
  const asarFile = path.join(resDir, 'app.asar');
  fs.writeFileSync(asarFile, buildMockAsar());

  await withTempEnv(
    { AGY_PURGE_GEMINI_DIR: gemini, AGY_PURGE_DATA: dataDir, ANTIGRAVITY_CONFIG_DIR: undefined, GEMINI_CONFIG_DIR: undefined, PLUGIN_DATA: undefined, ANTIGRAVITY_INSTALL: hostRoot },
    () => {
      install({ root, grants: false });
      const ctx = buildContext({ root });
      const rep0 = runDoctor(ctx, { selfTest: false });
      const m0 = rep0.checks.find((c) => c.id === 'mascot');
      assert.ok(m0, 'doctor 应包含 mascot 检查项');
      assert.equal(m0.state, 'pass');
      assert.match(m0.detail, /未启用/);

      // 标记已启用但未打 asar → 应告警 warn
      mascot.saveMascotConfig(dataDir, { applied: true, enabled: true, packId: 'whale' }, { allowSystem: true });
      const repWarn = runDoctor(ctx, { selfTest: false });
      const mWarn = repWarn.checks.find((c) => c.id === 'mascot');
      assert.equal(mWarn.state, 'warn');

      // 打入 asar 后 → pass
      mascot.applyMascotAsar(asarFile, { hostRoot, dataDir, pluginAssetsDir: path.join(REPO_ROOT, 'assets', 'mascots') });
      const repOk = runDoctor(ctx, { selfTest: false });
      const mOk = repOk.checks.find((c) => c.id === 'mascot');
      assert.equal(mOk.state, 'pass', mOk.detail);
      assert.match(mOk.detail, /whale|鲸鱼娘/);
    },
  );
});

test('server：/api/mascot/select 与 /api/mascot/config 拒绝无 CSRF 令牌（403），合法令牌成功更新 mascot.json 且变更 configSig', async () => {
  const { startServer } = await import('../lib/server.mjs');
  const mascot = await import('../lib/mascot.mjs');

  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-srv-m-'));
  const gemini = path.join(base, 'gemini');
  const dataDir = path.join(base, 'data');
  const root = path.join(gemini, 'config');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  await withTempEnv(
    { AGY_PURGE_GEMINI_DIR: gemini, AGY_PURGE_DATA: dataDir, ANTIGRAVITY_CONFIG_DIR: undefined, GEMINI_CONFIG_DIR: undefined, PLUGIN_DATA: undefined, ANTIGRAVITY_INSTALL: path.join(base, 'no-host') },
    async () => {
      const srv = await startServer({ root, port: 0 });
      const actualPort = srv.server.address().port;
      const baseUrl = `http://127.0.0.1:${actualPort}`;
      try {
        // 首页包含看板娘控制卡片
        const html = await (await fetch(`${baseUrl}/`)).text();
        assert.match(html, /看板娘/);

        // 无令牌返回 403
        const bad = await fetch(`${baseUrl}/api/mascot/select`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ packId: 'doro' }),
        });
        assert.equal(bad.status, 403);

        // 合法令牌切换皮肤
        const sig0 = mascot.computeConfigSig(dataDir);
        const selRes = await fetch(`${baseUrl}/api/mascot/select`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-agy-token': srv.token },
          body: JSON.stringify({ packId: 'doro' }),
        });
        assert.equal(selRes.status, 200);
        const selJson = await selRes.json();
        assert.equal(selJson.ok, true);
        assert.equal(selJson.config.packId, 'doro');
        assert.notEqual(selJson.configSig, sig0);

        // 合法令牌修改配置
        const cfgRes = await fetch(`${baseUrl}/api/mascot/config`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-agy-token': srv.token },
          body: JSON.stringify({ patch: { scale: 1.25, muted: true, opacity: 0.85 } }),
        });
        assert.equal(cfgRes.status, 200);
        const cfgJson = await cfgRes.json();
        assert.equal(cfgJson.ok, true);
        assert.equal(cfgJson.config.scale, 1.25);
        assert.equal(cfgJson.config.muted, true);
        assert.equal(cfgJson.config.opacity, 0.85);
      } finally {
        await new Promise((r) => srv.server.close(r));
      }
    },
  );
});

async function runCli(argv, env) {
  const { spawnSync } = await import('node:child_process');
  const cliPath = path.join(REPO_ROOT, 'bin', 'agy-purge.mjs');
  return spawnSync(process.execPath, [cliPath, ...argv], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000,
    env: {
      ...process.env,
      NO_COLOR: '1',
      ANTIGRAVITY_CONFIG_DIR: '',
      GEMINI_CONFIG_DIR: '',
      PLUGIN_DATA: '',
      ...env,
    },
  });
}

test('CLI mascot：list / status --json / use / config / import 正常执行并持久化', async () => {
  const mascot = await import('../lib/mascot.mjs');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cli-m1-'));
  const gemini = path.join(base, 'gemini');
  const cfgRoot = path.join(gemini, 'config');
  const dataDir = path.join(base, 'data');
  const hostRoot = path.join(base, 'host');
  const resDir = path.join(hostRoot, 'resources');
  const customSrc = path.join(base, 'custom-src');
  fs.mkdirSync(cfgRoot, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(resDir, { recursive: true });
  fs.mkdirSync(customSrc, { recursive: true });
  fs.writeFileSync(path.join(resDir, 'app.asar'), buildMockAsar());
  fs.writeFileSync(path.join(customSrc, 'idle.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"/>', 'utf8');
  fs.writeFileSync(path.join(customSrc, 'alert.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"/>', 'utf8');

  const env = { AGY_PURGE_GEMINI_DIR: gemini, AGY_PURGE_DATA: dataDir, ANTIGRAVITY_INSTALL: hostRoot };

  const rList = await runCli(['mascot', 'list', '--json', '--root', cfgRoot], env);
  assert.equal(rList.status, 0, rList.stderr || rList.stdout);
  const packs0 = JSON.parse(rList.stdout);
  assert.ok(packs0.some((p) => p.id === 'whale'));
  assert.ok(packs0.some((p) => p.id === 'doro'));

  const rStatus = await runCli(['mascot', 'status', '--json', '--root', cfgRoot], env);
  assert.equal(rStatus.status, 0, rStatus.stderr || rStatus.stdout);
  const st0 = JSON.parse(rStatus.stdout);
  assert.equal(st0.asar.state, 'pending');
  assert.equal(st0.config.applied, false);

  const rImp = await runCli(['mascot', 'import', customSrc, '--id', 'my-pet', '--name', '我的小宠', '--root', cfgRoot], env);
  assert.equal(rImp.status, 0, rImp.stderr || rImp.stdout);

  const rList2 = await runCli(['mascot', 'list', '--json', '--root', cfgRoot], env);
  assert.equal(rList2.status, 0);
  assert.ok(JSON.parse(rList2.stdout).some((p) => p.id === 'my-pet' && p.name === '我的小宠'));

  const rUse = await runCli(['mascot', 'use', 'my-pet', '--root', cfgRoot], env);
  assert.equal(rUse.status, 0, rUse.stderr || rUse.stdout);
  assert.equal(mascot.mascotConfig(dataDir).packId, 'my-pet');

  const rCfg1 = await runCli(
    ['mascot', 'config', '--scale', '1.25', '--opacity', '0.85', '--muted', 'on', '--dock', 'top-left', '--hidden', 'on', '--root', cfgRoot],
    env,
  );
  assert.equal(rCfg1.status, 0, rCfg1.stderr || rCfg1.stdout);
  const c1 = mascot.mascotConfig(dataDir);
  assert.equal(c1.scale, 1.25);
  assert.equal(c1.opacity, 0.85);
  assert.equal(c1.muted, true);
  assert.equal(c1.dock, 'top-left');
  assert.equal(c1.enabled, false);

  const rCfg2 = await runCli(['mascot', 'config', '--enabled', 'on', '--root', cfgRoot], env);
  assert.equal(rCfg2.status, 0, rCfg2.stderr || rCfg2.stdout);
  assert.equal(mascot.mascotConfig(dataDir).enabled, true);
});

test('CLI mascot：apply 与 divert apply 协同落盘、互撤无损，uninstall 保留用户皮肤并输出宿主清理提醒', async () => {
  const mascot = await import('../lib/mascot.mjs');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cli-m2-'));
  const gemini = path.join(base, 'gemini');
  const cfgRoot = path.join(gemini, 'config');
  const dataDir = path.join(base, 'data');
  const hostRoot = path.join(base, 'host');
  const resDir = path.join(hostRoot, 'resources');
  const fakeAppData = path.join(base, 'appdata');
  fs.mkdirSync(cfgRoot, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(resDir, { recursive: true });
  fs.mkdirSync(fakeAppData, { recursive: true });
  const asarFile = path.join(resDir, 'app.asar');
  const original = buildMockAsar();
  fs.writeFileSync(asarFile, original);

  const env = {
    AGY_PURGE_GEMINI_DIR: gemini,
    AGY_PURGE_DATA: dataDir,
    ANTIGRAVITY_INSTALL: hostRoot,
    APPDATA: fakeAppData,
  };

  try {
    const rIns = await runCli(['install', '--no-host-layers', '--root', cfgRoot], env);
    assert.equal(rIns.status, 0, rIns.stderr || rIns.stdout);

    // 放置用户自定义皮肤
    const userPack = path.join(mascot.userMascotsDir(dataDir), 'user-doro');
    fs.mkdirSync(userPack, { recursive: true });
    fs.writeFileSync(path.join(userPack, 'idle.svg'), '<svg/>', 'utf8');

    // 先打 mascot
    const rMa = await runCli(['mascot', 'apply', '--force', '--root', cfgRoot], env);
    assert.equal(rMa.status, 0, rMa.stderr || rMa.stdout);
    assert.equal(asarMod.asarPatchState(asarFile).mascot.applied, true);
    assert.deepEqual(fs.readFileSync(asarMod.asarBackupPath(asarFile)), original);

    // 再叠加 divert
    const port = String(53000 + Math.floor(Math.random() * 4000));
    const rDa = await runCli(['divert', 'apply', '--force', '--no-autostart', '--port', port, '--root', cfgRoot], env);
    assert.equal(rDa.status, 0, rDa.stderr || rDa.stdout);
    const stBoth = asarMod.asarPatchState(asarFile);
    assert.equal(stBoth.divert.local, true);
    assert.equal(stBoth.mascot.applied, true);
    assert.deepEqual(fs.readFileSync(asarMod.asarBackupPath(asarFile)), original, '叠加 divert 不得覆盖原版备份');

    // 撤 divert：必须保留 mascot
    const rDr = await runCli(['divert', 'revert', '--root', cfgRoot], env);
    assert.equal(rDr.status, 0, rDr.stderr || rDr.stdout);
    const stAfterDr = asarMod.asarPatchState(asarFile);
    assert.equal(stAfterDr.divert.local, false);
    assert.equal(stAfterDr.mascot.applied, true, 'divert revert 不得破坏看板娘挂钩');

    // 卸载插件：保留用户皮肤并输出 mascot revert 提醒
    const rUn = await runCli(['uninstall', '--root', cfgRoot], env);
    assert.equal(rUn.status, 0, rUn.stderr || rUn.stdout);
    assert.equal(fs.existsSync(path.join(userPack, 'idle.svg')), true, 'uninstall 默认保留用户皮肤');
    assert.match(rUn.stdout, /mascot revert/, 'uninstall 检测到 asar 含挂钩应提示运行 mascot revert');

    // 最终撤 mascot：彻底还原原版并清 .bak
    const rMr = await runCli(['mascot', 'revert', '--force', '--root', cfgRoot], env);
    assert.equal(rMr.status, 0, rMr.stderr || rMr.stdout);
    assert.deepEqual(fs.readFileSync(asarFile), original);
    assert.equal(fs.existsSync(asarMod.asarBackupPath(asarFile)), false);
  } finally {
    await runCli(['divert', 'stop', '--root', cfgRoot], env);
  }
});

test('CLI install：--no-host-layers --mascot 跳过宿主写盘并给出提示', async () => {
  const mascot = await import('../lib/mascot.mjs');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cli-m3-'));
  const gemini = path.join(base, 'gemini');
  const cfgRoot = path.join(gemini, 'config');
  const dataDir = path.join(base, 'data');
  const hostRoot = path.join(base, 'host');
  const resDir = path.join(hostRoot, 'resources');
  fs.mkdirSync(cfgRoot, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(resDir, { recursive: true });
  const asarFile = path.join(resDir, 'app.asar');
  const original = buildMockAsar();
  fs.writeFileSync(asarFile, original);

  const env = { AGY_PURGE_GEMINI_DIR: gemini, AGY_PURGE_DATA: dataDir, ANTIGRAVITY_INSTALL: hostRoot };
  const r = await runCli(['install', '--no-host-layers', '--mascot', '--root', cfgRoot], env);
  assert.equal(r.status, 0, r.stderr || r.stdout);
  assert.deepEqual(fs.readFileSync(asarFile), original, '--no-host-layers 不得改写 app.asar');
  assert.equal(mascot.mascotConfig(dataDir).applied, false);
  assert.match(r.stdout, /--no-host-layers/);
  assert.match(r.stdout, /看板娘|mascot/);
});
