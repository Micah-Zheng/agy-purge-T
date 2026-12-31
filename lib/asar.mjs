/**
 * agy-purge — app.asar 读写（零依赖）
 *
 * 只做「读整包 → 改写一个模块 → 重打包」这一条路径，用于把模型端点常量
 * 指向本地 divert 代理。所有写盘前都必须过 verifyPacked。
 *
 * 布局（Electron asar）：
 *   u32@0 = 4；u32@4 = headerTotal；u32@8 = payloadAligned；u32@12 = jsonLen
 *   json@16（尾 4 字节对齐）；数据段起点 = 8 + headerTotal
 */
import crypto from 'node:crypto';
import fs from 'node:fs';

const ALIGN = 4;
const align4 = (n) => Math.ceil(n / ALIGN) * ALIGN;

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function walk(node, prefix, out) {
  for (const [name, child] of Object.entries(node.files || {})) {
    const p = `${prefix}/${name}`;
    if (child.files) {
      walk(child, p, out);
    } else {
      out.push({
        path: p,
        size: Number(child.size),
        unpacked: Boolean(child.unpacked),
        offset: child.offset === undefined ? null : Number(child.offset),
        integrity: child.integrity || null,
      });
    }
  }
}

export class AsarError extends Error {}

export function openAsar(input) {
  const buf = Buffer.isBuffer(input) ? input : fs.readFileSync(input);
  if (buf.length < 16) throw new AsarError('too-small');
  if (buf.readUInt32LE(0) !== 4) throw new AsarError('bad-magic');
  const headerTotal = buf.readUInt32LE(4);
  const payloadAligned = buf.readUInt32LE(8);
  const jsonLen = buf.readUInt32LE(12);
  const problems = [];
  if (16 + jsonLen > buf.length) problems.push('json-overruns');
  if (headerTotal !== align4(4 + jsonLen) + 4) problems.push('headerTotal-mismatch');
  if (payloadAligned !== align4(4 + jsonLen)) problems.push('payloadAligned-mismatch');
  const dataStart = 8 + headerTotal;
  if (dataStart > buf.length) problems.push('dataStart-overruns');
  if (problems.length) throw new AsarError(`header-inconsistent:${problems.join(',')}`);
  let header;
  try {
    header = JSON.parse(buf.subarray(16, 16 + jsonLen).toString('utf8'));
  } catch {
    throw new AsarError('json-unparseable');
  }
  const entries = [];
  walk(header, '', entries);
  return { buf, header, entries, dataStart, size: buf.length };
}

export function readEntry(asar, p) {
  const e = asar.entries.find((x) => x.path === p);
  if (!e || e.unpacked || e.offset === null) return null;
  const start = asar.dataStart + e.offset;
  return asar.buf.subarray(start, start + e.size);
}

export function findByContent(asar, needles, { maxBytes = 1 << 20 } = {}) {
  const hits = [];
  for (const e of asar.entries) {
    if (e.unpacked || e.size > maxBytes) continue;
    const body = readEntry(asar, e.path);
    if (body && needles.every((n) => body.includes(Buffer.from(n, 'utf8')))) hits.push(e.path);
  }
  return hits;
}

function readBody(asar, e) {
  const start = asar.dataStart + e.offset;
  return asar.buf.subarray(start, start + e.size);
}

function integrityOf(data, blockSize = 4194304) {
  const bs = blockSize > 0 ? blockSize : 4194304;
  const blocks = [];
  for (let i = 0; i < data.length; i += bs) blocks.push(sha256(data.subarray(i, i + bs)));
  if (!blocks.length) blocks.push(sha256(Buffer.alloc(0)));
  return { algorithm: 'SHA256', hash: sha256(data), blockSize: bs, blocks };
}

/** 打包：overrides 为 `Map<path, Buffer>`；unpacked 条目原样搬运，不占数据段。 */
function nodeAt(tree, p) {
  let node = tree;
  for (const part of p.split('/').filter(Boolean)) {
    node = node.files && node.files[part];
    if (!node) return null;
  }
  return node;
}

/** 打包：overrides 为 `Map<path, Buffer>`；保留原 header 里的所有字段（executable 等）。 */
export function packAsar(asar, overrides = new Map()) {
  const tree = JSON.parse(JSON.stringify(asar.header));
  const placed = [];
  const paths = asar.entries.map((e) => e.path).sort();
  for (const p of paths) {
    const e = asar.entries.find((x) => x.path === p);
    if (e.unpacked) continue;
    const node = nodeAt(tree, p);
    if (!node) continue;
    const body = overrides.has(p) ? overrides.get(p) : readBody(asar, e);
    if (overrides.has(p)) {
      node.size = body.length;
      node.integrity = integrityOf(body, e.integrity?.blockSize);
    }
    placed.push({ node, body });
  }
  let cursor = 0;
  for (const item of placed) {
    cursor = align4(cursor);
    item.node.offset = String(cursor);
    cursor += item.body.length;
  }
  const json = JSON.stringify(tree);
  const jsonLen = Buffer.byteLength(json);
  const payloadAligned = align4(4 + jsonLen);
  const headerTotal = payloadAligned + 4;
  const dataStart = 8 + headerTotal;
  const total = align4(dataStart + cursor);
  const out = Buffer.alloc(total, 0);
  out.writeUInt32LE(4, 0);
  out.writeUInt32LE(headerTotal, 4);
  out.writeUInt32LE(payloadAligned, 8);
  out.writeUInt32LE(jsonLen, 12);
  out.write(json, 16, 'utf8');
  let c = 0;
  for (const item of placed) {
    c = align4(c);
    item.body.copy(out, dataStart + c);
    c += item.body.length;
  }
  return out;
}

/** 四条宿主口径自检；任一不过不得落盘。 */
export function verifyPacked(original, packedBuf, overrides = new Map(), hostRoot = null) {
  const reasons = [];
  let packed;
  try {
    packed = openAsar(packedBuf);
  } catch (error) {
    return { ok: false, reasons: [`open-failed:${error.message}`] };
  }
  if (packed.dataStart >= packed.size) reasons.push('dataStart-out-of-range');
  const pkgBuf = readEntry(packed, '/package.json');
  if (!pkgBuf) reasons.push('package.json-missing');
  else {
    try {
      JSON.parse(pkgBuf.toString('utf8'));
    } catch {
      reasons.push('package.json-unparsable');
    }
  }
  const origUnpacked = original.entries.filter((e) => e.unpacked).length;
  const newUnpacked = packed.entries.filter((e) => e.unpacked).length;
  if (origUnpacked !== newUnpacked) reasons.push(`unpacked-count:${newUnpacked}/${origUnpacked}`);
  if (hostRoot) {
    let missing = 0;
    for (const e of packed.entries.filter((x) => x.unpacked)) {
      const file = `${hostRoot}/resources/app.asar.unpacked/${e.path.split('/').filter(Boolean).join('/')}`;
      if (!fs.existsSync(file)) missing += 1;
    }
    if (missing) reasons.push(`unpacked-missing-on-disk:${missing}`);
  }
  let changed = 0;
  for (const e of original.entries) {
    if (e.unpacked || overrides.has(e.path)) continue;
    const a = readBody(original, e);
    const b = packed.entries.find((x) => x.path === e.path);
    if (!b) {
      changed += 1;
      continue;
    }
    const c = readBody(packed, b);
    if (sha256(a) !== sha256(c)) changed += 1;
  }
  if (changed) reasons.push(`bytes-changed:${changed}`);
  if (packed.entries.length !== original.entries.length) {
    reasons.push(`entry-count:${packed.entries.length}/${original.entries.length}`);
  }
  return { ok: reasons.length === 0, reasons };
}

/* ------------------------------------------------------------ divert 端点改写 */

const LOCAL_RE = /^http:\/\/127\.0\.0\.1:\d+$/;

export function divertModule(asar) {
  const hits = findByContent(asar, ['LS_CLOUD_CODE_ENDPOINT', '--cloud_code_endpoint']);
  if (hits.length === 1) return { ok: true, path: hits[0], via: 'const' };
  if (hits.length > 1) return { ok: false, why: 'ambiguous', hits };
  // 次要锚点：直接找 cloudcode 端点 URL 字面量（常量名被改 / 模块被拆分时的回退）
  const urlHits = findByContent(asar, ['daily-cloudcode-pa.googleapis.com']);
  if (urlHits.length === 1) return { ok: true, path: urlHits[0], via: 'url' };
  return { ok: false, why: urlHits.length ? 'ambiguous' : 'module-missing', hits: urlHits };
}

export function divertConstants(asar, modulePath, via = 'const') {
  const text = readEntry(asar, modulePath)?.toString('utf8') || '';
  const all = [...text.matchAll(/'https?:\/\/[^'\s]+'/g)].map((m) => m[0]);
  return via === 'url' ? all.filter((c) => /cloudcode-pa\.googleapis\.com/i.test(c)) : all;
}

export function planDivert(asarPath, port) {
  const asar = openAsar(asarPath);
  const loc = divertModule(asar);
  if (!loc.ok) return { ok: false, why: loc.why };
  const text = readEntry(asar, loc.path).toString('utf8');
  const consts = divertConstants(asar, loc.path, loc.via);
  if (consts.length === 0) return { ok: false, why: 'constants-missing' };
  if (consts.every((c) => LOCAL_RE.test(c.slice(1, -1)))) {
    return { ok: true, changed: false, path: loc.path, via: loc.via, port: Number(consts[0].slice(1, -1).split(':').pop()), constants: consts };
  }
  const base = `http://127.0.0.1:${port}`;
  let next = text;
  for (const c of consts) next = next.split(c).join(`'${base}'`);
  return { ok: true, changed: next !== text, path: loc.path, via: loc.via, constants: consts, override: Buffer.from(next, 'utf8') };
}

export function statusDivert(asarPath) {
  try {
    const asar = openAsar(asarPath);
    const loc = divertModule(asar);
    if (!loc.ok) return { state: 'unknown', why: loc.why };
    const consts = divertConstants(asar, loc.path, loc.via);
    const local = consts.length > 0 && consts.every((c) => LOCAL_RE.test(c.slice(1, -1)));
    const port = local ? Number(consts[0].slice(1, -1).split(':').pop()) : null;
    return { state: local ? 'local' : 'remote', local, port, via: loc.via, constants: consts };
  } catch (error) {
    return { state: 'error', why: error.message };
  }
}

/* ----------------------------------------------------- 多补丁协调与安全落盘 */

export const MASCOT_IPC_START_PREFIX = '/* AGY_PURGE_MASCOT_IPC_START:';
export const MASCOT_IPC_END = '/* AGY_PURGE_MASCOT_IPC_END */';
export const MASCOT_PRELOAD_START_PREFIX = '/* AGY_PURGE_MASCOT_PRELOAD_START:';
export const MASCOT_PRELOAD_END = '/* AGY_PURGE_MASCOT_PRELOAD_END */';

const EXCLUDED_PRELOAD_RE = /(catcherPreload|webview|ssh|wizard|mcpAppView|capturePreload|scriptJailPreload)/i;
const IPC_MARKER_RE = /\/\* AGY_PURGE_MASCOT_IPC_START:([a-f0-9]{6,64}) \*\/[\s\S]*?\/\* AGY_PURGE_MASCOT_IPC_END \*\//;
const PRELOAD_MARKER_RE = /\/\* AGY_PURGE_MASCOT_PRELOAD_START:([a-f0-9]{6,64}) \*\/[\s\S]*?\/\* AGY_PURGE_MASCOT_PRELOAD_END \*\//;

export function asarBackupPath(asarPath) {
  return `${asarPath}.agypurge-asar.bak`;
}

export function writeAsarAtomic(asarPath, buf) {
  const tmp = `${asarPath}.agypurge.tmp`;
  fs.writeFileSync(tmp, buf);
  try {
    fs.renameSync(tmp, asarPath);
  } catch (error) {
    try {
      fs.writeFileSync(asarPath, buf);
    } finally {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        /* ignore */
      }
    }
    if (!fs.existsSync(asarPath)) throw error;
  }
}

export function locateMascotTargets(asar) {
  let ipcPath = null;
  if (readEntry(asar, '/dist/ipcHandlers.js')) {
    ipcPath = '/dist/ipcHandlers.js';
  } else {
    const hits = findByContent(asar, ['registerIpcHandlers', 'ipcMain']);
    if (hits.length === 1) ipcPath = hits[0];
    else return { ok: false, ipcPath: null, preloadPath: null, why: hits.length ? 'ipc-ambiguous' : 'ipc-missing' };
  }

  let preloadPath = null;
  if (readEntry(asar, '/dist/preload.js')) {
    preloadPath = '/dist/preload.js';
  } else {
    const primary = findByContent(asar, ['installWcvThreeLayerHoleReporter', 'contextBridge']);
    if (primary.length === 1) {
      preloadPath = primary[0];
    } else {
      const secondary = findByContent(asar, ['contextBridge', 'ipcRenderer']).filter((p) => !EXCLUDED_PRELOAD_RE.test(p));
      if (secondary.length === 1) preloadPath = secondary[0];
      else return { ok: false, ipcPath, preloadPath: null, why: secondary.length ? 'preload-ambiguous' : 'preload-missing' };
    }
  }
  return { ok: true, ipcPath, preloadPath };
}

export function hasMascotMarkers(asar) {
  const loc = locateMascotTargets(asar);
  if (!loc.ok) {
    return { ipc: false, preload: false, ipcHash: null, preloadHash: null, applied: false, partial: false, ipcPath: loc.ipcPath, preloadPath: loc.preloadPath, why: loc.why };
  }
  const ipcText = readEntry(asar, loc.ipcPath)?.toString('utf8') || '';
  const preloadText = readEntry(asar, loc.preloadPath)?.toString('utf8') || '';
  const ipcMatch = ipcText.match(IPC_MARKER_RE);
  const preloadMatch = preloadText.match(PRELOAD_MARKER_RE);
  const ipc = Boolean(ipcMatch);
  const preload = Boolean(preloadMatch);
  return {
    ipc,
    preload,
    ipcHash: ipcMatch ? ipcMatch[1] : null,
    preloadHash: preloadMatch ? preloadMatch[1] : null,
    applied: ipc && preload,
    partial: ipc !== preload,
    ipcPath: loc.ipcPath,
    preloadPath: loc.preloadPath,
  };
}

export function asarPatchState(asarPath) {
  let asar = null;
  let openErr = null;
  try {
    asar = openAsar(asarPath);
  } catch (error) {
    openErr = error.message;
  }
  if (!asar) {
    return {
      valid: false,
      divert: { state: 'error', local: false, why: openErr },
      mascot: {
        ipc: false,
        preload: false,
        ipcHash: null,
        preloadHash: null,
        applied: false,
        partial: false,
        ipcPath: null,
        preloadPath: null,
        why: openErr,
      },
      clean: false,
      why: openErr,
    };
  }
  const divert = statusDivert(asarPath);
  const mascot = hasMascotMarkers(asar);
  const valid = divert.state !== 'error';
  const clean = valid && !divert.local && !mascot.applied && !mascot.partial;
  return { valid, divert, mascot, clean, ...(valid ? {} : { why: divert.why || 'divert-error' }) };
}

export function ensureAsarBackup(asarPath) {
  const backup = asarBackupPath(asarPath);
  const st = asarPatchState(asarPath);
  if (st.valid && st.clean) {
    const tmp = `${backup}.${process.pid}.tmp`;
    try {
      fs.copyFileSync(asarPath, tmp);
      fs.renameSync(tmp, backup);
    } catch (error) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        /* ignore */
      }
      throw error;
    }
    return { backup, refreshed: true };
  }
  return { backup, refreshed: false };
}

const DEFAULT_CLOUDCODE_URL = 'https://daily-cloudcode-pa.googleapis.com';
const DEFAULT_API_URL = 'https://generativelanguage.googleapis.com';

export function revertDivertAsar(asarPath, { hostRoot = null } = {}) {
  try {
    if (!asarPath || !fs.existsSync(asarPath)) return { ok: false, changed: false, mode: 'noop', why: 'asar-missing', note: '未找到 app.asar' };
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

    if (!st.divert.local) {
      if (!hasMascot && fs.existsSync(backup)) {
        fs.rmSync(backup, { force: true });
      }
      return { ok: true, changed: false, mode: 'noop', note: '端点本未改道' };
    }

    if (!hasMascot && backupClean) {
      writeAsarAtomic(asarPath, fs.readFileSync(backup));
      fs.rmSync(backup, { force: true });
      return { ok: true, changed: true, mode: 'backup', note: 'app.asar 已从原版备份还原' };
    }

    const cur = openAsar(asarPath);
    const loc = divertModule(cur);
    if (!loc.ok) return { ok: false, changed: false, mode: 'surgical', why: loc.why, note: `定位端点模块失败：${loc.why}` };

    let restoredBuf = null;
    if (backupClean) {
      try {
        const bakAsar = openAsar(backup);
        const origEntry = readEntry(bakAsar, loc.path);
        if (origEntry) restoredBuf = Buffer.from(origEntry);
      } catch {
        /* 备份不可读时退化为正则还原 */
      }
    }
    if (!restoredBuf) {
      let text = readEntry(cur, loc.path).toString('utf8');
      text = text.replace(/(LS_API_SERVER_URL\s*=\s*)'http:\/\/127\.0\.0\.1:\d+'/g, `$1'${DEFAULT_API_URL}'`);
      text = text.replace(/'http:\/\/127\.0\.0\.1:\d+'/g, `'${DEFAULT_CLOUDCODE_URL}'`);
      restoredBuf = Buffer.from(text, 'utf8');
    }

    const overrides = new Map([[loc.path, restoredBuf]]);
    const packed = packAsar(cur, overrides);
    const v = verifyPacked(cur, packed, overrides, hostRoot);
    if (!v.ok) return { ok: false, changed: false, mode: 'surgical', why: v.reasons.join(','), note: `asar 自检失败：${v.reasons.join(', ')}` };
    writeAsarAtomic(asarPath, packed);
    return {
      ok: true,
      changed: true,
      mode: 'surgical',
      note: hasMascot ? '仅还原 divert 端点（已保留看板娘挂钩与原版备份）' : '已按外科方式还原 divert 端点',
    };
  } catch (error) {
    return { ok: false, changed: false, mode: 'surgical', why: error.message, note: `还原失败：${error.message}` };
  }
}
