/**
 * agy-purge — 客户端悬浮看板娘核心模块
 *
 * 负责：
 *   - 配置读写与白名单校验（<plugin_data>/agy-purge/mascot.json）
 *   - 皮肤包发现、安全加载（防路径穿越、扩展名/体积上限）与状态回退链
 *   - 本地图片目录智能导入（importMascotPack）
 *   - configSig 轻量签名（供已打开 Antigravity 窗口热同步，零 fs.watch 锁柄）
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  MASCOT_IPC_END,
  MASCOT_IPC_START_PREFIX,
  MASCOT_PRELOAD_END,
  MASCOT_PRELOAD_START_PREFIX,
  asarBackupPath,
  asarPatchState,
  ensureAsarBackup,
  hasMascotMarkers,
  locateMascotTargets,
  openAsar,
  packAsar,
  readEntry,
  verifyPacked,
  writeAsarAtomic,
} from './asar.mjs';
import { ensureDir, isDir, isFile, readJson, writeJson } from './fsx.mjs';
import { buildMascotPreloadRuntimeSource } from './mascot-overlay.mjs';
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

export const VALID_RECOLORS = Object.freeze(['none', 'gemini', 'sakura', 'cyber', 'gold']);
export const VALID_AURAS = Object.freeze(['none', 'gemini', 'music', 'sakura']);

const RECOLOR_SET = new Set(VALID_RECOLORS);
const AURA_SET = new Set(VALID_AURAS);
const HEX_COLOR_RE = /^#[0-9a-fA-F]{3,8}$/;
const RGBA_COLOR_RE = /^rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\)$/;
const BUNDLED_ORDER = new Map([
  ['whale', 0],
  ['whale-gemini', 1],
  ['hajimi', 2],
  ['doro', 3],
]);

export function normalizeRecolor(raw) {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return RECOLOR_SET.has(s) ? s : 'none';
}

export function normalizeTheme(raw) {
  const out = { accent: null, accent2: null, accent3: null, glow: null, aura: 'none' };
  if (!raw || typeof raw !== 'object') return out;
  for (const k of ['accent', 'accent2', 'accent3']) {
    const v = typeof raw[k] === 'string' ? raw[k].trim() : '';
    if (HEX_COLOR_RE.test(v)) out[k] = v;
  }
  const glow = typeof raw.glow === 'string' ? raw.glow.trim() : '';
  if (HEX_COLOR_RE.test(glow) || RGBA_COLOR_RE.test(glow)) out.glow = glow;
  const aura = typeof raw.aura === 'string' ? raw.aura.trim().toLowerCase() : '';
  if (AURA_SET.has(aura)) out.aura = aura;
  return out;
}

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

function countLocalImages(packDir, manifest) {
  const states = manifest?.states && typeof manifest.states === 'object' ? manifest.states : {};
  let stateCount = 0;
  for (const rel of Object.values(states)) {
    const abs = typeof rel === 'string' ? safeResolveInside(packDir, rel) : null;
    if (abs && isFile(abs) && IMAGE_MIME[path.extname(abs).toLowerCase()]) stateCount += 1;
  }
  if (stateCount === 0 && !isValidPackId(manifest?.basePack)) {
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
  return stateCount;
}

function scanSinglePackRaw(packDir, fallbackId, origin) {
  const manifest = readJson(path.join(packDir, 'manifest.json'));
  const id = isValidPackId(manifest?.id) ? manifest.id : fallbackId;
  if (!isValidPackId(id)) return null;
  const basePack = isValidPackId(manifest?.basePack) && manifest.basePack !== id ? manifest.basePack : null;
  const localStateCount = countLocalImages(packDir, manifest);
  if (localStateCount === 0 && !basePack) return null;
  return {
    id,
    name: typeof manifest?.name === 'string' && manifest.name.trim() ? manifest.name.trim() : id,
    description: typeof manifest?.description === 'string' ? manifest.description : '',
    author: typeof manifest?.author === 'string' ? manifest.author : '',
    license: typeof manifest?.license === 'string' ? manifest.license : '',
    source: typeof manifest?.source === 'string' ? manifest.source : '',
    baseSize: clamp(manifest?.baseSize, 72, 260, 136),
    basePack,
    recolor: normalizeRecolor(manifest?.recolor),
    theme: normalizeTheme(manifest?.theme),
    dir: packDir,
    origin,
    localStateCount,
    stateCount: localStateCount,
  };
}

function collectRawPackMap(dirs = {}) {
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
      const meta = scanSinglePackRaw(path.join(dir, entry.name), entry.name, origin);
      if (!meta) continue;
      if (!byId.has(meta.id)) byId.set(meta.id, meta);
    }
  }
  return byId;
}

function resolvePackChain(packId, rawMap) {
  const chain = [];
  const seen = new Set();
  let curId = packId;
  while (curId) {
    if (seen.has(curId) || chain.length >= 4) return null;
    const item = rawMap.get(curId);
    if (!item) return null;
    seen.add(curId);
    chain.push(item);
    curId = item.basePack || null;
  }
  return chain.reverse(); // 祖先在前、当前包在后
}

function collectMergedStateEntries(chain) {
  const stateMap = new Map(); // state -> { dir, rel }
  for (const node of chain) {
    const manifest = readJson(path.join(node.dir, 'manifest.json')) || {};
    const rawStates = manifest.states && typeof manifest.states === 'object' ? manifest.states : {};
    const entries = Object.entries(rawStates);
    if (entries.length > 0) {
      for (const [st, rel] of entries) {
        stateMap.set(st, { dir: node.dir, rel });
      }
    } else if (!node.basePack) {
      try {
        const imgs = fs
          .readdirSync(node.dir, { withFileTypes: true })
          .filter((e) => e.isFile() && IMAGE_MIME[path.extname(e.name).toLowerCase()])
          .map((e) => e.name)
          .sort();
        if (imgs.length) stateMap.set('idle', { dir: node.dir, rel: imgs[0] });
      } catch {
        /* ignore */
      }
    }
  }
  return stateMap;
}

function sortPackMetas(list) {
  return list.sort((a, b) => {
    if (a.origin !== b.origin) return a.origin === 'user' ? -1 : 1;
    const oa = BUNDLED_ORDER.has(a.id) ? BUNDLED_ORDER.get(a.id) : 99;
    const ob = BUNDLED_ORDER.has(b.id) ? BUNDLED_ORDER.get(b.id) : 99;
    if (oa !== ob) return oa - ob;
    return a.id.localeCompare(b.id);
  });
}

export function listMascotPacks(dirs = {}) {
  const rawMap = collectRawPackMap(dirs);
  const valid = [];
  for (const meta of rawMap.values()) {
    const chain = resolvePackChain(meta.id, rawMap);
    if (!chain) continue;
    const merged = collectMergedStateEntries(chain);
    let count = 0;
    for (const { dir, rel } of merged.values()) {
      const abs = typeof rel === 'string' ? safeResolveInside(dir, rel) : null;
      if (abs && isFile(abs) && IMAGE_MIME[path.extname(abs).toLowerCase()]) count += 1;
    }
    if (count === 0) continue;
    const { localStateCount, ...pub } = meta;
    valid.push({ ...pub, stateCount: count });
  }
  return sortPackMetas(valid);
}

export function loadMascotPack(packId, dirs = {}) {
  if (!isValidPackId(packId)) {
    return { ok: false, warnings: [], error: `非法的皮肤 ID：${String(packId || '')}` };
  }
  const rawMap = collectRawPackMap(dirs);
  const chain = resolvePackChain(packId, rawMap);
  if (!chain || !chain.length) {
    return { ok: false, warnings: [], error: `未找到或存在无效继承的皮肤包：${packId}` };
  }
  const found = chain[chain.length - 1];
  const manifest = readJson(path.join(found.dir, 'manifest.json')) || {};
  const mergedStates = collectMergedStateEntries(chain);

  const assets = {};
  const warnings = [];
  let totalBytes = 0;
  const loadedByFile = new Map();

  for (const [state, { dir, rel }] of mergedStates.entries()) {
    const resolved = safeResolveInside(dir, rel);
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
      basePack: found.basePack,
      recolor: found.recolor,
      theme: found.theme,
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

function pathsOverlap(a, b) {
  const norm = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  const na = norm(a);
  const nb = norm(b);
  if (na === nb) return true;
  const relAB = path.relative(na, nb);
  if (relAB && !relAB.startsWith('..') && !path.isAbsolute(relAB)) return true;
  const relBA = path.relative(nb, na);
  if (relBA && !relBA.startsWith('..') && !path.isAbsolute(relBA)) return true;
  return false;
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
  let realSrc = srcAbs;
  try {
    realSrc = fs.realpathSync(srcAbs);
  } catch {
    /* ignore */
  }
  let realDest = null;
  try {
    if (fs.existsSync(destDir)) realDest = fs.realpathSync(destDir);
  } catch {
    /* ignore */
  }
  if (pathsOverlap(srcAbs, destDir) || (realDest && pathsOverlap(realSrc, realDest))) {
    return { ok: false, error: `源目录与目标皮肤目录相同或存在包含关系，请将图片移至外部目录后再导入：${srcAbs}`, warnings: [] };
  }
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

  const stageDir = `${destDir}.${process.pid}.${Date.now()}.tmp`;
  ensureDir(stageDir);

  const states = {};
  const copiedNames = [];
  const usedNames = new Set();

  try {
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
      fs.copyFileSync(f.full, path.join(stageDir, outName));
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
    writeJson(path.join(stageDir, 'manifest.json'), manifest);

    if (fs.existsSync(destDir)) fs.rmSync(destDir, { recursive: true, force: true });
    fs.renameSync(stageDir, destDir);

    return {
      ok: true,
      packId,
      name: displayName,
      destDir,
      importedCount: accepted.length,
      states,
      warnings,
    };
  } catch (error) {
    try {
      fs.rmSync(stageDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    return { ok: false, error: `导入写入失败：${error.message}`, warnings };
  }
}

/* -------------------------------------------------- 主进程 IPC 与 app.asar 补丁 */

const IPC_BLOCK_RE = /\r?\n?\/\* AGY_PURGE_MASCOT_IPC_START:[a-f0-9]{6,64} \*\/[\s\S]*?\/\* AGY_PURGE_MASCOT_IPC_END \*\/\r?\n?/g;
const PRELOAD_BLOCK_RE = /\r?\n?\/\* AGY_PURGE_MASCOT_PRELOAD_START:[a-f0-9]{6,64} \*\/[\s\S]*?\/\* AGY_PURGE_MASCOT_PRELOAD_END \*\/\r?\n?/g;

function shortHash(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 12);
}

function buildMascotIpcBody() {
  return `;(() => {
  try {
    if (globalThis.__agyPurgeMascotIpc) return;
    const electron = require('electron');
    const ipcMain = electron && electron.ipcMain;
    if (!ipcMain || typeof ipcMain.handle !== 'function') return;
    globalThis.__agyPurgeMascotIpc = true;

    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');

    const CHANNEL = 'agy-purge:mascot';
    const PACK_ID_RE = /^[a-zA-Z0-9_-]{1,48}$/;
    const VALID_DOCKS = new Set(['bottom-right', 'bottom-left', 'top-right', 'top-left']);
    const MAX_IMAGE_BYTES = ${MAX_IMAGE_BYTES};
    const MAX_PACK_BYTES = ${MAX_PACK_BYTES};
    const IMAGE_MIME = ${JSON.stringify(IMAGE_MIME)};
    const MASCOT_STATES = ${JSON.stringify(MASCOT_STATES)};
    const VALID_RECOLORS = new Set(${JSON.stringify(VALID_RECOLORS)});
    const VALID_AURAS = new Set(${JSON.stringify(VALID_AURAS)});
    const HEX_COLOR_RE = /^#[0-9a-fA-F]{3,8}$/;
    const RGBA_COLOR_RE = /^rgba?\\(\\s*\\d{1,3}\\s*,\\s*\\d{1,3}\\s*,\\s*\\d{1,3}(?:\\s*,\\s*(?:0|1|0?\\.\\d+))?\\s*\\)$/;
    const BUNDLED_ORDER = new Map([['whale', 0], ['whale-gemini', 1], ['hajimi', 2], ['doro', 3]]);
    const DEFAULT_LINES = ${JSON.stringify(DEFAULT_LINES)};
    const DEFAULTS = ${JSON.stringify(MASCOT_DEFAULTS)};

    const normRecolor = (raw) => {
      const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
      return VALID_RECOLORS.has(s) ? s : 'none';
    };
    const normTheme = (raw) => {
      const out = { accent: null, accent2: null, accent3: null, glow: null, aura: 'none' };
      if (!raw || typeof raw !== 'object') return out;
      for (const k of ['accent', 'accent2', 'accent3']) {
        const v = typeof raw[k] === 'string' ? raw[k].trim() : '';
        if (HEX_COLOR_RE.test(v)) out[k] = v;
      }
      const g = typeof raw.glow === 'string' ? raw.glow.trim() : '';
      if (HEX_COLOR_RE.test(g) || RGBA_COLOR_RE.test(g)) out.glow = g;
      const a = typeof raw.aura === 'string' ? raw.aura.trim().toLowerCase() : '';
      if (VALID_AURAS.has(a)) out.aura = a;
      return out;
    };

    const expandHome = (p) => {
      if (!p) return p;
      if (p === '~') return os.homedir();
      if (p.startsWith('~/') || p.startsWith('~\\\\')) return path.join(os.homedir(), p.slice(2));
      return p;
    };
    const envDir = (name) => {
      const v = process.env && process.env[name];
      return v && String(v).trim() ? path.resolve(expandHome(String(v).trim())) : null;
    };
    const resolvePaths = () => {
      const gDir = envDir('AGY_PURGE_GEMINI_DIR') || envDir('GEMINI_DIR') || path.join(os.homedir(), '.gemini');
      const cfgRoot = envDir('ANTIGRAVITY_CONFIG_DIR') || envDir('GEMINI_CONFIG_DIR') || path.join(gDir, 'config');
      const dDir = envDir('AGY_PURGE_DATA') || envDir('PLUGIN_DATA') || path.join(gDir, 'antigravity', 'plugin_data', 'agy-purge');
      const pluginMascots = path.join(cfgRoot, 'plugins', 'agy-purge', 'assets', 'mascots');
      return { gDir, cfgRoot, dataDir: dDir, pluginMascots };
    };

    const readJsonSafe = (file) => {
      try {
        if (!fs.existsSync(file)) return null;
        return JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch {
        return undefined;
      }
    };
    const writeJsonAtomic = (file, obj) => {
      try {
        const dir = path.dirname(file);
        fs.mkdirSync(dir, { recursive: true });
        const text = JSON.stringify(obj, null, 2) + '\\n';
        const tmp = file + '.' + process.pid + '.tmp';
        try {
          fs.writeFileSync(tmp, text, 'utf8');
          fs.renameSync(tmp, file);
          return true;
        } catch {
          try { fs.rmSync(tmp, { force: true }); } catch {}
          fs.writeFileSync(file, text, 'utf8');
          return true;
        }
      } catch {
        return false;
      }
    };
    const clamp = (n, lo, hi, fb) => {
      const v = Number(n);
      return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : fb;
    };
    const isValidPackId = (id) => typeof id === 'string' && PACK_ID_RE.test(id);

    const normalizeStored = (raw) => {
      const out = { ...DEFAULTS };
      if (!raw || typeof raw !== 'object') return out;
      if (typeof raw.applied === 'boolean') out.applied = raw.applied;
      if (typeof raw.enabled === 'boolean') out.enabled = raw.enabled;
      if (isValidPackId(raw.packId)) out.packId = raw.packId;
      if (raw.x === null || Number.isFinite(Number(raw.x))) out.x = raw.x === null ? null : Math.round(Number(raw.x));
      if (raw.y === null || Number.isFinite(Number(raw.y))) out.y = raw.y === null ? null : Math.round(Number(raw.y));
      if (raw.scale !== undefined) out.scale = clamp(raw.scale, 0.5, 2.5, DEFAULTS.scale);
      if (raw.opacity !== undefined) out.opacity = clamp(raw.opacity, 0.2, 1, DEFAULTS.opacity);
      if (typeof raw.muted === 'boolean') out.muted = raw.muted;
      if (typeof raw.minimized === 'boolean') out.minimized = raw.minimized;
      if (typeof raw.dock === 'string' && VALID_DOCKS.has(raw.dock)) out.dock = raw.dock;
      if (typeof raw.pluginAssetsDir === 'string' && raw.pluginAssetsDir.trim()) out.pluginAssetsDir = raw.pluginAssetsDir;
      else if (raw.pluginAssetsDir === null) out.pluginAssetsDir = null;
      return out;
    };

    const configSigOf = (dataDir) => {
      let c = '0:0';
      try {
        const s = fs.statSync(path.join(dataDir, 'mascot.json'));
        c = Math.trunc(s.mtimeMs) + ':' + s.size;
      } catch {}
      let d = '0';
      try {
        const s = fs.statSync(path.join(dataDir, 'mascots'));
        d = String(Math.trunc(s.mtimeMs));
      } catch {}
      return c + '|' + d;
    };

    const safeInside = (rootDir, relPath) => {
      if (typeof relPath !== 'string' || !relPath.trim()) return null;
      if (relPath.includes('\\0') || path.isAbsolute(relPath) || /^[a-zA-Z]:/.test(relPath)) return null;
      const rootAbs = path.resolve(rootDir);
      const cand = path.resolve(rootAbs, relPath);
      const rel = path.relative(rootAbs, cand);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
      try {
        const rr = fs.realpathSync(rootAbs);
        const rc = fs.realpathSync(cand);
        const rrel = path.relative(rr, rc);
        if (!rrel || rrel.startsWith('..') || path.isAbsolute(rrel)) return null;
        return rc;
      } catch {
        return null;
      }
    };

    const resolveChainIpc = (id, rawMap) => {
      const chain = [];
      const seen = new Set();
      let cur = id;
      while (cur) {
        if (seen.has(cur) || chain.length >= 4) return null;
        const item = rawMap.get(cur);
        if (!item) return null;
        seen.add(cur);
        chain.push(item);
        cur = item.basePack || null;
      }
      return chain.reverse();
    };

    const mergedStatesIpc = (chain) => {
      const stMap = new Map();
      for (const node of chain) {
        const mf = readJsonSafe(path.join(node.dir, 'manifest.json')) || {};
        const rawSt = mf.states && typeof mf.states === 'object' ? mf.states : {};
        const entries = Object.entries(rawSt);
        if (entries.length) {
          for (const [k, v] of entries) stMap.set(k, { dir: node.dir, rel: v });
        } else if (!node.basePack) {
          try {
            const imgs = fs.readdirSync(node.dir, { withFileTypes: true })
              .filter((f) => f.isFile() && IMAGE_MIME[path.extname(f.name).toLowerCase()])
              .map((f) => f.name).sort();
            if (imgs.length) stMap.set('idle', { dir: node.dir, rel: imgs[0] });
          } catch {}
        }
      }
      return stMap;
    };

    const listPacks = (paths, cfg) => {
      const roots = [];
      const addRoot = (dir, origin) => {
        if (!dir) return;
        const abs = path.resolve(dir);
        if (roots.some((r) => r.dir === abs)) return;
        try {
          if (fs.statSync(abs).isDirectory()) roots.push({ dir: abs, origin });
        } catch {}
      };
      addRoot(path.join(paths.dataDir, 'mascots'), 'user');
      if (cfg && cfg.pluginAssetsDir) addRoot(cfg.pluginAssetsDir, 'bundled');
      addRoot(paths.pluginMascots, 'bundled');

      const rawMap = new Map();
      for (const r of roots) {
        let entries = [];
        try { entries = fs.readdirSync(r.dir, { withFileTypes: true }); } catch { continue; }
        for (const e of entries) {
          if (!e.isDirectory() || !isValidPackId(e.name)) continue;
          const packDir = path.join(r.dir, e.name);
          const mf = readJsonSafe(path.join(packDir, 'manifest.json'));
          const id = mf && isValidPackId(mf.id) ? mf.id : e.name;
          if (rawMap.has(id)) continue;
          const basePack = mf && isValidPackId(mf.basePack) && mf.basePack !== id ? mf.basePack : null;
          let count = 0;
          const states = mf && mf.states && typeof mf.states === 'object' ? mf.states : {};
          for (const v of Object.values(states)) {
            const abs = safeInside(packDir, v);
            if (!abs || !IMAGE_MIME[path.extname(abs).toLowerCase()]) continue;
            try {
              if (fs.statSync(abs).isFile()) count += 1;
            } catch {}
          }
          if (count === 0 && !basePack) {
            try {
              for (const f of fs.readdirSync(packDir, { withFileTypes: true })) {
                if (f.isFile() && IMAGE_MIME[path.extname(f.name).toLowerCase()]) count += 1;
              }
            } catch {}
          }
          if (count === 0 && !basePack) continue;
          rawMap.set(id, {
            id,
            name: mf && typeof mf.name === 'string' && mf.name.trim() ? mf.name.trim() : id,
            baseSize: clamp(mf && mf.baseSize, 72, 260, 136),
            basePack,
            recolor: normRecolor(mf && mf.recolor),
            theme: normTheme(mf && mf.theme),
            origin: r.origin,
            dir: packDir,
            stateCount: count,
          });
        }
      }
      const out = [];
      for (const item of rawMap.values()) {
        const chain = resolveChainIpc(item.id, rawMap);
        if (!chain) continue;
        const stMap = mergedStatesIpc(chain);
        let count = 0;
        for (const ent of stMap.values()) {
          const abs = safeInside(ent.dir, ent.rel);
          if (!abs || !IMAGE_MIME[path.extname(abs).toLowerCase()]) continue;
          try { if (fs.statSync(abs).isFile()) count += 1; } catch {}
        }
        if (count === 0) continue;
        out.push({ ...item, stateCount: count, _chain: chain });
      }
      return out.sort((a, b) => {
        if (a.origin !== b.origin) return a.origin === 'user' ? -1 : 1;
        const oa = BUNDLED_ORDER.has(a.id) ? BUNDLED_ORDER.get(a.id) : 99;
        const ob = BUNDLED_ORDER.has(b.id) ? BUNDLED_ORDER.get(b.id) : 99;
        if (oa !== ob) return oa - ob;
        return a.id.localeCompare(b.id);
      });
    };

    const loadPack = (packs, packId) => {
      const target = (isValidPackId(packId) && packs.find((p) => p.id === packId)) || packs[0];
      if (!target) return { ok: false, pack: null, assets: {}, warnings: ['无可用皮肤包'] };
      const mf = readJsonSafe(path.join(target.dir, 'manifest.json')) || {};
      const stMap = mergedStatesIpc(target._chain || [target]);
      const assets = {};
      const warnings = [];
      const seen = new Map();
      let total = 0;
      for (const [st, ent] of stMap.entries()) {
        const abs = safeInside(ent.dir, ent.rel);
        if (!abs) { warnings.push('skip:' + st); continue; }
        const mime = IMAGE_MIME[path.extname(abs).toLowerCase()];
        if (!mime) { warnings.push('mime:' + st); continue; }
        if (seen.has(abs)) { assets[st] = seen.get(abs); continue; }
        try {
          const stat = fs.statSync(abs);
          if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_IMAGE_BYTES || total + stat.size > MAX_PACK_BYTES) {
            warnings.push('size:' + st);
            continue;
          }
          const uri = 'data:' + mime + ';base64,' + fs.readFileSync(abs).toString('base64');
          total += stat.size;
          seen.set(abs, uri);
          assets[st] = uri;
        } catch {
          warnings.push('read:' + st);
        }
      }
      const rawLines = mf.lines && typeof mf.lines === 'object' ? mf.lines : {};
      const lines = {};
      for (const s of MASCOT_STATES) {
        const arr = Array.isArray(rawLines[s]) ? rawLines[s].filter((x) => typeof x === 'string' && x.trim()) : [];
        lines[s] = arr.length ? arr : DEFAULT_LINES[s];
      }
      return {
        ok: Object.keys(assets).length > 0,
        pack: {
          id: target.id,
          name: target.name,
          baseSize: target.baseSize,
          basePack: target.basePack || null,
          recolor: target.recolor || 'none',
          theme: target.theme || normTheme(null),
          origin: target.origin,
          lines,
        },
        assets,
        warnings,
      };
    };

    const readTailEvents = (dataDir) => {
      const file = path.join(dataDir, 'log', 'events.jsonl');
      try {
        const stat = fs.statSync(file);
        if (!stat.isFile() || stat.size <= 0) return [];
        const len = Math.min(4096, stat.size);
        const start = stat.size - len;
        const fd = fs.openSync(file, 'r');
        const buf = Buffer.alloc(len);
        try { fs.readSync(fd, buf, 0, len, start); } finally { fs.closeSync(fd); }
        let text = buf.toString('utf8');
        if (start > 0) {
          const nl = text.indexOf('\\n');
          text = nl >= 0 ? text.slice(nl + 1) : '';
        }
        const out = [];
        for (const line of text.split(/\\r?\\n/)) {
          if (!line.trim()) continue;
          try {
            const j = JSON.parse(line);
            if (j && typeof j === 'object' && j.event) out.push(j);
          } catch {}
        }
        return out.slice(-12);
      } catch {
        return [];
      }
    };

    const readStatus = (paths, cfg, enabledFlag) => {
      const runtimeCfg = readJsonSafe(path.join(paths.dataDir, 'config.json')) || {};
      const divertCfg = readJsonSafe(path.join(paths.dataDir, 'divert.json')) || {};
      const state = readJsonSafe(path.join(paths.dataDir, 'state.json')) || {};
      let lastInjection = null;
      if (state.conversations && typeof state.conversations === 'object') {
        const sorted = Object.values(state.conversations).sort((a, b) => String(b?.at || '').localeCompare(String(a?.at || '')));
        if (sorted[0]) lastInjection = sorted[0];
      }
      if (!lastInjection && state.lastInjection) lastInjection = state.lastInjection;
      let hookErrorMtimeMs = 0;
      try { hookErrorMtimeMs = Math.trunc(fs.statSync(path.join(paths.dataDir, 'log', 'hook-errors.log')).mtimeMs); } catch {}
      return {
        ok: true,
        enabled: enabledFlag,
        configSig: configSigOf(paths.dataDir),
        layers: runtimeCfg.layers || { inject: true, gate: true, continue: true, log: true },
        divert: { applied: Boolean(divertCfg.applied), port: Number(divertCfg.port) || 50100 },
        lastInjection,
        recentEvents: readTailEvents(paths.dataDir),
        hookErrorMtimeMs,
        hostVersion: (state.anchor && state.anchor.version) || null,
      };
    };

    const readStateStrict = (paths) => {
      const file = path.join(paths.dataDir, 'mascot.json');
      const raw = readJsonSafe(file);
      if (!raw || typeof raw !== 'object' || raw.applied !== true) {
        return { enabled: false, cfg: null, raw };
      }
      const cfg = normalizeStored(raw);
      return { enabled: cfg.enabled === true, cfg, raw };
    };

    if (typeof ipcMain.removeHandler === 'function') {
      try { ipcMain.removeHandler(CHANNEL); } catch {}
    }

    ipcMain.handle(CHANNEL, async (_ev, req) => {
      try {
        const paths = resolvePaths();
        const op = req && typeof req.op === 'string' ? req.op : 'status';
        const strict = readStateStrict(paths);

        if (op === 'status') {
          return readStatus(paths, strict.cfg, strict.enabled);
        }

        if (op === 'init') {
          const configSig = configSigOf(paths.dataDir);
          if (!strict.enabled || !strict.cfg) {
            return { ok: true, enabled: false, configSig, config: null, packs: [], activePack: null, assets: {}, status: null };
          }
          const packs = listPacks(paths, strict.cfg);
          const loaded = loadPack(packs, strict.cfg.packId);
          return {
            ok: true,
            enabled: true,
            configSig,
            config: strict.cfg,
            packs: packs.map(({ dir, _chain, ...pub }) => pub),
            activePack: loaded.pack,
            assets: loaded.assets,
            warnings: loaded.warnings,
            status: readStatus(paths, strict.cfg, true),
          };
        }

        if (op === 'select-pack') {
          if (!strict.cfg || !isValidPackId(req && req.packId)) return { ok: false, error: 'invalid-pack' };
          const packs = listPacks(paths, strict.cfg);
          if (!packs.some((p) => p.id === req.packId)) return { ok: false, error: 'pack-not-found' };
          const loaded = loadPack(packs, req.packId);
          if (!loaded.ok || !loaded.pack || loaded.pack.id !== req.packId) {
            return { ok: false, error: 'pack-unreadable', warnings: loaded.warnings || [] };
          }
          const next = { ...strict.cfg, packId: req.packId };
          if (!writeJsonAtomic(path.join(paths.dataDir, 'mascot.json'), next)) {
            return { ok: false, error: 'write-failed' };
          }
          return {
            ok: true,
            configSig: configSigOf(paths.dataDir),
            config: next,
            activePack: loaded.pack,
            assets: loaded.assets,
          };
        }

        if (op === 'save-config') {
          if (!strict.cfg) return { ok: false, error: 'not-applied' };
          const p = req && req.patch && typeof req.patch === 'object' ? req.patch : {};
          const next = { ...strict.cfg };
          if (typeof p.enabled === 'boolean') next.enabled = p.enabled;
          if (isValidPackId(p.packId)) next.packId = p.packId;
          if (p.x === null) next.x = null;
          else if (p.x !== undefined && Number.isFinite(Number(p.x))) next.x = Math.round(Number(p.x));
          if (p.y === null) next.y = null;
          else if (p.y !== undefined && Number.isFinite(Number(p.y))) next.y = Math.round(Number(p.y));
          if (p.scale !== undefined) next.scale = clamp(p.scale, 0.5, 2.5, next.scale);
          if (p.opacity !== undefined) next.opacity = clamp(p.opacity, 0.2, 1, next.opacity);
          if (typeof p.muted === 'boolean') next.muted = p.muted;
          if (typeof p.minimized === 'boolean') next.minimized = p.minimized;
          if (typeof p.dock === 'string' && VALID_DOCKS.has(p.dock)) next.dock = p.dock;
          if (!writeJsonAtomic(path.join(paths.dataDir, 'mascot.json'), next)) {
            return { ok: false, error: 'write-failed' };
          }
          return { ok: true, configSig: configSigOf(paths.dataDir), config: next };
        }

        return { ok: false, error: 'unknown-op' };
      } catch (err) {
        return { ok: false, error: String(err && err.message ? err.message : err) };
      }
    });
  } catch {}
})();`;
}

export function buildMascotIpcSnippet() {
  const body = buildMascotIpcBody();
  const hash = shortHash(body);
  return {
    hash,
    code: `${MASCOT_IPC_START_PREFIX}${hash} */\n${body}\n${MASCOT_IPC_END}`,
  };
}

export function buildMascotPreloadSnippet() {
  const body = buildMascotPreloadRuntimeSource();
  const hash = shortHash(body);
  return {
    hash,
    code: `${MASCOT_PRELOAD_START_PREFIX}${hash} */\n${body}\n${MASCOT_PRELOAD_END}`,
  };
}

function upsertMarkedBlock(source, re, snippetCode) {
  re.lastIndex = 0;
  if (re.test(source)) {
    re.lastIndex = 0;
    return source.replace(re, () => `\n${snippetCode}\n`);
  }
  const sep = source.endsWith('\n') ? '' : '\n';
  return `${source}${sep}\n${snippetCode}\n`;
}

function stripMarkedBlock(source, re) {
  re.lastIndex = 0;
  return source.replace(re, '\n').replace(/\n{3,}$/g, '\n');
}

export function statusMascotAsar(asarPath) {
  const expectedIpcHash = buildMascotIpcSnippet().hash;
  const expectedPreloadHash = buildMascotPreloadSnippet().hash;
  try {
    if (!asarPath || !fs.existsSync(asarPath)) {
      return { state: 'unknown', applied: false, drifted: false, expectedIpcHash, expectedPreloadHash, why: 'asar-missing' };
    }
    const asar = openAsar(asarPath);
    const m = hasMascotMarkers(asar);
    if (m.why) {
      return { state: 'unknown', applied: false, drifted: false, expectedIpcHash, expectedPreloadHash, why: m.why };
    }
    if (m.partial) {
      return { state: 'partial', applied: false, drifted: true, ...m, expectedIpcHash, expectedPreloadHash };
    }
    if (!m.applied) {
      return { state: 'pending', applied: false, drifted: false, ...m, expectedIpcHash, expectedPreloadHash };
    }
    const drifted = m.ipcHash !== expectedIpcHash || m.preloadHash !== expectedPreloadHash;
    return {
      state: drifted ? 'drift' : 'applied',
      applied: true,
      drifted,
      ...m,
      expectedIpcHash,
      expectedPreloadHash,
    };
  } catch (error) {
    return { state: 'error', applied: false, drifted: false, expectedIpcHash, expectedPreloadHash, why: error.message };
  }
}

export function planMascotAsar(asarPath) {
  try {
    const asar = openAsar(asarPath);
    const loc = locateMascotTargets(asar);
    if (!loc.ok) return { ok: false, changed: false, why: loc.why };
    const ipcSnip = buildMascotIpcSnippet();
    const preSnip = buildMascotPreloadSnippet();
    const m = hasMascotMarkers(asar);
    if (m.applied && m.ipcHash === ipcSnip.hash && m.preloadHash === preSnip.hash) {
      return { ok: true, changed: false, ipcPath: loc.ipcPath, preloadPath: loc.preloadPath, ipcHash: ipcSnip.hash, preloadHash: preSnip.hash };
    }
    const ipcBefore = readEntry(asar, loc.ipcPath).toString('utf8');
    const preBefore = readEntry(asar, loc.preloadPath).toString('utf8');
    const ipcAfter = upsertMarkedBlock(ipcBefore, IPC_BLOCK_RE, ipcSnip.code);
    const preAfter = upsertMarkedBlock(preBefore, PRELOAD_BLOCK_RE, preSnip.code);
    const overrides = new Map([
      [loc.ipcPath, Buffer.from(ipcAfter, 'utf8')],
      [loc.preloadPath, Buffer.from(preAfter, 'utf8')],
    ]);
    return {
      ok: true,
      changed: ipcAfter !== ipcBefore || preAfter !== preBefore,
      ipcPath: loc.ipcPath,
      preloadPath: loc.preloadPath,
      ipcHash: ipcSnip.hash,
      preloadHash: preSnip.hash,
      overrides,
    };
  } catch (error) {
    return { ok: false, changed: false, why: error.message };
  }
}

export function applyMascotAsar(
  asarPath,
  { hostRoot = null, dataDir = null, pluginAssetsDir = null, preserveEnabled = false } = {},
) {
  try {
    if (!asarPath || !fs.existsSync(asarPath)) {
      return { ok: false, changed: false, why: 'asar-missing', note: '未找到 app.asar' };
    }
    ensureAsarBackup(asarPath);
    const plan = planMascotAsar(asarPath);
    if (!plan.ok) return { ok: false, changed: false, why: plan.why, note: `看板娘锚点未命中：${plan.why}` };

    if (plan.changed) {
      const orig = openAsar(asarPath);
      const packed = packAsar(orig, plan.overrides);
      const v = verifyPacked(orig, packed, plan.overrides, hostRoot);
      if (!v.ok) {
        return { ok: false, changed: false, why: v.reasons.join(','), note: `asar 自检失败：${v.reasons.join(', ')}` };
      }
      writeAsarAtomic(asarPath, packed);
    }

    if (dataDir) {
      const cur = mascotConfig(dataDir);
      const patch = { applied: true };
      if (!preserveEnabled || !cur.exists) patch.enabled = true;
      if (pluginAssetsDir) patch.pluginAssetsDir = pluginAssetsDir;
      saveMascotConfig(dataDir, patch, { allowSystem: true });
    }

    return {
      ok: true,
      changed: plan.changed,
      ipcPath: plan.ipcPath,
      preloadPath: plan.preloadPath,
      note: plan.changed ? `看板娘挂钩已写入（${plan.ipcPath} + ${plan.preloadPath}）` : '看板娘挂钩已是最新',
    };
  } catch (error) {
    return { ok: false, changed: false, why: error.message, note: `看板娘写入失败：${error.message}` };
  }
}

export function revertMascotAsar(asarPath, { hostRoot = null, dataDir = null } = {}) {
  const markReverted = () => {
    if (dataDir && fs.existsSync(mascotConfigPath(dataDir))) {
      saveMascotConfig(dataDir, { applied: false }, { allowSystem: true });
    }
  };
  try {
    if (!asarPath || !fs.existsSync(asarPath)) {
      return { ok: false, changed: false, mode: 'noop', why: 'asar-missing', note: '未找到 app.asar' };
    }
    const st = asarPatchState(asarPath);
    if (!st.valid) {
      return {
        ok: false,
        changed: false,
        mode: 'error',
        why: st.why || 'asar-unreadable',
        note: `app.asar 无法读取或已损坏：${st.why || 'unknown'}`,
      };
    }
    const backup = asarBackupPath(asarPath);
    const hasMascot = Boolean(st.mascot.applied || st.mascot.partial);
    const backupClean = fs.existsSync(backup) && asarPatchState(backup).clean;

    if (!hasMascot) {
      if (!st.divert.local && fs.existsSync(backup)) fs.rmSync(backup, { force: true });
      markReverted();
      return { ok: true, changed: false, mode: 'noop', note: 'app.asar 未包含看板娘挂钩' };
    }

    if (!st.divert.local && backupClean) {
      writeAsarAtomic(asarPath, fs.readFileSync(backup));
      fs.rmSync(backup, { force: true });
      markReverted();
      return { ok: true, changed: true, mode: 'backup', note: 'app.asar 已从原版备份还原' };
    }

    const cur = openAsar(asarPath);
    const loc = locateMascotTargets(cur);
    if (!loc.ok) return { ok: false, changed: false, mode: 'surgical', why: loc.why, note: `定位看板娘目标失败：${loc.why}` };

    let bakAsar = null;
    if (backupClean) {
      try { bakAsar = openAsar(backup); } catch { bakAsar = null; }
    }

    const restoreOne = (p, re) => {
      if (bakAsar) {
        const origEntry = readEntry(bakAsar, p);
        if (origEntry) return Buffer.from(origEntry);
      }
      const curText = readEntry(cur, p).toString('utf8');
      return Buffer.from(stripMarkedBlock(curText, re), 'utf8');
    };

    const overrides = new Map([
      [loc.ipcPath, restoreOne(loc.ipcPath, IPC_BLOCK_RE)],
      [loc.preloadPath, restoreOne(loc.preloadPath, PRELOAD_BLOCK_RE)],
    ]);
    const packed = packAsar(cur, overrides);
    const v = verifyPacked(cur, packed, overrides, hostRoot);
    if (!v.ok) return { ok: false, changed: false, mode: 'surgical', why: v.reasons.join(','), note: `asar 自检失败：${v.reasons.join(', ')}` };
    writeAsarAtomic(asarPath, packed);
    markReverted();
    return {
      ok: true,
      changed: true,
      mode: 'surgical',
      note: st.divert.local ? '仅移除看板娘挂钩（已保留 divert 端点与原版备份）' : '已按标记剥离移除看板娘挂钩',
    };
  } catch (error) {
    return { ok: false, changed: false, mode: 'surgical', why: error.message, note: `看板娘回滚失败：${error.message}` };
  }
}
