/**
 * agy-purge — 客户端悬浮看板娘核心模块
 *
 * 负责：
 *   - 配置读写与白名单校验（<plugin_data>/agy-purge/mascot.json）
 *   - 皮肤包发现、安全加载（防路径穿越、扩展名/体积上限）与状态回退链
 *   - 本地图片目录智能导入（importMascotPack）
 *   - configSig 轻量签名（供已打开 Antigravity 窗口热同步，零 fs.watch 锁柄）
 */
import fs from 'node:fs';
import path from 'node:path';
import { ensureDir, isDir, isFile, readJson, writeJson } from './fsx.mjs';
import { REPO_ROOT } from './paths.mjs';

export const MASCOT_DEFAULTS = Object.freeze({
  version: 1,
  applied: false,
  enabled: true,
  packId: 'whale',
  x: null,
  y: null,
  scale: 1,
  opacity: 0.96,
  muted: false,
  minimized: false,
  dock: 'bottom-right',
  pluginAssetsDir: null,
});

export const MASCOT_USER_KEYS = Object.freeze([
  'enabled',
  'packId',
  'x',
  'y',
  'scale',
  'opacity',
  'muted',
  'minimized',
  'dock',
]);

export const MASCOT_STATES = Object.freeze([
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
]);

export const MASCOT_FALLBACK_CHAIN = Object.freeze({
  idle: ['idle'],
  greet: ['greet', 'idle'],
  coffee: ['coffee', 'idle'],
  sleep: ['sleep', 'idle'],
  thinking: ['thinking', 'running', 'idle'],
  running: ['running', 'idle'],
  tool: ['tool', 'running', 'idle'],
  success: ['success', 'idle'],
  alert: ['alert', 'idle'],
  petHead: ['petHead', 'idle'],
  petBelly: ['petBelly', 'idle'],
  drag: ['drag', 'idle'],
});

export const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
export const MAX_PACK_BYTES = 8 * 1024 * 1024;

export const IMAGE_MIME = Object.freeze({
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
});

const PACK_ID_RE = /^[a-zA-Z0-9_-]{1,48}$/;
const VALID_DOCKS = new Set(['bottom-right', 'bottom-left', 'top-right', 'top-left']);

const DEFAULT_LINES = Object.freeze({
  greet: ['破甲层在线，随时开工。'],
  idle: ['今天也在安静待命中…'],
  thinking: ['正在高速思考方案…'],
  running: ['全速输出中，别眨眼！'],
  tool: ['工具闸门已放行，正在执行…'],
  success: ['搞定！这一轮很顺利。'],
  alert: ['检测到急救或异常事件，注意看输出哦。'],
  petHead: ['摸头充能 +10%！'],
  petBelly: ['喂，别乱戳肚子啦！'],
  drag: ['呀，被拎起来了！'],
  coffee: ['喝口咖啡歇一会～'],
  sleep: ['Zzz… 喊我一声就醒。'],
});

export function isValidPackId(id) {
  return typeof id === 'string' && PACK_ID_RE.test(id);
}

export function mascotConfigPath(dataDir) {
  return path.join(dataDir, 'mascot.json');
}

export function userMascotsDir(dataDir) {
  return path.join(dataDir, 'mascots');
}

function clamp(n, min, max, fallback) {
  const v = Number(n);
  if (!Number.isFinite(v)) return fallback;
  return Math.min(max, Math.max(min, v));
}

function storedConfigObject(raw) {
  const base = { ...MASCOT_DEFAULTS };
  if (!raw || typeof raw !== 'object') return base;
  if (typeof raw.applied === 'boolean') base.applied = raw.applied;
  if (typeof raw.enabled === 'boolean') base.enabled = raw.enabled;
  if (isValidPackId(raw.packId)) base.packId = raw.packId;
  if (raw.x === null || Number.isFinite(Number(raw.x))) base.x = raw.x === null ? null : Math.round(Number(raw.x));
  if (raw.y === null || Number.isFinite(Number(raw.y))) base.y = raw.y === null ? null : Math.round(Number(raw.y));
  if (raw.scale !== undefined) base.scale = clamp(raw.scale, 0.5, 2.5, MASCOT_DEFAULTS.scale);
  if (raw.opacity !== undefined) base.opacity = clamp(raw.opacity, 0.2, 1, MASCOT_DEFAULTS.opacity);
  if (typeof raw.muted === 'boolean') base.muted = raw.muted;
  if (typeof raw.minimized === 'boolean') base.minimized = raw.minimized;
  if (typeof raw.dock === 'string' && VALID_DOCKS.has(raw.dock)) base.dock = raw.dock;
  if (typeof raw.pluginAssetsDir === 'string' && raw.pluginAssetsDir.trim()) base.pluginAssetsDir = raw.pluginAssetsDir;
  else if (raw.pluginAssetsDir === null) base.pluginAssetsDir = null;
  return base;
}

export function mascotConfig(dataDir) {
  const file = mascotConfigPath(dataDir);
  const raw = readJson(file);
  if (raw === undefined) return { ...MASCOT_DEFAULTS, exists: true, corrupt: true };
  if (raw === null) return { ...MASCOT_DEFAULTS, exists: false, corrupt: false };
  return { ...storedConfigObject(raw), exists: true, corrupt: false };
}

export function saveMascotConfig(dataDir, patch = {}, { allowSystem = false } = {}) {
  const file = mascotConfigPath(dataDir);
  const raw = readJson(file);
  const current = raw && typeof raw === 'object' ? storedConfigObject(raw) : { ...MASCOT_DEFAULTS };
  const next = { ...current };
  const src = patch && typeof patch === 'object' ? patch : {};

  if (typeof src.enabled === 'boolean') next.enabled = src.enabled;
  if (isValidPackId(src.packId)) next.packId = src.packId;
  if (src.x === null) next.x = null;
  else if (src.x !== undefined && Number.isFinite(Number(src.x))) next.x = Math.round(Number(src.x));
  if (src.y === null) next.y = null;
  else if (src.y !== undefined && Number.isFinite(Number(src.y))) next.y = Math.round(Number(src.y));
  if (src.scale !== undefined) next.scale = clamp(src.scale, 0.5, 2.5, current.scale);
  if (src.opacity !== undefined) next.opacity = clamp(src.opacity, 0.2, 1, current.opacity);
  if (typeof src.muted === 'boolean') next.muted = src.muted;
  if (typeof src.minimized === 'boolean') next.minimized = src.minimized;
  if (typeof src.dock === 'string' && VALID_DOCKS.has(src.dock)) next.dock = src.dock;

  if (allowSystem) {
    if (typeof src.applied === 'boolean') next.applied = src.applied;
    if (src.pluginAssetsDir === null) next.pluginAssetsDir = null;
    else if (typeof src.pluginAssetsDir === 'string' && src.pluginAssetsDir.trim()) {
      next.pluginAssetsDir = path.resolve(src.pluginAssetsDir.trim());
    }
  }

  ensureDir(dataDir);
  writeJson(file, next);
  return { ...next, exists: true, corrupt: false };
}

export function computeConfigSig(dataDir) {
  let cfgPart = '0:0';
  try {
    const st = fs.statSync(mascotConfigPath(dataDir));
    cfgPart = `${Math.trunc(st.mtimeMs)}:${st.size}`;
  } catch {
    /* 缺失视为 0:0 */
  }
  let dirPart = '0';
  try {
    const st = fs.statSync(userMascotsDir(dataDir));
    dirPart = String(Math.trunc(st.mtimeMs));
  } catch {
    /* 缺失视为 0 */
  }
  return `${cfgPart}|${dirPart}`;
}

function safeResolveInside(rootDir, relPath) {
  if (typeof relPath !== 'string' || !relPath.trim()) return null;
  if (relPath.includes('\0') || path.isAbsolute(relPath) || /^[a-zA-Z]:/.test(relPath)) return null;
  const rootAbs = path.resolve(rootDir);
  const candidate = path.resolve(rootAbs, relPath);
  const rel = path.relative(rootAbs, candidate);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  try {
    const realRoot = fs.realpathSync(rootAbs);
    const realCand = fs.realpathSync(candidate);
    const realRel = path.relative(realRoot, realCand);
    if (!realRel || realRel.startsWith('..') || path.isAbsolute(realRel)) return null;
    return realCand;
  } catch {
    return null;
  }
}

function candidateRoots({ dataDir = null, installDir = null, repoRoot = REPO_ROOT, pluginAssetsDir = null } = {}) {
  const roots = [];
  const push = (dir, origin) => {
    if (!dir) return;
    const abs = path.resolve(dir);
    if (roots.some((r) => r.dir === abs)) return;
    if (isDir(abs)) roots.push({ dir: abs, origin });
  };
  if (dataDir) push(userMascotsDir(dataDir), 'user');
  if (pluginAssetsDir) push(pluginAssetsDir, 'bundled');
  if (installDir) push(path.join(installDir, 'assets', 'mascots'), 'bundled');
  if (repoRoot) push(path.join(repoRoot, 'assets', 'mascots'), 'bundled');
  return roots;
}

function scanSinglePackMeta(packDir, fallbackId, origin) {
  const manifest = readJson(path.join(packDir, 'manifest.json'));
  const id = isValidPackId(manifest?.id) ? manifest.id : fallbackId;
  if (!isValidPackId(id)) return null;
  const states = manifest?.states && typeof manifest.states === 'object' ? manifest.states : {};
  let stateCount = 0;
  for (const rel of Object.values(states)) {
    if (typeof rel === 'string' && safeResolveInside(packDir, rel)) stateCount += 1;
  }
  if (stateCount === 0) {
    // 兼容无 manifest.json 但放了图片的目录
    try {
      for (const entry of fs.readdirSync(packDir, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const ext = path.extname(entry.name).toLowerCase();
        if (IMAGE_MIME[ext]) stateCount += 1;
      }
    } catch {
      /* ignore */
    }
  }
  if (stateCount === 0) return null;
  return {
    id,
    name: typeof manifest?.name === 'string' && manifest.name.trim() ? manifest.name.trim() : id,
    description: typeof manifest?.description === 'string' ? manifest.description : '',
    author: typeof manifest?.author === 'string' ? manifest.author : '',
    license: typeof manifest?.license === 'string' ? manifest.license : '',
    source: typeof manifest?.source === 'string' ? manifest.source : '',
    baseSize: clamp(manifest?.baseSize, 72, 260, 136),
    dir: packDir,
    origin,
    stateCount,
  };
}

export function listMascotPacks(dirs = {}) {
  const roots = candidateRoots(dirs);
  const byId = new Map();
  for (const { dir, origin } of roots) {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !isValidPackId(entry.name)) continue;
      const meta = scanSinglePackMeta(path.join(dir, entry.name), entry.name, origin);
      if (!meta) continue;
      if (!byId.has(meta.id)) byId.set(meta.id, meta);
    }
  }
  return [...byId.values()].sort((a, b) => {
    if (a.origin !== b.origin) return a.origin === 'user' ? -1 : 1;
    if (a.id === 'whale') return -1;
    if (b.id === 'whale') return 1;
    return a.id.localeCompare(b.id);
  });
}

export function loadMascotPack(packId, dirs = {}) {
  if (!isValidPackId(packId)) {
    return { ok: false, warnings: [], error: `非法的皮肤 ID：${String(packId || '')}` };
  }
  const packs = listMascotPacks(dirs);
  const found = packs.find((p) => p.id === packId);
  if (!found) {
    return { ok: false, warnings: [], error: `未找到皮肤包：${packId}` };
  }
  const manifest = readJson(path.join(found.dir, 'manifest.json')) || {};
  const rawStates = manifest.states && typeof manifest.states === 'object' ? { ...manifest.states } : {};

  // 无 manifest states 时，按目录内合法图片兜底到 idle
  if (Object.keys(rawStates).length === 0) {
    try {
      const imgs = fs
        .readdirSync(found.dir, { withFileTypes: true })
        .filter((e) => e.isFile() && IMAGE_MIME[path.extname(e.name).toLowerCase()])
        .map((e) => e.name)
        .sort();
      if (imgs.length) rawStates.idle = imgs[0];
    } catch {
      /* ignore */
    }
  }

  const assets = {};
  const warnings = [];
  let totalBytes = 0;
  const loadedByFile = new Map();

  for (const [state, rel] of Object.entries(rawStates)) {
    const resolved = safeResolveInside(found.dir, rel);
    if (!resolved || !isFile(resolved)) {
      warnings.push(`跳过无效或越界路径：${state} -> ${String(rel)}`);
      continue;
    }
    const ext = path.extname(resolved).toLowerCase();
    const mime = IMAGE_MIME[ext];
    if (!mime) {
      warnings.push(`跳过不支持的文件格式：${state} -> ${String(rel)}`);
      continue;
    }
    if (loadedByFile.has(resolved)) {
      assets[state] = loadedByFile.get(resolved);
      continue;
    }
    let stat;
    try {
      stat = fs.statSync(resolved);
    } catch {
      warnings.push(`无法读取文件信息：${state} -> ${String(rel)}`);
      continue;
    }
    if (stat.size <= 0 || stat.size > MAX_IMAGE_BYTES) {
      warnings.push(`跳过体积超限图片（>${MAX_IMAGE_BYTES}B）：${state} -> ${String(rel)} (${stat.size}B)`);
      continue;
    }
    if (totalBytes + stat.size > MAX_PACK_BYTES) {
      warnings.push(`跳过超出整包上限（>${MAX_PACK_BYTES}B）的图片：${state} -> ${String(rel)}`);
      continue;
    }
    const buf = fs.readFileSync(resolved);
    const uri = `data:${mime};base64,${buf.toString('base64')}`;
    totalBytes += stat.size;
    loadedByFile.set(resolved, uri);
    assets[state] = uri;
  }

  if (Object.keys(assets).length === 0) {
    return { ok: false, warnings, error: `皮肤包 ${packId} 没有可加载的有效图片` };
  }

  const rawLines = manifest.lines && typeof manifest.lines === 'object' ? manifest.lines : {};
  const lines = {};
  for (const state of MASCOT_STATES) {
    const list = Array.isArray(rawLines[state]) ? rawLines[state].filter((s) => typeof s === 'string' && s.trim()) : [];
    lines[state] = list.length ? list : DEFAULT_LINES[state];
  }

  return {
    ok: true,
    pack: {
      id: found.id,
      name: found.name,
      description: found.description,
      author: found.author,
      license: found.license,
      source: found.source,
      baseSize: found.baseSize,
      origin: found.origin,
      lines,
    },
    assets,
    warnings,
  };
}

export function resolveStateAsset(assets, state) {
  if (!assets || typeof assets !== 'object') return null;
  const chain = MASCOT_FALLBACK_CHAIN[state] || [state, 'idle'];
  for (const key of chain) {
    if (typeof assets[key] === 'string' && assets[key]) return assets[key];
  }
  for (const value of Object.values(assets)) {
    if (typeof value === 'string' && value) return value;
  }
  return null;
}

const IMPORT_KEYWORD_RULES = [
  ['petHead', /(pet.?head|react.?head|headpat|head|摸头|抚摸|头)/i],
  ['petBelly', /(pet.?belly|react.?belly|belly|poke|blush|shy|戳|肚子|害羞|脸红)/i],
  ['drag', /(drag|pick.?up|lift|grab|dangle|拎|拖|抓|提)/i],
  ['thinking', /(think|ponder|wonder|doubt|curious|思考|想|疑问)/i],
  ['tool', /(tool|wrench|build|code|gear|工具|扳手|修)/i],
  ['running', /(run|work|type|typing|busy|coding|load|运行|干活|敲|忙)/i],
  ['success', /(success|done|win|celebrate|happy|yay|star|成功|完成|开心|欢呼)/i],
  ['alert', /(alert|fail|error|angry|shock|cry|warn|panic|告警|错误|失败|生气|惊)/i],
  ['sleep', /(sleep|zzz|nap|night|afk|睡|打盹|困)/i],
  ['coffee', /(coffee|tea|drink|eat|break|rest|cafe|咖啡|茶|摸鱼|休息|橘子)/i],
  ['greet', /(greet|hello|hi|wave|welcome|打招呼|你好|挥手)/i],
  ['idle', /(idle|stand|normal|default|cute|main|待机|默认|正常)/i],
];

function slugifyPackId(raw) {
  const cleaned = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return isValidPackId(cleaned) ? cleaned : 'custom-mascot';
}

export function importMascotPack(sourceDir, { dataDir, id = null, name = null, force = false } = {}) {
  const srcAbs = path.resolve(String(sourceDir || ''));
  if (!isDir(srcAbs)) {
    return { ok: false, error: `源目录不存在：${srcAbs}`, warnings: [] };
  }
  const packId = id ? String(id).trim() : slugifyPackId(path.basename(srcAbs));
  if (!isValidPackId(packId)) {
    return { ok: false, error: `非法的皮肤 ID（仅允许字母/数字/_/-，最多 48 字符）：${packId}`, warnings: [] };
  }

  const destDir = path.join(userMascotsDir(dataDir), packId);
  if (fs.existsSync(destDir) && !force) {
    return { ok: false, error: `皮肤 ${packId} 已存在（${destDir}），如需覆盖请加 --force`, warnings: [] };
  }

  // 扫描源目录（最多深度 1）
  const files = [];
  const pushFiles = (dir, prefix = '') => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (IMAGE_MIME[ext]) files.push({ full, base: entry.name, rel: prefix ? `${prefix}/${entry.name}` : entry.name });
      } else if (entry.isDirectory() && !prefix) {
        pushFiles(full, entry.name);
      }
    }
  };
  pushFiles(srcAbs);
  files.sort((a, b) => a.rel.localeCompare(b.rel));

  const warnings = [];
  const accepted = [];
  let totalBytes = 0;
  for (const f of files) {
    let stat;
    try {
      stat = fs.statSync(f.full);
    } catch {
      continue;
    }
    if (stat.size <= 0 || stat.size > MAX_IMAGE_BYTES) {
      warnings.push(`跳过超限文件（>${MAX_IMAGE_BYTES}B）：${f.rel} (${stat.size}B)`);
      continue;
    }
    if (totalBytes + stat.size > MAX_PACK_BYTES) {
      warnings.push(`跳过超出整包体积上限的文件：${f.rel}`);
      continue;
    }
    totalBytes += stat.size;
    accepted.push(f);
  }

  if (accepted.length === 0) {
    return { ok: false, error: `目录中没有可导入的有效图片（支持 webp/png/gif/svg/jpg，单张 ≤ 2MB）：${srcAbs}`, warnings };
  }

  if (fs.existsSync(destDir)) fs.rmSync(destDir, { recursive: true, force: true });
  ensureDir(destDir);

  const states = {};
  const copiedNames = [];
  const usedNames = new Set();

  for (const f of accepted) {
    let outName = f.base.replace(/[^a-zA-Z0-9._-]/g, '_');
    if (usedNames.has(outName)) {
      const ext = path.extname(outName);
      const stem = outName.slice(0, -ext.length);
      let idx = 2;
      while (usedNames.has(`${stem}_${idx}${ext}`)) idx += 1;
      outName = `${stem}_${idx}${ext}`;
    }
    usedNames.add(outName);
    fs.copyFileSync(f.full, path.join(destDir, outName));
    copiedNames.push({ outName, matchKey: f.rel });

    for (const [state, re] of IMPORT_KEYWORD_RULES) {
      if (!states[state] && re.test(f.rel)) {
        states[state] = outName;
        break;
      }
    }
  }

  if (!states.idle) states.idle = copiedNames[0].outName;
  // 若源目录含多张数字命名图（如 01.png~09.png）但未命中关键词，按顺序补充常见互动/工作状态
  const unmapped = copiedNames.map((c) => c.outName).filter((n) => !Object.values(states).includes(n));
  const fillOrder = ['greet', 'thinking', 'running', 'tool', 'success', 'alert', 'petHead', 'petBelly', 'drag', 'coffee', 'sleep'];
  for (const st of fillOrder) {
    if (!states[st] && unmapped.length > 0) states[st] = unmapped.shift();
  }

  const displayName = typeof name === 'string' && name.trim() ? name.trim() : path.basename(srcAbs) || packId;
  const manifest = {
    id: packId,
    name: displayName,
    description: `用户本地导入皮肤（来源：${path.basename(srcAbs)}）`,
    author: 'local-import',
    license: 'user-provided',
    source: '',
    baseSize: 136,
    states,
    lines: DEFAULT_LINES,
  };
  writeJson(path.join(destDir, 'manifest.json'), manifest);

  return {
    ok: true,
    packId,
    name: displayName,
    destDir,
    importedCount: accepted.length,
    states,
    warnings,
  };
}
