/**
 * agy-purge — 客户端悬浮看板娘浮层内核与状态机工厂
 *
 * 导出：
 *   - shouldMountMascotWindow：纯函数主窗口过滤器（匹配 Antigravity preload.js）
 *   - computeMascotState：纯函数状态机（优先级 + 事件时间戳去重）
 *   - buildMascotPreloadRuntimeSource：生成可注入沙箱 /dist/preload.js 的零依赖 IIFE 源码
 *
 * 沙箱约束：生成的 preload 代码仅允许调用 require('electron').ipcRenderer 与浏览器 DOM API，
 * 严禁调用 fs/path/os、严禁 eval/new Function、严禁外部网络请求。
 */

export function shouldMountMascotWindow({
  isMainFrame = true,
  argv = [],
  isTopFrame = true,
  protocol = '',
  hostname = '',
} = {}) {
  if (isMainFrame === false) return false;
  if (!isTopFrame) return false;
  if (Array.isArray(argv) && argv.some((a) => a === '--agy-backend=ssh')) return false;
  if (protocol !== 'http:' && protocol !== 'https:') return false;
  return /^(127\.0\.0\.1|localhost|\[?::1\]?)$/i.test(String(hostname || ''));
}

export function computeMascotState({
  dragging = false,
  tempState = null,
  now = Date.now(),
  events = [],
  hookErrorMtimeMs = 0,
  lastInjectionAt = null,
  domRunning = false,
  domToolRunning = false,
  prevWorkActive = false,
  idleMs = 0,
  seenEventTs = '',
  seenHookErrorMs = 0,
  alertUntil = 0,
  successUntil = 0,
} = {}) {
  const prevSeenTs = seenEventTs || '';
  let nextSeenEventTs = prevSeenTs;
  let nextSeenHookErrorMs = Number(seenHookErrorMs) || 0;
  let nextAlertUntil = Number(alertUntil) || 0;
  let nextSuccessUntil = Number(successUntil) || 0;
  let bubbleEvent = null;

  const ALERT_EVENTS = new Set(['PostInvocation:heal', 'PreToolUse:deny', 'PostToolUse:error', 'Stop:continue']);
  const TOOL_EVENTS = new Set(['PreToolUse', 'PostToolUse']);

  let recentTool = false;
  let recentThink = false;

  const list = Array.isArray(events) ? events : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const row = list[i];
    if (!row || typeof row !== 'object') continue;
    const tsStr = String(row.ts || '');
    const tsMs = tsStr ? Date.parse(tsStr) : NaN;
    if (!Number.isFinite(tsMs)) continue;
    const age = now - tsMs;
    if (age < -5000) continue;
    const ev = String(row.event || '');
    const isNew = !prevSeenTs || tsStr > prevSeenTs;

    if (ALERT_EVENTS.has(ev) && age <= 8000 && isNew) {
      if (tsStr > nextSeenEventTs) nextSeenEventTs = tsStr;
      nextAlertUntil = Math.max(nextAlertUntil, now + 5000);
      bubbleEvent = 'alert';
    } else if (ev === 'Stop:NO_TOOL_CALL' && age <= 5000 && isNew) {
      if (tsStr > nextSeenEventTs) nextSeenEventTs = tsStr;
      nextSuccessUntil = Math.max(nextSuccessUntil, now + 3500);
      if (!bubbleEvent) bubbleEvent = 'success';
    }

    if (TOOL_EVENTS.has(ev) && age <= 5000) recentTool = true;
    if (ev.startsWith('PreInvocation:') && ev !== 'PreInvocation:skip' && age <= 6000) recentThink = true;
  }

  const errMs = Number(hookErrorMtimeMs) || 0;
  if (errMs > nextSeenHookErrorMs && now - errMs <= 8000) {
    nextSeenHookErrorMs = errMs;
    nextAlertUntil = Math.max(nextAlertUntil, now + 5000);
    bubbleEvent = 'alert';
  }

  if (!recentThink && lastInjectionAt) {
    const injMs = typeof lastInjectionAt === 'number' ? lastInjectionAt : Date.parse(String(lastInjectionAt));
    if (Number.isFinite(injMs) && now - injMs >= -5000 && now - injMs <= 6000) recentThink = true;
  }

  const workActiveNow = Boolean(domRunning || domToolRunning || recentTool);
  if (prevWorkActive && !workActiveNow && now >= nextAlertUntil) {
    nextSuccessUntil = Math.max(nextSuccessUntil, now + 3500);
    if (!bubbleEvent) bubbleEvent = 'success';
  }

  let state = 'idle';
  if (dragging) {
    state = 'drag';
  } else if (tempState && tempState.state && Number(tempState.until) > now) {
    state = tempState.state;
  } else if (now < nextAlertUntil) {
    state = 'alert';
  } else if (now < nextSuccessUntil) {
    state = 'success';
  } else if (recentTool || (domRunning && domToolRunning)) {
    state = 'tool';
  } else if (domRunning) {
    state = 'running';
  } else if (recentThink) {
    state = 'thinking';
  } else if (idleMs >= 5 * 60 * 1000) {
    state = 'sleep';
  } else if (idleMs >= 90 * 1000) {
    state = 'coffee';
  } else {
    state = 'idle';
  }

  return {
    state,
    bubbleEvent,
    seenEventTs: nextSeenEventTs,
    seenHookErrorMs: nextSeenHookErrorMs,
    alertUntil: nextAlertUntil,
    successUntil: nextSuccessUntil,
  };
}

const FALLBACK_SVG_DATA_URI =
  'data:image/svg+xml;base64,' +
  Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96"><circle cx="48" cy="48" r="40" fill="#6ba8ff" fill-opacity="0.22" stroke="#6ba8ff" stroke-width="4"/><circle cx="35" cy="44" r="5" fill="#e6e9ef"/><circle cx="61" cy="44" r="5" fill="#e6e9ef"/><path d="M36 60 Q48 70 60 60" fill="none" stroke="#e6e9ef" stroke-width="4" stroke-linecap="round"/></svg>',
    'utf8',
  ).toString('base64');

const OVERLAY_CSS = `
:host{all:initial;font-family:ui-sans-serif,-apple-system,"Segoe UI",Roboto,"Noto Sans SC",sans-serif;}
.wrap{position:fixed;z-index:2147483000;pointer-events:auto;user-select:none;-webkit-user-select:none;touch-action:none;transition:opacity .2s ease;}
.wrap.hidden{display:none;}
.stage{position:relative;display:flex;align-items:center;justify-content:center;cursor:grab;border-radius:18px;transition:transform .18s cubic-bezier(.22,1,.36,1);}
.stage:active,.wrap.dragging .stage{cursor:grabbing;}
.stage img{display:block;width:100%;height:100%;object-fit:contain;pointer-events:none;filter:drop-shadow(0 6px 14px var(--agy-glow,rgba(0,0,0,.28)));transform-origin:50% 85%;animation:agy-breathe 3.6s ease-in-out infinite;}
.wrap.dragging .stage img{animation:none;transform:rotate(-7deg) scale(1.04);}
.wrap.bounce .stage img{animation:agy-bounce .52s cubic-bezier(.22,1,.36,1);}
.wrap.working .stage img{animation:agy-work 1.1s ease-in-out infinite;}
.wrap.alert .stage img{animation:agy-shake .42s ease-in-out 2;}
@keyframes agy-breathe{0%,100%{transform:translateY(0) scaleY(1);}50%{transform:translateY(-4px) scaleY(1.015);}}
@keyframes agy-bounce{0%{transform:scale(1);}35%{transform:translateY(-10px) scale(1.07,.95);}65%{transform:translateY(1px) scale(.97,1.03);}100%{transform:scale(1);}}
@keyframes agy-work{0%,100%{transform:translateY(0) rotate(-1.5deg);}50%{transform:translateY(-3px) rotate(1.5deg);}}
@keyframes agy-shake{0%,100%{transform:translateX(0);}25%{transform:translateX(-4px);}75%{transform:translateX(4px);}}
.aura{position:absolute;inset:-8px;pointer-events:none;overflow:visible;display:none;}
.wrap.aura-gemini .aura,.wrap.aura-music .aura,.wrap.aura-sakura .aura{display:block;}
.aura-sp{position:absolute;font-size:13px;line-height:1;opacity:0;animation:agy-twinkle 3.2s ease-in-out infinite;text-shadow:0 0 8px var(--agy-glow,rgba(155,114,203,.6));}
.aura-sp.s1{top:6%;left:4%;color:var(--agy-accent2,#4285F4);animation-delay:0s;}
.aura-sp.s2{top:14%;right:2%;color:var(--agy-accent,#9B72CB);font-size:11px;animation-delay:1.05s;}
.aura-sp.s3{bottom:18%;right:-2%;color:var(--agy-accent3,#D96570);font-size:12px;animation-delay:2.1s;}
@keyframes agy-twinkle{0%,100%{opacity:0;transform:translateY(2px) scale(.65) rotate(0deg);}50%{opacity:.92;transform:translateY(-6px) scale(1.12) rotate(18deg);}}
.fx-pop{position:absolute;pointer-events:none;font-size:13px;font-weight:700;line-height:1;animation:agy-fx-float .86s cubic-bezier(.2,.8,.2,1) forwards;text-shadow:0 2px 6px rgba(0,0,0,.25);}
@keyframes agy-fx-float{0%{opacity:0;transform:translate(-50%,0) scale(.6);}20%{opacity:1;transform:translate(-50%,-8px) scale(1.1);}100%{opacity:0;transform:translate(calc(-50% + var(--dx,0px)),-34px) scale(.85);}}
.controls{position:absolute;top:-6px;right:-6px;display:flex;gap:4px;opacity:0;transition:opacity .16s ease;pointer-events:auto;}
.wrap:hover .controls,.wrap.menu-open .controls{opacity:1;}
.icon-btn{width:22px;height:22px;border-radius:999px;border:1px solid var(--agy-line);background:var(--agy-bg);color:var(--agy-fg);font-size:12px;line-height:1;display:flex;align-items:center;justify-content:center;cursor:pointer;backdrop-filter:blur(10px);-webkit-backdrop-filter:blur(10px);box-shadow:0 2px 8px rgba(0,0,0,.22);padding:0;}
.icon-btn:hover{border-color:var(--agy-accent);color:var(--agy-accent);}
.dot{position:absolute;left:4px;bottom:4px;width:9px;height:9px;border-radius:999px;border:1.5px solid var(--agy-bg);background:#3ddc97;box-shadow:0 0 0 1px rgba(0,0,0,.2);}
.dot.working{background:var(--agy-accent,#6ba8ff);animation:agy-pulse 1.2s ease-in-out infinite;}
.dot.alert{background:#ffb454;animation:agy-pulse .8s ease-in-out infinite;}
@keyframes agy-pulse{0%,100%{transform:scale(1);opacity:1;}50%{transform:scale(1.3);opacity:.7;}}
.bubble{position:absolute;max-width:228px;min-width:86px;padding:7px 11px;border-radius:12px;font-size:12px;line-height:1.45;background:var(--agy-bg);color:var(--agy-fg);border:1px solid var(--agy-line);box-shadow:0 8px 22px rgba(0,0,0,.24),0 0 0 1px color-mix(in srgb,var(--agy-accent,#6ba8ff) 24%,transparent);backdrop-filter:blur(12px);-webkit-backdrop-filter:blur(12px);pointer-events:none;opacity:0;transform:translateY(4px);transition:opacity .18s ease,transform .18s ease;white-space:normal;word-break:break-word;}
.bubble.show{opacity:1;transform:translateY(0);}
.bubble.pos-top{bottom:calc(100% + 8px);left:50%;transform:translate(-50%,4px);}
.bubble.pos-top.show{transform:translate(-50%,0);}
.bubble.pos-bottom{top:calc(100% + 8px);left:50%;transform:translate(-50%,-4px);}
.bubble.pos-bottom.show{transform:translate(-50%,0);}
.bubble.align-left{left:0;transform:translateY(4px);}
.bubble.align-left.show{transform:translateY(0);}
.bubble.align-right{left:auto;right:0;transform:translateY(4px);}
.bubble.align-right.show{transform:translateY(0);}
.badge{width:38px;height:38px;border-radius:999px;border:1px solid var(--agy-line);background:var(--agy-bg);backdrop-filter:blur(12px);-webkit-backdrop-filter:blur(12px);box-shadow:0 6px 18px rgba(0,0,0,.28);display:flex;align-items:center;justify-content:center;cursor:pointer;position:relative;overflow:visible;}
.badge img{width:30px;height:30px;object-fit:contain;border-radius:999px;pointer-events:none;}
.badge .dot{right:-1px;left:auto;bottom:-1px;}
.menu{position:absolute;width:244px;padding:10px;border-radius:12px;background:var(--agy-bg);color:var(--agy-fg);border:1px solid var(--agy-line);box-shadow:0 12px 30px rgba(0,0,0,.34);backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);font-size:12px;display:none;pointer-events:auto;}
.menu.open{display:block;}
.menu-title{font-weight:600;font-size:12px;margin:0 0 8px;display:flex;justify-content:space-between;align-items:center;color:var(--agy-fg);}
.menu-sub{font-size:11px;color:var(--agy-dim);margin:7px 0 4px;}
.chip-row{display:flex;flex-wrap:wrap;gap:5px;}
.chip{border:1px solid var(--agy-line);background:transparent;color:var(--agy-fg);border-radius:7px;padding:3px 8px;font-size:11.5px;cursor:pointer;display:inline-flex;align-items:center;gap:5px;}
.chip:hover{border-color:var(--agy-accent);}
.chip.active{background:color-mix(in srgb,var(--agy-accent,#6ba8ff) 22%,transparent);border-color:var(--agy-accent);color:var(--agy-accent);font-weight:600;}
.swatch{width:7px;height:7px;border-radius:999px;flex:none;display:inline-block;}
.act-row{display:flex;flex-wrap:wrap;gap:5px;margin-top:8px;padding-top:8px;border-top:1px solid var(--agy-line);}
.telemetry{margin-top:8px;padding-top:7px;border-top:1px solid var(--agy-line);font-size:11px;color:var(--agy-dim);display:flex;flex-direction:column;gap:3px;}
.telemetry .pills{display:flex;flex-wrap:wrap;gap:4px;}
.t-pill{padding:1px 6px;border-radius:999px;border:1px solid var(--agy-line);font-size:10.5px;}
.t-pill.on{border-color:rgba(61,220,151,.55);color:#3ddc97;}
.wrap.theme-dark{--agy-bg:rgba(22,25,33,.88);--agy-fg:#e6e9ef;--agy-dim:#8b93a7;--agy-line:rgba(255,255,255,.14);--agy-accent:#6ba8ff;}
.wrap.theme-light{--agy-bg:rgba(255,255,255,.92);--agy-fg:#1c2027;--agy-dim:#667085;--agy-line:rgba(28,32,39,.14);--agy-accent:#2563eb;}
`;

export function recolorRgbaBuffer(data, width, height, preset) {
  if (!data || !width || !height || !preset || preset === 'none') return data;
  const smoothstep = (e0, e1, x) => {
    const t = Math.max(0, Math.min(1, (x - e0) / (e1 - e0)));
    return t * t * (3 - 2 * t);
  };
  const lerpStops = (stops, t) => {
    for (let i = 0; i < stops.length - 1; i += 1) {
      const [t0, h0] = stops[i];
      const [t1, h1] = stops[i + 1];
      if (t <= t1) {
        const u = (t - t0) / Math.max(1e-6, t1 - t0);
        return h0 + (h1 - h0) * u;
      }
    }
    return stops[stops.length - 1][1];
  };
  const PRESETS = {
    gemini: {
      stops: [[0.0, 212], [0.28, 232], [0.58, 274], [0.84, 324], [1.0, 348]],
      satMul: 1.12,
      satAdd: 0.05,
      litAdd: 0.035,
      darkCapHue: 296,
    },
    sakura: {
      stops: [[0.0, 330], [0.55, 342], [1.0, 355]],
      satMul: 0.96,
      satAdd: 0.08,
      litAdd: 0.07,
      darkCapHue: 344,
    },
    cyber: {
      stops: [[0.0, 182], [0.5, 224], [1.0, 298]],
      satMul: 1.18,
      satAdd: 0.06,
      litAdd: 0.04,
      darkCapHue: 286,
    },
    gold: {
      stops: [[0.0, 46], [0.55, 38], [1.0, 26]],
      satMul: 1.08,
      satAdd: 0.06,
      litAdd: 0.05,
      darkCapHue: 36,
    },
  };
  const spec = PRESETS[preset];
  if (!spec) return data;

  const wDen = Math.max(1, width - 1);
  const hDen = Math.max(1, height - 1);
  for (let y = 0; y < height; y += 1) {
    const ny = y / hDen;
    const rowOff = y * width * 4;
    for (let x = 0; x < width; x += 1) {
      const idx = rowOff + x * 4;
      const a = data[idx + 3];
      if (a === 0) continue;
      const rf = data[idx] / 255;
      const gf = data[idx + 1] / 255;
      const bf = data[idx + 2] / 255;

      const mx = Math.max(rf, gf, bf);
      const mn = Math.min(rf, gf, bf);
      const ll = (mx + mn) * 0.5;
      const d = mx - mn;
      if (d < 1e-6) continue;
      const ss = ll > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
      let hh = 0;
      if (mx === rf) hh = ((gf - bf) / d + (gf < bf ? 6 : 0)) * 60;
      else if (mx === gf) hh = ((bf - rf) / d + 2) * 60;
      else hh = ((rf - gf) / d + 4) * 60;

      // 仅匹配蓝/青蓝系像素（168°–278°、色度 d > 0.055 且饱和度 > 0.10），天然跳过暖桃肤色、纯白冷灰蕾丝与暖金花边
      const hw = smoothstep(168, 194, hh) * (1 - smoothstep(254, 278, hh));
      const sw = smoothstep(0.10, 0.25, ss);
      const cw = smoothstep(0.055, 0.15, d);
      const weight = hw * sw * cw;
      if (weight <= 0.002) continue;

      const nx = x / wDen;
      const t = Math.max(0, Math.min(1, 0.48 * nx + 0.52 * ny));
      let th = lerpStops(spec.stops, t);
      if (ll < 0.28 && th > spec.darkCapHue) {
        th = spec.darkCapHue + (th - spec.darkCapHue) * (ll / 0.28);
      }
      const ts = Math.min(0.95, ss * spec.satMul + spec.satAdd * weight);
      const mid = 1 - Math.abs(2 * ll - 1);
      const tl = Math.max(0, Math.min(1, ll + spec.litAdd * weight * mid));

      const c = (1 - Math.abs(2 * tl - 1)) * ts;
      const hp = ((th % 360) + 360) % 360 / 60;
      const xv = c * (1 - Math.abs((hp % 2) - 1));
      let r1 = 0;
      let g1 = 0;
      let b1 = 0;
      if (hp < 1) { r1 = c; g1 = xv; }
      else if (hp < 2) { r1 = xv; g1 = c; }
      else if (hp < 3) { g1 = c; b1 = xv; }
      else if (hp < 4) { g1 = xv; b1 = c; }
      else if (hp < 5) { r1 = xv; b1 = c; }
      else { r1 = c; b1 = xv; }
      const m = tl - c * 0.5;
      const nr = Math.max(0, Math.min(1, r1 + m));
      const ng = Math.max(0, Math.min(1, g1 + m));
      const nb = Math.max(0, Math.min(1, b1 + m));

      data[idx] = Math.round((rf + (nr - rf) * weight) * 255);
      data[idx + 1] = Math.round((gf + (ng - gf) * weight) * 255);
      data[idx + 2] = Math.round((bf + (nb - bf) * weight) * 255);
    }
  }
  return data;
}

export function isDarkThemeFromBg(htmlBg, bodyBg, prefersDark = true) {
  const parseLum = (bg) => {
    if (typeof bg !== 'string' || !bg || bg === 'transparent') return null;
    const m = bg.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)/i);
    if (!m) return null;
    if (m[4] !== undefined && Number(m[4]) <= 0) return null;
    return 0.299 * Number(m[1]) + 0.587 * Number(m[2]) + 0.114 * Number(m[3]);
  };
  const lumHtml = parseLum(htmlBg);
  if (lumHtml !== null) return lumHtml < 128;
  const lumBody = parseLum(bodyBg);
  if (lumBody !== null) return lumBody < 128;
  return Boolean(prefersDark);
}

export function buildMascotPreloadRuntimeSource() {
  const fnWindow = shouldMountMascotWindow.toString();
  const fnState = computeMascotState.toString();
  const fnDark = isDarkThemeFromBg.toString();
  const fnRecolor = recolorRgbaBuffer.toString();

  return `;(() => {
  try {
    if (globalThis.__agyPurgeMascotUi) return;
    const electron = require('electron');
    const ipc = electron && electron.ipcRenderer;
    if (!ipc || typeof ipc.invoke !== 'function') return;

    ${fnWindow}
    ${fnState}
    ${fnDark}
    ${fnRecolor}

    const FALLBACK_CHAIN = {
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
    };
    const FALLBACK_IMG = ${JSON.stringify(FALLBACK_SVG_DATA_URI)};
    const OVERLAY_CSS = ${JSON.stringify(OVERLAY_CSS)};
    const CHANNEL = 'agy-purge:mascot';
    const HOST_ID = 'agy-purge-mascot-root';

    const checkWindow = () => {
      try {
        return shouldMountMascotWindow({
          isMainFrame: typeof process !== 'undefined' ? process.isMainFrame : true,
          argv: typeof process !== 'undefined' && Array.isArray(process.argv) ? process.argv : [],
          isTopFrame: typeof window !== 'undefined' && window.top === window.self,
          protocol: typeof location !== 'undefined' ? location.protocol : '',
          hostname: typeof location !== 'undefined' ? location.hostname : '',
        });
      } catch {
        return false;
      }
    };

    if (!checkWindow()) return;
    globalThis.__agyPurgeMascotUi = true;

    const invoke = (req) => ipc.invoke(CHANNEL, req).catch(() => ({ ok: false }));

    const resolveAsset = (assets, state) => {
      if (!assets || typeof assets !== 'object') return FALLBACK_IMG;
      const chain = FALLBACK_CHAIN[state] || [state, 'idle'];
      for (const k of chain) if (assets[k]) return assets[k];
      for (const v of Object.values(assets)) if (v) return v;
      return FALLBACK_IMG;
    };

    const detectDarkTheme = () => {
      let htmlBg = '';
      let bodyBg = '';
      try {
        if (document.documentElement) htmlBg = getComputedStyle(document.documentElement).backgroundColor || '';
        if (document.body) bodyBg = getComputedStyle(document.body).backgroundColor || '';
      } catch {}
      const prefersDark = Boolean(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
      return isDarkThemeFromBg(htmlBg, bodyBg, prefersDark);
    };

    const isVisibleEl = (el) => {
      if (!el || typeof el.getBoundingClientRect !== 'function') return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };

    const detectDomActivity = () => {
      try {
        const stops = document.querySelectorAll('button[aria-label*="Stop" i], button[aria-label*="Cancel" i], [data-testid*="stop" i]');
        let domRunning = false;
        for (const el of stops) {
          if (isVisibleEl(el) && !el.disabled) {
            domRunning = true;
            break;
          }
        }
        let domToolRunning = false;
        if (domRunning) {
          const tools = document.querySelectorAll('[data-testid*="tool" i][data-state="running"], [aria-busy="true"]');
          for (const el of tools) {
            if (isVisibleEl(el)) {
              domToolRunning = true;
              break;
            }
          }
        }
        return { domRunning, domToolRunning };
      } catch {
        return { domRunning: false, domToolRunning: false };
      }
    };

    let mounted = false;
    let hostEl = null;
    let shadow = null;
    let wrapEl = null;
    let stageEl = null;
    let auraEl = null;
    let imgEl = null;
    let dotEl = null;
    let bubbleEl = null;
    let badgeEl = null;
    let badgeImgEl = null;
    let badgeDotEl = null;
    let menuEl = null;
    let controlsEl = null;
    let recolorCache = new Map();
    let lastTapAt = 0;
    let imgRenderSeq = 0;

    const getRecoloredUri = (rawUri, packId, recolor, stateKey) => {
      if (!rawUri || !recolor || recolor === 'none' || rawUri.startsWith('data:image/svg')) {
        return Promise.resolve(rawUri);
      }
      const cacheKey = packId + ':' + recolor + ':' + stateKey;
      if (recolorCache.has(cacheKey)) return Promise.resolve(recolorCache.get(cacheKey));
      return new Promise((resolve) => {
        try {
          const im = new Image();
          im.onload = () => {
            try {
              const w = im.naturalWidth || im.width || 0;
              const h = im.naturalHeight || im.height || 0;
              if (!w || !h) { resolve(rawUri); return; }
              const canvas = document.createElement('canvas');
              canvas.width = w;
              canvas.height = h;
              const c2d = canvas.getContext('2d', { willReadFrequently: true });
              if (!c2d) { resolve(rawUri); return; }
              c2d.drawImage(im, 0, 0);
              const imgData = c2d.getImageData(0, 0, w, h);
              recolorRgbaBuffer(imgData.data, w, h, recolor);
              c2d.putImageData(imgData, 0, 0);
              const out = canvas.toDataURL('image/png');
              if (recolorCache.size >= 48) {
                const firstKey = recolorCache.keys().next().value;
                if (firstKey !== undefined) recolorCache.delete(firstKey);
              }
              recolorCache.set(cacheKey, out);
              resolve(out);
            } catch {
              resolve(rawUri);
            }
          };
          im.onerror = () => resolve(rawUri);
          im.src = rawUri;
        } catch {
          resolve(rawUri);
        }
      });
    };

    const AURA_GLYPHS = {
      gemini: ['✦', '✧', '✦'],
      music: ['♪', '♫', '♪'],
      sakura: ['✿', '✦', '✿'],
    };

    const applyPackTheme = () => {
      if (!wrapEl) return;
      const th = activePack?.theme || {};
      const setVar = (k, v) => {
        if (v) wrapEl.style.setProperty(k, v);
        else wrapEl.style.removeProperty(k);
      };
      setVar('--agy-accent', th.accent || '');
      setVar('--agy-accent2', th.accent2 || th.accent || '');
      setVar('--agy-accent3', th.accent3 || th.accent || '');
      setVar('--agy-glow', th.glow || '');
      const aura = th.aura || 'none';
      wrapEl.classList.toggle('aura-gemini', aura === 'gemini');
      wrapEl.classList.toggle('aura-music', aura === 'music');
      wrapEl.classList.toggle('aura-sakura', aura === 'sakura');
      if (auraEl) {
        const glyphs = AURA_GLYPHS[aura] || ['✦', '✧', '✦'];
        const spans = auraEl.querySelectorAll('.aura-sp');
        spans.forEach((sp, idx) => { sp.textContent = glyphs[idx] || glyphs[0]; });
      }
    };

    const spawnBurst = (state) => {
      if (!mounted || !stageEl || cfg?.minimized) return;
      const aura = activePack?.theme?.aura || 'none';
      const byState = {
        petHead: aura === 'gemini' ? ['✦', '♥', '✧'] : aura === 'music' ? ['♥', '♪', '♫'] : ['♥', '✦', '♥'],
        petBelly: ['!', '×', '✦'],
        coffee: aura === 'music' ? ['♪', '♫', '✦'] : aura === 'gemini' ? ['✦', '✧', '★'] : ['~', '✦', '♪'],
        success: aura === 'gemini' ? ['✦', '★', '✧'] : ['★', '✦', '♪'],
      };
      const pool = byState[state] || ['✦', '♥'];
      const accent = activePack?.theme?.accent || '#6ba8ff';
      const accent2 = activePack?.theme?.accent2 || accent;
      const accent3 = activePack?.theme?.accent3 || accent;
      const colors = [accent, accent2, accent3];
      for (let i = 0; i < 3; i += 1) {
        const p = document.createElement('span');
        p.className = 'fx-pop';
        p.textContent = pool[i % pool.length];
        p.style.left = (32 + i * 18 + Math.round((Math.random() - 0.5) * 10)) + '%';
        p.style.top = (22 + Math.round(Math.random() * 16)) + '%';
        p.style.color = colors[i % colors.length];
        p.style.setProperty('--dx', Math.round((i - 1) * 16) + 'px');
        stageEl.appendChild(p);
        setTimeout(() => { if (p.parentNode) p.parentNode.removeChild(p); }, 900);
      }
    };

    let enabled = false;
    let lastConfigSig = '';
    let cfg = null;
    let packs = [];
    let activePack = null;
    let assets = {};
    let lastStatus = null;

    let currentState = 'idle';
    let dragging = false;
    let tempState = null;
    let lastActivityAt = Date.now();
    let prevWorkActive = false;
    let seenEventTs = '';
    let seenHookErrorMs = 0;
    let alertUntil = 0;
    let successUntil = 0;
    let bubbleTimer = null;
    let tempTimer = null;
    let pollTimer = null;
    let lastLineByState = {};
    let menuOpen = false;

    const pickLine = (state) => {
      const pool = activePack?.lines?.[state] || activePack?.lines?.idle || [];
      if (!pool.length) return '';
      if (pool.length === 1) return pool[0];
      const prev = lastLineByState[state];
      const candidates = pool.filter((s) => s !== prev);
      const chosen = candidates[Math.floor(Math.random() * candidates.length)] || pool[0];
      lastLineByState[state] = chosen;
      return chosen;
    };

    const showBubble = (text, durationMs = 3500) => {
      if (!mounted || !bubbleEl || !text || cfg?.muted || cfg?.minimized) return;
      bubbleEl.textContent = text;
      const rect = wrapEl.getBoundingClientRect();
      bubbleEl.classList.remove('pos-top', 'pos-bottom', 'align-left', 'align-right');
      bubbleEl.classList.add(rect.top < 110 ? 'pos-bottom' : 'pos-top');
      if (rect.left < 90) bubbleEl.classList.add('align-left');
      else if (window.innerWidth - rect.right < 90) bubbleEl.classList.add('align-right');
      bubbleEl.classList.add('show');
      if (bubbleTimer) clearTimeout(bubbleTimer);
      bubbleTimer = setTimeout(() => {
        bubbleEl?.classList.remove('show');
      }, durationMs);
    };

    const stageSize = () => {
      const base = Number(activePack?.baseSize) || 136;
      const scale = Number(cfg?.scale) || 1;
      return Math.round(Math.max(64, Math.min(320, base * scale)));
    };

    const clampPos = (x, y, w, h) => {
      const vw = Math.max(200, window.innerWidth || 1280);
      const vh = Math.max(200, window.innerHeight || 720);
      return {
        x: Math.round(Math.max(8, Math.min(vw - w - 8, x))),
        y: Math.round(Math.max(8, Math.min(vh - h - 8, y))),
      };
    };

    const defaultPos = (w, h) => {
      const vw = Math.max(200, window.innerWidth || 1280);
      const vh = Math.max(200, window.innerHeight || 720);
      const dock = cfg?.dock || 'bottom-right';
      if (dock === 'bottom-left') return clampPos(24, vh - h - 84, w, h);
      if (dock === 'top-right') return clampPos(vw - w - 28, 64, w, h);
      if (dock === 'top-left') return clampPos(24, 64, w, h);
      return clampPos(vw - w - 28, vh - h - 84, w, h);
    };

    const applyLayout = () => {
      if (!mounted || !wrapEl || !cfg) return;
      const mini = Boolean(cfg.minimized);
      const sz = mini ? 38 : stageSize();
      stageEl.style.display = mini ? 'none' : 'flex';
      controlsEl.style.display = mini ? 'none' : 'flex';
      badgeEl.style.display = mini ? 'flex' : 'none';
      if (!mini) {
        stageEl.style.width = sz + 'px';
        stageEl.style.height = sz + 'px';
      }
      wrapEl.style.opacity = String(cfg.opacity ?? 0.96);
      wrapEl.classList.toggle('theme-dark', detectDarkTheme());
      wrapEl.classList.toggle('theme-light', !detectDarkTheme());
      applyPackTheme();

      const pos = cfg.x !== null && cfg.y !== null ? clampPos(cfg.x, cfg.y, sz, sz) : defaultPos(sz, sz);
      wrapEl.style.left = pos.x + 'px';
      wrapEl.style.top = pos.y + 'px';
    };

    const positionMenu = () => {
      if (!menuEl || !wrapEl) return;
      const rect = wrapEl.getBoundingClientRect();
      const mw = 232;
      const mh = 290;
      const openLeft = rect.left > mw + 14;
      const openUp = rect.bottom > mh + 14;
      menuEl.style.left = openLeft ? (-mw - 8) + 'px' : (rect.width + 8) + 'px';
      menuEl.style.top = openUp ? Math.max(-rect.top + 8, rect.height - mh) + 'px' : '0px';
    };

    const renderMenu = () => {
      if (!menuEl || !cfg) return;
      menuEl.textContent = '';
      const mk = (tag, cls, text) => {
        const el = document.createElement(tag);
        if (cls) el.className = cls;
        if (text !== undefined) el.textContent = text;
        return el;
      };

      const title = mk('div', 'menu-title');
      title.appendChild(mk('span', '', (activePack?.name || cfg.packId) + ' · 看板娘'));
      const closeBtn = mk('button', 'chip', '×');
      closeBtn.onclick = () => toggleMenu(false);
      title.appendChild(closeBtn);
      menuEl.appendChild(title);

      menuEl.appendChild(mk('div', 'menu-sub', '切换角色'));
      const packRow = mk('div', 'chip-row');
      for (const p of packs) {
        const btn = mk('button', 'chip' + (p.id === cfg.packId ? ' active' : ''));
        const sw = mk('span', 'swatch');
        const c1 = p.theme?.accent || '#6ba8ff';
        const c2 = p.theme?.accent2;
        const c3 = p.theme?.accent3;
        sw.style.background = c2 && c3 ? ('linear-gradient(135deg,' + c2 + ',' + c1 + ',' + c3 + ')') : c1;
        btn.append(sw, mk('span', '', p.name || p.id));
        btn.onclick = async () => {
          const res = await invoke({ op: 'select-pack', packId: p.id });
          if (res?.ok) {
            lastConfigSig = res.configSig || lastConfigSig;
            cfg = res.config;
            activePack = res.activePack;
            assets = res.assets || {};
            applyLayout();
            applyVisualState('greet', true);
            renderMenu();
          }
        };
        packRow.appendChild(btn);
      }
      menuEl.appendChild(packRow);

      menuEl.appendChild(mk('div', 'menu-sub', '缩放'));
      const scaleRow = mk('div', 'chip-row');
      for (const s of [0.75, 1, 1.25, 1.5]) {
        const btn = mk('button', 'chip' + (Math.abs((cfg.scale || 1) - s) < 0.05 ? ' active' : ''), Math.round(s * 100) + '%');
        btn.onclick = () => persistPatch({ scale: s });
        scaleRow.appendChild(btn);
      }
      menuEl.appendChild(scaleRow);

      menuEl.appendChild(mk('div', 'menu-sub', '透明度'));
      const opRow = mk('div', 'chip-row');
      for (const o of [0.6, 0.85, 0.96, 1]) {
        const btn = mk('button', 'chip' + (Math.abs((cfg.opacity ?? 0.96) - o) < 0.03 ? ' active' : ''), Math.round(o * 100) + '%');
        btn.onclick = () => persistPatch({ opacity: o });
        opRow.appendChild(btn);
      }
      menuEl.appendChild(opRow);

      const actRow = mk('div', 'act-row');
      const feedBtn = mk('button', 'chip', '投喂小憩');
      feedBtn.onclick = () => {
        toggleMenu(false);
        triggerTempState('coffee', 3200);
      };
      const muteBtn = mk('button', 'chip' + (cfg.muted ? ' active' : ''), cfg.muted ? '已静音' : '静音气泡');
      muteBtn.onclick = () => persistPatch({ muted: !cfg.muted });
      const miniBtn = mk('button', 'chip', cfg.minimized ? '展开' : '收起角标');
      miniBtn.onclick = () => { toggleMenu(false); persistPatch({ minimized: !cfg.minimized }); };
      const resetBtn = mk('button', 'chip', '重置位置');
      resetBtn.onclick = () => persistPatch({ x: null, y: null });
      const hideBtn = mk('button', 'chip', '暂时隐藏');
      hideBtn.onclick = async () => {
        toggleMenu(false);
        await persistPatch({ enabled: false });
        enabled = false;
        unmount();
        schedulePoll();
      };
      actRow.append(feedBtn, muteBtn, miniBtn, resetBtn, hideBtn);
      menuEl.appendChild(actRow);

      if (lastStatus) {
        const tel = mk('div', 'telemetry');
        const pills = mk('div', 'pills');
        const layers = lastStatus.layers || {};
        for (const [k, label] of [['inject', '注入'], ['gate', '审批'], ['continue', '续跑'], ['log', '审计']]) {
          pills.appendChild(mk('span', 't-pill' + (layers[k] !== false ? ' on' : ''), label));
        }
        pills.appendChild(mk('span', 't-pill' + (lastStatus.divert?.applied ? ' on' : ''), lastStatus.divert?.applied ? 'divert' : '直连'));
        tel.appendChild(pills);
        const model = lastStatus.lastInjection?.modelName;
        if (model) tel.appendChild(mk('div', '', '最近模型：' + model));
        menuEl.appendChild(tel);
      }
    };

    const toggleMenu = (next) => {
      menuOpen = typeof next === 'boolean' ? next : !menuOpen;
      if (!menuEl || !wrapEl) return;
      wrapEl.classList.toggle('menu-open', menuOpen);
      menuEl.classList.toggle('open', menuOpen);
      if (menuOpen) {
        renderMenu();
        positionMenu();
      }
    };

    const persistPatch = async (patch) => {
      const res = await invoke({ op: 'save-config', patch });
      if (res?.ok && res.config) {
        lastConfigSig = res.configSig || lastConfigSig;
        cfg = res.config;
        applyLayout();
        if (menuOpen) renderMenu();
      }
    };

    const triggerTempState = (state, ms = 2000) => {
      tempState = { state, until: Date.now() + ms };
      applyVisualState(state, true);
      if (tempTimer) clearTimeout(tempTimer);
      tempTimer = setTimeout(() => {
        tempState = null;
        evaluateState();
      }, ms + 50);
    };

    const applyVisualState = (state, forceBubble = false) => {
      const changed = state !== currentState;
      currentState = state;
      if (!mounted || !imgEl || !wrapEl) return;
      const rawSrc = resolveAsset(assets, state);
      const rawIdle = resolveAsset(assets, 'idle');
      const packId = activePack?.id || 'default';
      const recolor = activePack?.recolor || 'none';
      const seq = ++imgRenderSeq;

      if (recolor && recolor !== 'none') {
        const ck = packId + ':' + recolor + ':' + state;
        const cached = recolorCache.get(ck);
        if (cached) {
          if (imgEl.src !== cached) imgEl.src = cached;
        } else {
          if (imgEl.src !== rawSrc) imgEl.src = rawSrc;
          getRecoloredUri(rawSrc, packId, recolor, state).then((out) => {
            if (mounted && imgEl && seq === imgRenderSeq && activePack?.id === packId) {
              if (imgEl.src !== out) imgEl.src = out;
            }
          });
        }
        if (badgeImgEl) {
          const idleCk = packId + ':' + recolor + ':idle';
          const idleCached = recolorCache.get(idleCk);
          if (idleCached) {
            if (badgeImgEl.src !== idleCached) badgeImgEl.src = idleCached;
          } else {
            if (badgeImgEl.src !== rawIdle) badgeImgEl.src = rawIdle;
            getRecoloredUri(rawIdle, packId, recolor, 'idle').then((out) => {
              if (mounted && badgeImgEl && activePack?.id === packId) {
                if (badgeImgEl.src !== out) badgeImgEl.src = out;
              }
            });
          }
        }
      } else {
        if (imgEl.src !== rawSrc) imgEl.src = rawSrc;
        if (badgeImgEl && badgeImgEl.src !== rawIdle) badgeImgEl.src = rawIdle;
      }

      wrapEl.classList.toggle('dragging', state === 'drag');
      wrapEl.classList.toggle('working', state === 'thinking' || state === 'running' || state === 'tool');
      wrapEl.classList.toggle('alert', state === 'alert');
      if ((changed || forceBubble) && (state === 'petHead' || state === 'petBelly' || state === 'success' || state === 'coffee')) {
        wrapEl.classList.remove('bounce');
        void wrapEl.offsetWidth;
        wrapEl.classList.add('bounce');
        spawnBurst(state);
      }

      const dotCls = state === 'alert' ? 'dot alert' : (state === 'thinking' || state === 'running' || state === 'tool') ? 'dot working' : 'dot';
      if (dotEl) dotEl.className = dotCls;
      if (badgeDotEl) badgeDotEl.className = dotCls;

      if (forceBubble || (changed && ['greet', 'alert', 'success', 'petHead', 'petBelly', 'drag', 'coffee'].includes(state))) {
        showBubble(pickLine(state));
      }
    };

    const unmount = () => {
      mounted = false;
      menuOpen = false;
      if (bubbleTimer) clearTimeout(bubbleTimer);
      if (tempTimer) clearTimeout(tempTimer);
      if (hostEl && hostEl.parentNode) hostEl.parentNode.removeChild(hostEl);
      hostEl = shadow = wrapEl = stageEl = auraEl = imgEl = dotEl = bubbleEl = badgeEl = badgeImgEl = badgeDotEl = menuEl = controlsEl = null;
    };

    const mount = () => {
      if (mounted) {
        applyLayout();
        applyVisualState(currentState, false);
        return;
      }
      const existing = document.getElementById(HOST_ID);
      if (existing && existing.parentNode) existing.parentNode.removeChild(existing);

      hostEl = document.createElement('div');
      hostEl.id = HOST_ID;
      hostEl.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483000;';
      shadow = hostEl.attachShadow({ mode: 'open' });

      let styled = false;
      try {
        if (typeof CSSStyleSheet === 'function' && 'adoptedStyleSheets' in shadow) {
          const sheet = new CSSStyleSheet();
          sheet.replaceSync(OVERLAY_CSS);
          shadow.adoptedStyleSheets = [sheet];
          styled = true;
        }
      } catch {
        styled = false;
      }
      if (!styled) {
        const styleEl = document.createElement('style');
        styleEl.textContent = OVERLAY_CSS;
        shadow.appendChild(styleEl);
      }

      wrapEl = document.createElement('div');
      wrapEl.className = 'wrap';

      bubbleEl = document.createElement('div');
      bubbleEl.className = 'bubble pos-top';

      stageEl = document.createElement('div');
      stageEl.className = 'stage';
      auraEl = document.createElement('div');
      auraEl.className = 'aura';
      for (const cls of ['s1', 's2', 's3']) {
        const sp = document.createElement('span');
        sp.className = 'aura-sp ' + cls;
        sp.textContent = '✦';
        auraEl.appendChild(sp);
      }
      imgEl = document.createElement('img');
      imgEl.alt = 'mascot';
      imgEl.draggable = false;
      imgEl.onerror = () => {
        if (imgEl && imgEl.src !== FALLBACK_IMG) imgEl.src = FALLBACK_IMG;
      };
      dotEl = document.createElement('div');
      dotEl.className = 'dot';
      stageEl.append(auraEl, imgEl, dotEl);

      controlsEl = document.createElement('div');
      controlsEl.className = 'controls';
      const gearBtn = document.createElement('button');
      gearBtn.className = 'icon-btn';
      gearBtn.title = '看板娘设置';
      gearBtn.textContent = '⚙';
      gearBtn.onclick = (ev) => {
        ev.stopPropagation();
        toggleMenu();
      };
      const miniBtn = document.createElement('button');
      miniBtn.className = 'icon-btn';
      miniBtn.title = '收起为角标';
      miniBtn.textContent = '−';
      miniBtn.onclick = (ev) => {
        ev.stopPropagation();
        toggleMenu(false);
        persistPatch({ minimized: true });
      };
      controlsEl.append(gearBtn, miniBtn);

      badgeEl = document.createElement('div');
      badgeEl.className = 'badge';
      badgeEl.title = '展开看板娘';
      badgeImgEl = document.createElement('img');
      badgeImgEl.alt = 'mascot';
      badgeImgEl.onerror = () => {
        if (badgeImgEl && badgeImgEl.src !== FALLBACK_IMG) badgeImgEl.src = FALLBACK_IMG;
      };
      badgeDotEl = document.createElement('div');
      badgeDotEl.className = 'dot';
      badgeEl.append(badgeImgEl, badgeDotEl);
      badgeEl.onclick = () => persistPatch({ minimized: false });
      badgeEl.oncontextmenu = (ev) => {
        ev.preventDefault();
        toggleMenu();
      };

      menuEl = document.createElement('div');
      menuEl.className = 'menu';

      // 拖拽与摸头/戳肚子交互
      let downInfo = null;
      stageEl.addEventListener('pointerdown', (ev) => {
        if (ev.button !== 0) return;
        const rect = wrapEl.getBoundingClientRect();
        downInfo = {
          id: ev.pointerId,
          startX: ev.clientX,
          startY: ev.clientY,
          originX: rect.left,
          originY: rect.top,
          localY: ev.clientY - rect.top,
          height: rect.height || 136,
          moved: false,
        };
        try { stageEl.setPointerCapture(ev.pointerId); } catch {}
      });
      stageEl.addEventListener('pointermove', (ev) => {
        if (!downInfo || ev.pointerId !== downInfo.id) return;
        const dx = ev.clientX - downInfo.startX;
        const dy = ev.clientY - downInfo.startY;
        if (!downInfo.moved && Math.hypot(dx, dy) > 5) {
          downInfo.moved = true;
          dragging = true;
          toggleMenu(false);
          applyVisualState('drag', true);
        }
        if (downInfo.moved) {
          const sz = stageSize();
          const p = clampPos(downInfo.originX + dx, downInfo.originY + dy, sz, sz);
          wrapEl.style.left = p.x + 'px';
          wrapEl.style.top = p.y + 'px';
        }
      });
      const finishPointer = (ev) => {
        if (!downInfo || ev.pointerId !== downInfo.id) return;
        const info = downInfo;
        downInfo = null;
        try { stageEl.releasePointerCapture(ev.pointerId); } catch {}
        lastActivityAt = Date.now();
        if (info.moved) {
          dragging = false;
          const rect = wrapEl.getBoundingClientRect();
          persistPatch({ x: Math.round(rect.left), y: Math.round(rect.top) });
          evaluateState();
        } else {
          const tapNow = Date.now();
          if (tapNow - lastTapAt < 340) {
            lastTapAt = 0;
            triggerTempState('coffee', 3200);
          } else {
            lastTapAt = tapNow;
            const pet = info.localY <= info.height * 0.45 ? 'petHead' : 'petBelly';
            triggerTempState(pet, 1800);
          }
        }
      };
      stageEl.addEventListener('pointerup', finishPointer);
      stageEl.addEventListener('pointercancel', finishPointer);
      stageEl.addEventListener('contextmenu', (ev) => {
        ev.preventDefault();
        toggleMenu();
      });

      wrapEl.append(bubbleEl, stageEl, controlsEl, badgeEl, menuEl);
      shadow.appendChild(wrapEl);
      (document.body || document.documentElement).appendChild(hostEl);
      mounted = true;

      tempState = { state: 'greet', until: Date.now() + 3000 };
      applyLayout();
      applyVisualState('greet', true);
      if (tempTimer) clearTimeout(tempTimer);
      tempTimer = setTimeout(() => {
        tempState = null;
        evaluateState();
      }, 3100);
    };

    const evaluateState = () => {
      if (!enabled || !mounted) return;
      const now = Date.now();
      const { domRunning, domToolRunning } = detectDomActivity();
      if (domRunning || domToolRunning) lastActivityAt = now;
      const res = computeMascotState({
        dragging,
        tempState,
        now,
        events: lastStatus?.recentEvents || [],
        hookErrorMtimeMs: lastStatus?.hookErrorMtimeMs || 0,
        lastInjectionAt: lastStatus?.lastInjection?.at || null,
        domRunning,
        domToolRunning,
        prevWorkActive,
        idleMs: now - lastActivityAt,
        seenEventTs,
        seenHookErrorMs,
        alertUntil,
        successUntil,
      });
      prevWorkActive = Boolean(domRunning || domToolRunning);
      seenEventTs = res.seenEventTs;
      seenHookErrorMs = res.seenHookErrorMs;
      alertUntil = res.alertUntil;
      successUntil = res.successUntil;
      applyVisualState(res.state, Boolean(res.bubbleEvent));
    };

    const refreshInit = async () => {
      const res = await invoke({ op: 'init' });
      if (!res || !res.ok) return;
      lastConfigSig = res.configSig || '';
      if (!res.enabled) {
        enabled = false;
        unmount();
        return;
      }
      enabled = true;
      cfg = res.config;
      packs = Array.isArray(res.packs) ? res.packs : [];
      activePack = res.activePack || null;
      assets = res.assets || {};
      lastStatus = res.status || lastStatus;
      mount();
      if (menuOpen) renderMenu();
      evaluateState();
    };

    const pollOnce = async () => {
      if (document.visibilityState !== 'visible') return;
      const st = await invoke({ op: 'status' });
      if (!st || !st.ok) return;
      if (!st.enabled) {
        if (enabled) {
          enabled = false;
          lastConfigSig = st.configSig || '';
          unmount();
          schedulePoll();
        }
        return;
      }
      const sigChanged = Boolean(st.configSig && st.configSig !== lastConfigSig);
      lastStatus = st;
      if (!enabled || sigChanged) {
        await refreshInit();
        schedulePoll();
        return;
      }
      if (menuOpen) renderMenu();
      evaluateState();
    };

    const schedulePoll = () => {
      if (pollTimer) clearInterval(pollTimer);
      pollTimer = setInterval(pollOnce, enabled ? 2500 : 5000);
    };

    const boot = async () => {
      window.addEventListener('resize', () => { if (mounted) applyLayout(); }, { passive: true });
      document.addEventListener('click', (ev) => {
        if (!menuOpen || !hostEl) return;
        const path = typeof ev.composedPath === 'function' ? ev.composedPath() : [];
        if (!path.includes(wrapEl)) toggleMenu(false);
      });
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') void pollOnce();
      });
      await refreshInit();
      schedulePoll();
    };

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => { void boot(); }, { once: true });
    } else {
      void boot();
    }
  } catch {}
})();`;
}
