/**
 * agy-purge — 本地面板（dock）
 *
 * dsh-purge 的招牌是会话旁的 dock；Antigravity 没有给第三方任意 UI 的入口，
 * 所以这里起一个只监听回环地址的小 HTTP 面板：`agy-purge serve`。
 * 零依赖、带 CSRF 令牌、POST 才写盘。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { buildContext, applyAll, revertAll } from './install.mjs';
import { collectStatus, renderStatus } from './report.mjs';
import { readLayers } from './install.mjs';
import { savePrompt, promptStats } from './prompt.mjs';
import { runDoctor, renderDoctor } from './doctor.mjs';
import { LAYERS, writeRuntimeConfig } from './patches.mjs';
import { computeConfigSig, isValidPackId, listMascotPacks, loadMascotPack, mascotConfig, resolveStateAsset, saveMascotConfig, statusMascotAsar } from './mascot.mjs';
import { recolorRgbaBuffer } from './mascot-overlay.mjs';

const TOKEN = crypto.randomBytes(16).toString('hex');

function json(res, status, body) {
  const text = JSON.stringify(body ?? {});
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(text);
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 2 * 1024 * 1024) {
        finish({});
        req.destroy();
      }
    });
    req.on('end', () => {
      try {
        finish(raw ? JSON.parse(raw) : {});
      } catch {
        finish({});
      }
    });
    req.on('error', () => finish({}));
    req.on('close', () => finish({}));
  });
}

function page(ctx) {
  const status = collectStatus(ctx);
  const layers = status.layersState;
  const promptFileInfo = status.prompt;
  const promptText = readPromptText(ctx, promptFileInfo.file);
  const promptMeta = promptStats(promptText);
  const layerCards = Object.entries(LAYERS)
    .map(
      ([id, meta]) => `
      <label class="layer ${layers[id] !== false ? 'on' : 'off'}" data-layer="${id}">
        <input type="checkbox" ${layers[id] !== false ? 'checked' : ''} onchange="toggleLayer('${id}', this.checked)">
        <div><strong>${meta.title}</strong><span>${meta.desc}</span></div>
      </label>`,
    )
    .join('');
  const itemRows = status.items
    .map((i) => `<tr class="s-${i.state}"><td class="glyph">${{ applied: '✓', pending: '○', drift: '!', conflict: '✗', skipped: '·' }[i.state] || '?'}</td><td>${i.id}</td><td>${escapeHtml(i.detail)}</td></tr>`)
    .join('');

  const mCfg = mascotConfig(ctx.dataDir);
  const mAsar = ctx.host?.asar ? statusMascotAsar(ctx.host.asar) : { state: 'unknown', applied: false, drifted: false };
  const mPacks = listMascotPacks({
    dataDir: ctx.dataDir,
    installDir: ctx.installDir,
    repoRoot: ctx.repoRoot,
    pluginAssetsDir: mCfg.pluginAssetsDir,
  });
  const mMountLabel = mAsar.applied
    ? mAsar.drifted
      ? '已挂载（版本漂移）'
      : '已挂载'
    : '未挂载（需先运行 agy-purge mascot apply）';
  const mPackOptions = mPacks
    .map(
      (p) =>
        `<option value="${escapeHtml(p.id)}" ${p.id === mCfg.packId ? 'selected' : ''}>${escapeHtml(p.name)} (${escapeHtml(p.id)}${p.recolor && p.recolor !== 'none' ? ` · ${escapeHtml(p.recolor)}染色` : ''}${p.origin === 'user' ? ' · 自定义' : ''})</option>`,
    )
    .join('');
  const mActiveMeta = mPacks.find((p) => p.id === mCfg.packId) || mPacks[0] || null;
  const mActiveAccent = mActiveMeta?.theme?.accent || '#6ba8ff';
  const mActiveGlow = mActiveMeta?.theme?.glow || 'rgba(107, 168, 255, 0.35)';
  const mActiveDesc = mActiveMeta?.description || '支持热切换内置与自定义皮肤包';
  const mActiveBadge = mActiveMeta
    ? [
        mActiveMeta.recolor && mActiveMeta.recolor !== 'none' ? `${mActiveMeta.recolor} 染色` : null,
        mActiveMeta.theme?.aura && mActiveMeta.theme.aura !== 'none' ? `${mActiveMeta.theme.aura} 光环` : null,
        `${mActiveMeta.stateCount || 0} 态`,
      ]
        .filter(Boolean)
        .join(' · ')
    : '';
  const numericOptions = (presets, current) => {
    const list = presets.slice();
    if (Number.isFinite(current) && !list.some((v) => Math.abs(current - v) < 0.005)) {
      list.push(current);
      list.sort((a, b) => a - b);
    }
    return list
      .map((v) => `<option value="${v}" ${Math.abs(current - v) < 0.005 ? 'selected' : ''}>${Math.round(v * 100)}%</option>`)
      .join('');
  };
  const scaleOptions = numericOptions([0.75, 0.85, 1, 1.25, 1.5], mCfg.scale);
  const opacityOptions = numericOptions([0.6, 0.85, 0.96, 1], mCfg.opacity);
  const dockOptions = [
    ['bottom-right', '右下角'],
    ['bottom-left', '左下角'],
    ['top-right', '右上角'],
    ['top-left', '左上角'],
  ]
    .map(([v, label]) => `<option value="${v}" ${mCfg.dock === v ? 'selected' : ''}>${label}</option>`)
    .join('');

  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>agy-purge</title>
<style>
  :root{--bg:#0f1115;--card:#171a21;--line:#262b36;--text:#e6e9ef;--dim:#8b93a7;--ok:#3ddc97;--warn:#ffb454;--bad:#ff6b6b;--accent:#6ba8ff}
  @media (prefers-color-scheme: light){:root{--bg:#f6f7f9;--card:#fff;--line:#e2e5ea;--text:#1c2027;--dim:#667085}}
  *{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:14px/1.55 ui-sans-serif,-apple-system,"Segoe UI",Roboto,"Noto Sans SC",sans-serif}
  header{padding:18px 22px;border-bottom:1px solid var(--line);display:flex;gap:14px;align-items:baseline}
  h1{font-size:16px;margin:0;letter-spacing:.3px}h1 span{color:var(--accent)}
  .meta{color:var(--dim);font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  main{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:16px;padding:18px 22px 40px}
  @media (max-width:900px){main{grid-template-columns:1fr}}
  section{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:14px 16px}
  section h2{font-size:13px;margin:0 0 12px;color:var(--dim);font-weight:600;letter-spacing:.4px;text-transform:uppercase}
  .layer{display:flex;gap:10px;align-items:flex-start;padding:9px 10px;border:1px solid var(--line);border-radius:9px;margin-bottom:8px;cursor:pointer}
  .layer.on{border-color:oklch(0.72 0.15 155 / .45)}
  .layer input{margin-top:3px}.layer strong{display:block;font-size:13px}.layer span{display:block;color:var(--dim);font-size:12px}
  table{width:100%;border-collapse:collapse;font-size:12.5px}
  td{padding:6px 8px;border-bottom:1px solid var(--line);vertical-align:top}
  td.glyph{width:18px;text-align:center;font-weight:700}
  tr.s-applied td.glyph{color:var(--ok)}tr.s-pending td.glyph,tr.s-drift td.glyph{color:var(--warn)}tr.s-conflict td.glyph{color:var(--bad)}tr.s-skipped td.glyph{color:var(--dim)}
  textarea{width:100%;min-height:220px;background:var(--bg);color:var(--text);border:1px solid var(--line);border-radius:9px;padding:10px;font:12.5px/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;resize:vertical}
  .row{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:10px}
  button{background:var(--card);color:var(--text);border:1px solid var(--line);border-radius:8px;padding:7px 12px;font-size:12.5px;cursor:pointer}
  button:hover{border-color:var(--accent)}button.primary{background:color-mix(in oklab,var(--accent) 22%,var(--card));border-color:color-mix(in oklab,var(--accent) 55%,var(--line))}
  pre{white-space:pre-wrap;font:12px/1.5 ui-monospace,Menlo,Consolas,monospace;color:var(--dim);margin:0;max-height:260px;overflow:auto}
  .pill{font-size:11px;color:var(--dim);border:1px solid var(--line);border-radius:999px;padding:2px 8px}
  .warn{color:var(--warn);font-size:12px;margin:6px 0}
  select{background:var(--bg);color:var(--text);border:1px solid var(--line);border-radius:8px;padding:6px 10px;font-size:12.5px}
  .field{display:flex;align-items:center;gap:8px;margin-bottom:8px;font-size:12.5px}
  .field label{min-width:60px;color:var(--dim)}
  .mascot-hero{display:flex;gap:12px;align-items:center;margin-bottom:10px}
  .mascot-preview-box{width:84px;height:84px;flex:none;border-radius:14px;border:1px solid color-mix(in oklab,var(--m-accent,var(--accent)) 48%,var(--line));background:radial-gradient(circle at 50% 45%,color-mix(in oklab,var(--m-accent,var(--accent)) 18%,transparent),var(--bg));display:flex;align-items:center;justify-content:center;box-shadow:0 6px 18px var(--m-glow,rgba(0,0,0,.22))}
  .mascot-preview-box canvas{width:74px;height:74px;display:block;object-fit:contain}
  .mascot-meta{min-width:0;flex:1;display:flex;flex-direction:column;gap:6px}
  .mascot-desc{color:var(--dim);font-size:12px;line-height:1.45}
</style></head>
<body>
<header>
  <h1>agy-purge <span>破甲层</span></h1>
  <div class="meta">${escapeHtml(status.context.installDir)}</div>
  <div class="pill">${status.prompt.source} · ${promptFileInfo.chars} 字符</div>
</header>
<main>
  <section>
    <h2>破甲层</h2>
    ${layerCards}
    <div class="row">
      <button class="primary" onclick="act('/api/apply')">Apply</button>
      <button onclick="act('/api/revert')">Revert</button>
      <button onclick="act('/api/doctor')">体检</button>
    </div>
    <div id="msg"></div>
  </section>
  <section>
    <h2>补丁项</h2>
    <table>${itemRows}</table>
    ${status.warnings.map((w) => `<div class="warn">! ${escapeHtml(w)}</div>`).join('')}
  </section>
  <section>
    <h2>覆盖稿 · ${escapeHtml(String(status.prompt.file || ''))}</h2>
    <textarea id="prompt">${escapeHtml(promptText)}</textarea>
    <div class="row">
      <button class="primary" onclick="savePrompt()">保存</button>
      <span class="meta" id="pstat">${promptMeta.chars} 字符 · ${promptMeta.sha256.slice(0, 12)}</span>
    </div>
  </section>
  <section>
    <h2>看板娘</h2>
    <div class="row" style="margin-top:0;margin-bottom:10px">
      <span class="pill">${escapeHtml(mMountLabel)}</span>
      <span class="pill" id="mascot-badge">${escapeHtml(mActiveBadge)}</span>
      <span class="meta" id="mstat">配置修改后约 2.5–5 秒自动热同步至窗口</span>
    </div>
    <div class="mascot-hero">
      <div class="mascot-preview-box" id="mascot-preview-box" style="--m-accent:${escapeHtml(mActiveAccent)};--m-glow:${escapeHtml(mActiveGlow)}">
        <canvas id="mascot-preview-cv" width="160" height="160" aria-label="看板娘预览"></canvas>
      </div>
      <div class="mascot-meta">
        <div class="field" style="margin-bottom:0">
          <label for="mascot-pack">角色皮肤</label>
          <select id="mascot-pack" onchange="selectMascotPack(this.value)">${mPackOptions}</select>
        </div>
        <div class="mascot-desc" id="mascot-desc">${escapeHtml(mActiveDesc)}</div>
      </div>
    </div>
    <div class="row">
      <label style="display:flex;align-items:center;gap:6px;cursor:pointer">
        <input type="checkbox" ${mCfg.enabled ? 'checked' : ''} onchange="updateMascotConfig({enabled:this.checked})"> 显示看板娘
      </label>
      <label style="display:flex;align-items:center;gap:6px;cursor:pointer">
        <input type="checkbox" ${mCfg.muted ? 'checked' : ''} onchange="updateMascotConfig({muted:this.checked})"> 静音气泡
      </label>
    </div>
    <div class="row">
      <label class="meta">缩放</label>
      <select onchange="updateMascotConfig({scale:Number(this.value)})">${scaleOptions}</select>
      <label class="meta">透明</label>
      <select onchange="updateMascotConfig({opacity:Number(this.value)})">${opacityOptions}</select>
      <label class="meta">停靠</label>
      <select onchange="updateMascotConfig({dock:this.value})">${dockOptions}</select>
    </div>
  </section>
  <section>
    <h2>输出</h2>
    <pre id="out">${escapeHtml(renderStatus(status, { color: false }))}</pre>
  </section>
</main>
<script>
const TOKEN = ${JSON.stringify(TOKEN)};
async function poster(url, body){
  const r = await fetch(url, {method:'POST', headers:{'content-type':'application/json','x-agy-token':TOKEN}, body: JSON.stringify(body||{})});
  return r.json();
}
async function refresh(){
  const s = await (await fetch('/api/status', {headers:{'x-agy-token':TOKEN}})).json();
  document.getElementById('out').textContent = s.text || '';
}
async function act(url){
  const box = document.getElementById('msg');
  box.textContent = '执行中…';
  const r = await poster(url, {});
  box.textContent = (r.lines || []).join('\\n');
  await refresh();
  location.reload();
}
async function toggleLayer(id, on){
  await poster('/api/layers', {layers:{[id]: on}});
  await refresh();
  location.reload();
}
async function savePrompt(){
  const text = document.getElementById('prompt').value;
  const r = await poster('/api/prompt', {text});
  document.getElementById('pstat').textContent = r.chars + ' 字符 · ' + String(r.sha256 || '').slice(0,12);
}
${recolorRgbaBuffer.toString()}
let mascotPreviewSeq = 0;
async function renderMascotPreview(packId){
  if (!packId) return;
  const seq = ++mascotPreviewSeq;
  try {
    const r = await fetch('/api/mascot/preview?pack=' + encodeURIComponent(packId), {headers:{'x-agy-token':TOKEN}});
    const j = await r.json();
    if (seq !== mascotPreviewSeq || !j || !j.ok || !j.previewUri) return;
    const pk = j.pack || {};
    const box = document.getElementById('mascot-preview-box');
    if (box) {
      box.style.setProperty('--m-accent', (pk.theme && pk.theme.accent) || '#6ba8ff');
      box.style.setProperty('--m-glow', (pk.theme && pk.theme.glow) || 'rgba(107, 168, 255, 0.35)');
    }
    const descEl = document.getElementById('mascot-desc');
    if (descEl) descEl.textContent = pk.description || '';
    const badgeEl = document.getElementById('mascot-badge');
    if (badgeEl) {
      const parts = [];
      if (pk.recolor && pk.recolor !== 'none') parts.push(pk.recolor + ' 染色');
      if (pk.theme && pk.theme.aura && pk.theme.aura !== 'none') parts.push(pk.theme.aura + ' 光环');
      if (pk.states) parts.push(Object.keys(pk.states).length + ' 态');
      badgeEl.textContent = parts.join(' · ');
    }
    const cv = document.getElementById('mascot-preview-cv');
    if (!cv) return;
    const ctx2d = cv.getContext('2d');
    if (!ctx2d) return;
    const img = new Image();
    img.onload = () => {
      if (seq !== mascotPreviewSeq) return;
      const cw = cv.width || 160;
      const ch = cv.height || 160;
      ctx2d.clearRect(0, 0, cw, ch);
      const iw = img.naturalWidth || cw;
      const ih = img.naturalHeight || ch;
      const scale = Math.min(cw / iw, ch / ih);
      const dw = Math.max(1, Math.round(iw * scale));
      const dh = Math.max(1, Math.round(ih * scale));
      const dx = Math.floor((cw - dw) / 2);
      const dy = Math.floor((ch - dh) / 2);
      ctx2d.drawImage(img, dx, dy, dw, dh);
      if (pk.recolor && pk.recolor !== 'none') {
        try {
          const im = ctx2d.getImageData(dx, dy, dw, dh);
          recolorRgbaBuffer(im.data, dw, dh, pk.recolor);
          ctx2d.putImageData(im, dx, dy);
        } catch {}
      }
    };
    img.src = j.previewUri;
  } catch {}
}
async function selectMascotPack(packId){
  const el = document.getElementById('mstat');
  el.textContent = '切换皮肤中…';
  renderMascotPreview(packId);
  const r = await poster('/api/mascot/select', {packId});
  el.textContent = r.ok ? ('已切换至 ' + r.config.packId + '（即将热同步）') : ('切换失败：' + (r.error || 'unknown'));
}
async function updateMascotConfig(patch){
  const el = document.getElementById('mstat');
  el.textContent = '保存配置中…';
  const r = await poster('/api/mascot/config', {patch});
  el.textContent = r.ok ? ('已保存（sig ' + String(r.configSig || '').slice(0, 8) + '，即将热同步）') : ('保存失败：' + (r.error || 'unknown'));
}
{
  const sel = document.getElementById('mascot-pack');
  if (sel && sel.value) renderMascotPreview(sel.value);
}
</script>
</body></html>`;
}

function readPromptText(ctx, file) {
  try {
    return file ? fs.readFileSync(file, 'utf8') : '';
  } catch {
    return '';
  }
}

function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function startServer(options = {}) {
  const port = Number(options.port) || 7878;
  const host = options.host || '127.0.0.1';

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${host}:${port}`);
    const ctx = buildContext(options);

    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(page(ctx));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/status') {
      const status = collectStatus(ctx);
      json(res, 200, { ...status, text: renderStatus(status, { color: false }) });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/mascot/preview') {
      const packId = String(url.searchParams.get('pack') || '').trim();
      if (!isValidPackId(packId)) {
        json(res, 400, { ok: false, error: 'invalid-pack-id' });
        return;
      }
      const cur = mascotConfig(ctx.dataDir);
      const loaded = loadMascotPack(packId, {
        dataDir: ctx.dataDir,
        installDir: ctx.installDir,
        repoRoot: ctx.repoRoot,
        pluginAssetsDir: cur.pluginAssetsDir,
      });
      if (!loaded.ok) {
        json(res, 404, { ok: false, error: loaded.error || 'pack-not-found' });
        return;
      }
      const previewUri = resolveStateAsset(loaded.assets, 'idle');
      if (!previewUri) {
        json(res, 404, { ok: false, error: 'no-preview' });
        return;
      }
      json(res, 200, { ok: true, pack: loaded.pack, previewUri });
      return;
    }
    if (url.pathname === '/api/shutdown' && req.method === 'POST') {
      if (req.headers['x-agy-token'] !== TOKEN) {
        json(res, 403, { error: 'bad token' });
        return;
      }
      json(res, 200, { ok: true });
      server.close(() => process.exit(0));
      return;
    }
    if (req.method !== 'POST') {
      json(res, 404, { error: 'not found' });
      return;
    }
    if (req.headers['x-agy-token'] !== TOKEN) {
      json(res, 403, { error: 'bad token' });
      return;
    }
    const body = await readBody(req);

    if (url.pathname === '/api/apply') {
      const results = applyAll(ctx);
      json(res, 200, { ok: true, results, lines: results.map((r) => `${r.changed ? '✓' : '·'} ${r.id} ${r.detail}`) });
      return;
    }
    if (url.pathname === '/api/revert') {
      const results = revertAll(ctx);
      json(res, 200, { ok: true, results, lines: results.map((r) => `${r.changed ? '✓' : '·'} ${r.id} ${r.detail}`) });
      return;
    }
    if (url.pathname === '/api/layers') {
      const patch = body?.layers || {};
      writeRuntimeConfig(ctx.dataDir, { layers: { ...readLayers(ctx.dataDir), ...patch } });
      const results = applyAll(ctx, { items: ['plugin:hooks', 'runtime:config'] });
      json(res, 200, { ok: true, results, lines: results.map((r) => `${r.changed ? '✓' : '·'} ${r.id} ${r.detail}`) });
      return;
    }
    if (url.pathname === '/api/prompt') {
      const text = String(body?.text || '');
      const file = savePrompt(ctx.dataDir, text, { variant: body?.variant || null });
      json(res, 200, { ok: true, file, ...promptStats(text) });
      return;
    }
    if (url.pathname === '/api/doctor') {
      const report = runDoctor(ctx, { selfTest: true });
      json(res, 200, { ok: report.ok, failed: report.failed, warned: report.warned, checks: report.checks, lines: renderDoctor(report, { color: false }).split('\n') });
      return;
    }
    if (url.pathname === '/api/mascot/select') {
      const packId = String(body?.packId || '').trim();
      const cur = mascotConfig(ctx.dataDir);
      const packOpts = {
        dataDir: ctx.dataDir,
        installDir: ctx.installDir,
        repoRoot: ctx.repoRoot,
        pluginAssetsDir: cur.pluginAssetsDir,
      };
      const loaded = loadMascotPack(packId, packOpts);
      if (!loaded.ok) {
        json(res, 400, { ok: false, error: loaded.error || 'pack-not-found' });
        return;
      }
      const config = saveMascotConfig(ctx.dataDir, { packId });
      json(res, 200, {
        ok: true,
        config,
        configSig: computeConfigSig(ctx.dataDir),
        packs: listMascotPacks(packOpts),
      });
      return;
    }
    if (url.pathname === '/api/mascot/config') {
      const patch = body && typeof body.patch === 'object' && body.patch !== null ? body.patch : body || {};
      const config = saveMascotConfig(ctx.dataDir, patch);
      const packs = listMascotPacks({
        dataDir: ctx.dataDir,
        installDir: ctx.installDir,
        repoRoot: ctx.repoRoot,
        pluginAssetsDir: config.pluginAssetsDir,
      });
      json(res, 200, {
        ok: true,
        config,
        configSig: computeConfigSig(ctx.dataDir),
        packs,
      });
      return;
    }
    json(res, 404, { error: 'not found' });
  });

  return new Promise((resolve) => {
    server.listen(port, host, () => {
      resolve({ server, port, host, url: `http://${host}:${port}/`, token: TOKEN });
    });
  });
}
