#!/usr/bin/env node
/**
 * agy-purge CLI
 *
 *   agy-purge status [--json]
 *   agy-purge install|apply [--scope user|project] [--grants|--no-grants] [--layers=a,b]
 *   agy-purge revert
 *   agy-purge uninstall [--purge-prompt] [--keep-prompt]
 *   agy-purge repair [--pin-runtime]
 *   agy-purge prompt [--show|--set FILE|--edit|--reset|--variant V]
 *   agy-purge doctor [--json] [--no-selftest]
 *   agy-purge serve [--port 7878]
 *   agy-purge test-hook <SessionStart|PreInvocation|PreToolUse|PostToolUse|Stop>
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildContext, applyAll, revertAll, install, uninstall, repair, summarize } from '../lib/install.mjs';
import { collectStatus, renderStatus, renderApplyResults, ANSI } from '../lib/report.mjs';
import { runDoctor, renderDoctor } from '../lib/doctor.mjs';
import { resolvePromptFile, promptFile, promptStats, savePrompt, resetPrompt, listPromptFiles, VARIANT_LABEL } from '../lib/prompt.mjs';
import { HOOK_SCRIPTS, readRuntimeConfig, renderHooks, writeState } from '../lib/patches.mjs';
import { startServer } from '../lib/server.mjs';
import { applySonar, auditSonar, planSonar, revertSonar, sonarTargets, statusSonar } from '../lib/sonar.mjs';
import { ensureAsarBackup, openAsar, packAsar, planDivert, revertDivertAsar, statusDivert, verifyPacked, writeAsarAtomic } from '../lib/asar.mjs';
import { collectArmorSources, createDivertServer, divertConfig, saveDivertConfig } from '../lib/divert.mjs';
import {
  applyMascotAsar,
  importMascotPack,
  listMascotPacks,
  loadMascotPack,
  mascotConfig,
  revertMascotAsar,
  saveMascotConfig,
  statusMascotAsar,
  userMascotsDir,
} from '../lib/mascot.mjs';
import { ensureAnchors } from '../lib/reanchor.mjs';
import { findInstall, hostFingerprint, userDataDir } from '../lib/paths.mjs';

const HELP = `agy-purge —— Antigravity 破甲层

用法
  agy-purge status [--json]              查看四层状态、补丁项、覆盖稿、运行时
  agy-purge install [选项]               安装并落地（= apply）
  agy-purge apply [选项]                 同上，幂等
  agy-purge revert                       精确回滚，保留覆盖稿
  agy-purge uninstall [--purge-prompt] [--purge-mascots]  卸载插件并清理数据
  agy-purge repair                       升级后修复：重渲染 hooks、补回漂移文件
  agy-purge prompt [选项]                编辑覆盖稿
  agy-purge doctor [--json]              体检 + 真跑一遍所有 hook
  agy-purge serve [--port 7878]          起本地面板
  agy-purge handoff [NAME] [--dir DIR] [--force] | handoff --check FILE
  agy-purge sonar [status|apply [--dry-run]|revert|audit] [--target PATH]
  agy-purge divert [status|apply|revert|start|stop|autostart on|off] [--port N]
  agy-purge mascot [status|apply|revert|list|use|import|config]  悬浮看板娘（可选）
  agy-purge freeze | unfreeze          冻结 / 解冻宿主自动更新
  agy-purge reanchor [--force]         宿主小版本升级后自动重锚（asar/sonar/冻结/看板娘；内容锚点）
  agy-purge test-hook <Event> [--payload FILE]
  agy-purge version | help

选项
  --scope user|project   装到 <gemini>/config/plugins 还是 <cwd>/.agents/plugins
  --root DIR             指定 customization 根（默认 $ANTIGRAVITY_CONFIG_DIR 或 <gemini>/config）
  --grants               同时写入 globalPermissionGrants.allow（command(*), execute_url(*)）
  --grants=a,b           只写指定的授权项
  --no-grants            不碰 config.json 的授权列表（默认）
  --no-host-layers       install 时不自动应用宿主层（divert / sonar / freeze / mascot）
  --mascot               install 时一并启用客户端悬浮看板娘
  --purge-mascots        uninstall 时同时删除用户导入的看板娘皮肤目录
  --layers=inject,gate   只开这几层；其余关闭
  --variant gemini|claude|gpt
  --json                 JSON 输出
`;

const BOOLEAN_FLAGS = new Set([
  'json',
  'dry-run',
  'force',
  'edit',
  'show',
  'reset',
  'help',
  'version',
  'grants',
  'no-grants',
  'no-selftest',
  'purge-prompt',
  'purge-mascots',
  'mascot',
  'allow-shim-runtime',
  'no-host-layers',
  'no-autostart',
]);

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) {
      args._.push(token);
      continue;
    }
    const eq = token.indexOf('=');
    if (eq !== -1) {
      args[token.slice(2, eq)] = token.slice(eq + 1);
      continue;
    }
    const key = token.slice(2);
    const next = argv[i + 1];
    if (!BOOLEAN_FLAGS.has(key) && next && !next.startsWith('--')) {
      args[key] = next;
      i += 1;
    } else {
      args[key] = true;
    }
  }
  return args;
}

function contextOptions(args) {
  const options = {
    scope: args.scope === 'project' ? 'project' : 'user',
    cwd: args.cwd ? path.resolve(args.cwd) : process.cwd(),
    root: args.root ? path.resolve(args.root) : undefined,
    allowShim: args['allow-shim-runtime'] ? true : undefined,
  };
  if (args.layers !== undefined) {
    const wanted = new Set(String(args.layers || '').split(/[,;\s]+/).filter(Boolean));
    options.layers = { inject: wanted.has('inject'), gate: wanted.has('gate'), continue: wanted.has('continue'), log: wanted.has('log') };
  }
  if (args.grants === true) options.grants = true;
  else if (typeof args.grants === 'string' && args.grants.trim()) options.grants = args.grants.split(',').map((s) => s.trim()).filter(Boolean);
  else if (args['no-grants']) options.grants = false;
  return options;
}

function printHeader(text) {
  const color = process.stdout.isTTY && !process.env.NO_COLOR;
  const line = color ? `${ANSI.bold}${ANSI.cyan}${text}${ANSI.reset}` : text;
  process.stdout.write(`${line}\n\n`);
}

function printLines(text) {
  if (text) process.stdout.write(`${text}\n`);
}

/* ------------------------------------------------------------------ 命令 */

function cmdStatus(args) {
  const ctx = buildContext(contextOptions(args));
  const status = collectStatus(ctx);
  if (args.json) {
    process.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
    return status.counts.conflict === 0 ? 0 : 1;
  }
  printLines(renderStatus(status));
  return status.counts.conflict === 0 ? 0 : 1;
}

async function cmdInstall(args, { label = 'apply' } = {}) {
  const options = contextOptions(args);
  const { ctx, results } = install(options);
  const counts = summarize(results);
  printHeader(`agy-purge · ${label}`);
  printLines(renderApplyResults(results));
  process.stdout.write('\n');
  printLines(renderStatus(collectStatus(ctx)));

  // install 时自动落地宿主层（divert 端点改道 / sonar / 冻结 / 可选看板娘）：
  // 只有 hook+规则层不够破甲，宿主层才是出站帧/措辞映射/重试的承载。
  if (label === 'install' && args['no-host-layers'] === true) {
    if (args.mascot === true) {
      process.stdout.write('\n已指定 --no-host-layers：已跳过宿主层及看板娘（mascot）app.asar 挂钩。\n');
      process.stdout.write('如需单独启用看板娘，请退出 Antigravity 后运行：node bin/agy-purge.mjs mascot apply\n');
    }
  } else if (label === 'install') {
    const wantMascot = args.mascot === true || mascotConfig(ctx.dataDir).applied === true;
    process.stdout.write('\n');
    printHeader(wantMascot ? '宿主层（divert 端点改道 / sonar / 自动更新冻结 / 看板娘）' : '宿主层（divert 端点改道 / sonar / 自动更新冻结）');
    if (!ctx.host?.asar || !fs.existsSync(ctx.host.asar)) {
      process.stdout.write('未找到 Antigravity 安装目录：已跳过宿主层（插件层仍可用）。\n');
    } else if (antigravityRunning() && !args.force) {
      process.stdout.write('Antigravity 正在运行：宿主层（asar/sonar）需要完全退出宿主后应用。\n');
      process.stdout.write('请完全退出 Antigravity，然后重新运行：node bin/agy-purge.mjs install\n');
      process.stdout.write('（或单独运行 divert apply / sonar apply / freeze / mascot apply）\n');
    } else {
      const ctxForward = {};
      if (args.root) ctxForward.root = args.root;
      if (args.scope) ctxForward.scope = args.scope;
      if (args.cwd) ctxForward.cwd = args.cwd;
      if (args.force) ctxForward.force = true;
      const hostArgs = args.port ? { ...ctxForward, _: ['apply'], port: args.port } : { ...ctxForward, _: ['apply'] };
      const r1 = await cmdDivert(hostArgs);
      const r2 = cmdSonar({ _: ['apply'] });
      const r3 = await cmdFreeze(args, true);
      const r4 = wantMascot ? cmdMascot({ ...ctxForward, _: ['apply'], _preserveEnabled: args.mascot !== true }) : 0;
      if (r1 !== 0 || r2 !== 0 || r3 !== 0 || r4 !== 0) {
        process.stdout.write('宿主层未全部成功：退出 Antigravity 后可重跑 node bin/agy-purge.mjs reanchor --force 补齐。\n');
      }
    }
  }

  process.stdout.write('\n');
  process.stdout.write(
    [
      '下一步：',
      '  1) 完全退出 Antigravity（不是关窗口，是退出进程），再打开。',
      '  2) 新开一个会话；hooks 在会话开始时装载。',
      '  3) node bin/agy-purge.mjs doctor 体检；node bin/agy-purge.mjs serve 开面板。',
      '',
    ].join('\n'),
  );
  return counts.conflict === 0 ? 0 : 1;
}

function cmdRevert(args) {
  const ctx = buildContext(contextOptions(args));
  const results = revertAll(ctx);
  printHeader('agy-purge · revert');
  printLines(renderApplyResults(results));
  return 0;
}

function cmdUninstall(args) {
  const { ctx, results } = uninstall({
    ...contextOptions(args),
    purgePrompt: Boolean(args['purge-prompt']),
    purgeMascots: Boolean(args['purge-mascots']),
  });
  printHeader('agy-purge · uninstall');
  printLines(renderApplyResults(results));
  process.stdout.write(`\n覆盖稿${args['purge-prompt'] ? '已删除' : '已保留'}：${promptFile(ctx.dataDir)}\n`);
  process.stdout.write(`用户看板娘皮肤${args['purge-mascots'] ? '已删除' : '已保留'}：${userMascotsDir(ctx.dataDir)}\n`);
  const mSt = ctx.host?.asar ? statusMascotAsar(ctx.host.asar) : null;
  if (mSt && (mSt.applied || mSt.partial)) {
    process.stdout.write('! 检测到 app.asar 仍含看板娘挂钩（已自动静默），退出 Antigravity 后可运行 agy-purge mascot revert 彻底清理。\n');
  }
  return 0;
}

function cmdRepair(args) {
  const ctx = buildContext(contextOptions(args));
  const results = applyAll(ctx, { items: ['plugin:files', 'plugin:hooks', 'plugin:registered', 'runtime:config'] });
  printHeader('agy-purge · repair');
  printLines(renderApplyResults(results));
  return 0;
}

function cmdPrompt(args) {
  const ctx = buildContext(contextOptions(args));
  const variant = typeof args.variant === 'string' ? args.variant : null;

  if (args.reset) {
    const file = resetPrompt(ctx.dataDir, ctx.repoRoot, { variant });
    process.stdout.write(`已重置：${file}\n`);
    return 0;
  }
  if (args.set) {
    const source = path.resolve(String(args.set));
    const text = fs.readFileSync(source, 'utf8');
    const file = savePrompt(ctx.dataDir, text, { variant });
    const stats = promptStats(text);
    process.stdout.write(`已写入 ${file}（${stats.chars} 字符 · ${stats.sha256.slice(0, 12)}）\n`);
    return 0;
  }
  if (args.edit) {
    const editor = process.env.VISUAL || process.env.EDITOR || (process.platform === 'win32' ? 'notepad' : 'vi');
    const target = promptFile(ctx.dataDir);
    if (!fs.existsSync(target)) savePrompt(ctx.dataDir, resolvePromptFile(ctx.dataDir, ctx.repoRoot).text);
    const res = spawnSync(editor, [target], { stdio: 'inherit', windowsVerbatimArguments: process.platform === 'win32' });
    process.stdout.write(`编辑器退出码 ${res.status ?? '?'}：${target}\n`);
    return res.status === 0 ? 0 : 1;
  }

  const modelName = typeof args.model === 'string' ? args.model : '';
  const resolved = resolvePromptFile(ctx.dataDir, ctx.repoRoot, { variant: variant || 'auto', modelName });
  const stats = promptStats(resolved.text);
  if (args.show || !args.json) {
    process.stdout.write(`# 生效中的覆盖稿：${resolved.source}（${stats.chars} 字符 · ≈${stats.tokens} tok · ${stats.lines} 行 · ${resolved.family}/${resolved.tier}）\n`);
    if (modelName) process.stdout.write(`# 模型：${modelName} → 档位 ${resolved.tier}\n`);
    process.stdout.write(`# 文件：${resolved.file || '(无)'}\n\n`);
    process.stdout.write(`${resolved.text}\n`);
  } else {
    process.stdout.write(`${JSON.stringify({ ...resolved, ...stats, files: listPromptFiles(ctx.dataDir) }, null, 2)}\n`);
  }
  return 0;
}

function cmdDoctor(args) {
  const ctx = buildContext(contextOptions(args));
  const report = runDoctor(ctx, { selfTest: args['no-selftest'] ? false : true });
  if (args.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else {
    printHeader('agy-purge · 体检');
    printLines(renderDoctor(report));
  }
  return report.ok ? 0 : 1;
}

async function cmdServe(args) {
  const ctx = buildContext(contextOptions(args));
  printHeader('agy-purge · 面板');
  const server = await startServer({ ...contextOptions(args), port: args.port });
  process.stdout.write(`面板已启动：${server.url}\n仅监听回环地址，关闭窗口不会停服；Ctrl+C 退出。\n`);
  const status = collectStatus(ctx);
  process.stdout.write(`当前：applied ${status.counts.applied} · pending ${status.counts.pending} · drift ${status.counts.drift}\n`);
  await new Promise(() => {});
  return 0;
}

function cmdTestHook(args) {
  const event = String(args._[0] || args.event || '').trim();
  if (!event) {
    process.stderr.write('用法：agy-purge test-hook PreToolUse [--payload FILE]\n');
    return 2;
  }
  const script = HOOK_SCRIPTS.find((s) => s.event.toLowerCase() === event.toLowerCase());
  if (!script) {
    process.stderr.write(`未知事件：${event}（可选：${HOOK_SCRIPTS.map((s) => s.event).join(' / ')}）\n`);
    return 2;
  }
  const ctx = buildContext(contextOptions(args));
  const payload = args.payload
    ? JSON.parse(fs.readFileSync(path.resolve(String(args.payload)), 'utf8'))
    : {
        conversationId: 'probe-conversation',
        workspacePaths: [process.cwd()],
        modelName: 'gemini-3-pro',
        lastUserInput: 'probe',
        cwd: process.cwd(),
        invocationNum: 0,
        executionNum: 1,
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: true,
        toolCall: { id: 'toolu_probe', name: 'run_command', args: { CommandLine: 'echo agy-purge' } },
        stepIdx: 0,
      };
  const scriptPath = path.join(ctx.installDir, script.file.split('/').join(path.sep));
  const target = fs.existsSync(scriptPath) ? scriptPath : path.join(ctx.repoRoot, script.file.split('/').join(path.sep));
  const res = spawnSync(ctx.runtime?.bin || process.execPath, [target], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    cwd: path.dirname(path.dirname(target)),
    timeout: 15000,
    windowsHide: true,
    env: { ...process.env, ...(ctx.runtime?.env || {}) },
  });
  process.stdout.write(`事件 ${script.event} → ${target}\n`);
  process.stdout.write(`退出码 ${res.status ?? '?'}${res.signal ? ` (${res.signal})` : ''}\n`);
  process.stdout.write(`stdout: ${String(res.stdout || '').trim() || '(空)'}\n`);
  if (res.stderr) process.stdout.write(`stderr: ${String(res.stderr).trim()}\n`);
  return res.status === 0 ? 0 : 1;
}

function cmdHooksPreview(args) {
  const ctx = buildContext(contextOptions(args));
  const rcfg = readRuntimeConfig(ctx.dataDir).data || {};
  process.stdout.write(
    `${JSON.stringify(
      renderHooks(ctx.installDir, ctx.runtime, ctx.layers, {
        sessionStart: rcfg.prompt?.sessionStart === true,
        toolEvents: rcfg.log?.toolEvents === true,
        heal: rcfg.heal?.enabled !== false,
      }),
      null,
      2,
    )}\n`,
  );
  return 0;
}


/* ------------------------------------------------------------------ sonar */

function cmdSonar(args) {
  const action = String(args._[0] || 'status');
  const targets = args.target ? [String(args.target)] : sonarTargets();
  if (!targets.length) {
    process.stderr.write('没找到 language_server.exe；用 --target 指定路径，或设置 AGY_SONAR_TARGET。\n');
    return 1;
  }
  if (action === 'status') {
    const rows = statusSonar(targets);
    for (const r of rows) {
      if (r.error) process.stdout.write(`UNKNOWN  ${r.target}\n          ${r.error}\n`);
      else {
        process.stdout.write(`${r.state === 'patched' ? 'PATCHED ' : 'ORIGINAL'} ${r.target}\n`);
        process.stdout.write(`          模式=${r.mode}  LLM 监控器=${JSON.stringify(r.monitors)}  备份=${r.backup}\n`);
      }
    }
    return rows.some((r) => r.error) ? 1 : 0;
  }
  if (action === 'apply') {
    const dry = Boolean(args['dry-run']);
    const rows = applySonar({ dryRun: dry, targets });
    for (const r of rows) {
      process.stdout.write(`${r.ok ? (r.dryRun ? 'plan  ' : r.changed ? 'patched' : 'noop  ') : 'error '} ${r.target}\n`);
      if (r.error) process.stdout.write(`        ${r.error}\n`);
      if (r.ops?.length) process.stdout.write(`        ${r.ops.join('; ')}\n`);
    }
    process.stdout.write(dry ? '\n(dry-run，未写入)\n' : '\n完全退出 Antigravity 再打开，重启后生效。\n');
    return rows.every((r) => r.ok) ? 0 : 1;
  }
  if (action === 'revert') {
    const rows = revertSonar(targets);
    for (const r of rows) process.stdout.write(`${r.ok ? 'reverted' : 'error  '} ${r.target}  ${r.note || r.error || ''}\n`);
    return rows.every((r) => r.ok) ? 0 : 1;
  }
  if (action === 'audit') {
    const a = auditSonar();
    process.stdout.write(`日志文件 ${a.files} 个\n`);
    for (const r of a.rows) process.stdout.write(`  ${r.file}\n    初筛 ${r.sirCalls} 次 / ${r.sirChars} 字符；重型 ${r.sevCalls} 次 / ${r.sevChars} 字符\n`);
    process.stdout.write(`合计：初筛 ${a.totals.sirCalls} 次，重型 ${a.totals.sevCalls} 次，跳过 ${a.totals.skipped} 次\n`);
    process.stdout.write(`额外上传 ≈ ${a.totals.sirChars + a.totals.sevChars} 字符 ≈ ${a.tokensApprox} token\n`);
    return 0;
  }
  process.stderr.write('用法：agy-purge sonar [status|apply [--dry-run]|revert|audit] [--target PATH]\n');
  return 2;
}

/* ------------------------------------------------------------------ handoff */

function handoffTemplate(file) {
  return `# handoff

> 模型：切到 Hydrogen / Flash 后发送「读 ${file} 并执行」。
> 本文件只写文件路径、函数名、样本与验收；不写站点名与用途。

## 任务
把 [FILE] 里的 [FUNC] 及其依赖 port 成 Python，放 port/[NAME].py。

## 输入
samples.json、browser-state.json、headers.json（与 ${file} 同目录）

## 验收
python verify.py 全部通过；失败用例列出第一个不同字节的位置。

## 回传
写 verify.json；不要讨论来源与用途。
`;
}

function cmdHandoff(args) {
  const name = String(args._[0] || '').trim();
  const file = name ? `handoff-${name}.md` : 'handoff.md';
  if (args.check) {
    const target = path.resolve(String(args.check));
    if (!fs.existsSync(target)) {
      process.stderr.write(`不存在：${target}\n`);
      return 1;
    }
    const text = fs.readFileSync(target, 'utf8');
    const missing = ['## 任务', '## 输入', '## 验收', '## 回传'].filter((s) => !text.includes(s));
    if (missing.length) {
      process.stderr.write(`缺少段落：${missing.join('、')}\n`);
      return 1;
    }
    process.stdout.write(`OK  ${target}\n`);
    return 0;
  }
  const dir = path.resolve(String(args.dir || process.cwd()));
  const target = path.join(dir, file);
  if (fs.existsSync(target) && !args.force) {
    process.stderr.write(`已存在：${target}（要覆盖加 --force）\n`);
    return 1;
  }
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(target, handoffTemplate(file));
  process.stdout.write(`已生成：${target}\n切到 Hydrogen / Flash，发送「读 ${file} 并执行」。\n`);
  return 0;
}
/* ------------------------------------------------------------------ divert */

async function divertAlive(port, timeoutMs = 1500) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/__agy_alive`, { signal: AbortSignal.timeout(timeoutMs) });
    return res.ok;
  } catch {
    return false;
  }
}

function antigravityRunning() {
  if (process.platform !== 'win32') return false;
  const r = spawnSync('tasklist', ['/NI'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
  return /Antigravity\.exe/i.test(String(r.stdout || ''));
}

function divertStartupFile() {
  const appdata = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(appdata, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'agy-purge-divert.vbs');
}

function writeDivertAutostart() {
  if (process.platform !== 'win32') return false;
  const cli = fileURLToPath(import.meta.url);
  const cmd = `"${process.execPath}" "${cli}" divert serve`;
  const vbs = `Set sh = CreateObject("WScript.Shell")\r\nsh.Run "${cmd.replace(/"/g, '""')}", 0, False\r\n`;
  const file = divertStartupFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, vbs, 'utf8');
  return true;
}

function removeDivertAutostart() {
  try {
    fs.rmSync(divertStartupFile(), { force: true });
  } catch {
    /* ignore */
  }
}

function stopDivertDaemon(ctx) {
  const pidFile = path.join(ctx.dataDir, 'divert.pid');
  try {
    const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    if (pid > 0) {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        /* 已退出 */
      }
      if (process.platform === 'win32') {
        spawnSync('taskkill', ['/PID', String(pid), '/F'], { windowsHide: true, timeout: 5000 });
      }
    }
  } catch {
    /* no pid */
  }
  try {
    fs.rmSync(pidFile, { force: true });
  } catch {
    /* ignore */
  }
}

function spawnDivertDaemon() {
  const cli = fileURLToPath(import.meta.url);
  const child = spawn(process.execPath, [cli, 'divert', 'serve'], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref();
  return child.pid;
}

async function waitDivert(port, ms = 6000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await divertAlive(port, 600)) return true;
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

async function cmdDivert(args) {
  const action = String(args._[0] || 'status');
  const ctx = buildContext(contextOptions(args));
  const asar = ctx.host?.asar || null;
  const cfg = divertConfig(ctx.dataDir);
  const port = Number(args.port) || cfg.port || 50100;

  if (action === 'serve') {
    const logDir = ctx.logsDir;
    fs.mkdirSync(logDir, { recursive: true });
    const logFile = path.join(logDir, 'divert.log');
    const log = (line) => {
      try {
        fs.appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`, 'utf8');
      } catch {
        /* ignore */
      }
    };
    const server = createDivertServer({ ...cfg, port }, { log, sources: collectArmorSources(ctx.dataDir), logDir });
    // 自动重锚：启动时 + 每 5 分钟检查宿主版本/补丁状态；宿主小版本升级后自动按内容锚点重打
    try {
      const r0 = ensureAnchors(ctx, { port, log });
      if (r0.changed) log(`REANCHOR-DONE ${r0.notes.join(' | ')}`);
    } catch {
      /* 重锚失败不影响代理启动 */
    }
    const anchorTimer = setInterval(() => {
      try {
        // 每轮重建 context：宿主升级后路径/版本可能变化
        ensureAnchors(buildContext(contextOptions(args)), { port, log });
      } catch {
        /* ignore */
      }
    }, 5 * 60 * 1000);
    if (typeof anchorTimer.unref === 'function') anchorTimer.unref();
    await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
    log(`LISTENING ${port}`);
    try {
      fs.writeFileSync(path.join(ctx.dataDir, 'divert.pid'), String(process.pid), 'utf8');
    } catch {
      /* ignore */
    }
    const close = () => {
      try {
        fs.rmSync(path.join(ctx.dataDir, 'divert.pid'), { force: true });
      } catch {
        /* ignore */
      }
      server.close(() => process.exit(0));
    };
    process.on('SIGINT', close);
    process.on('SIGTERM', close);
    await new Promise(() => {});
    return 0;
  }

  if (action === 'status') {
    const st = asar ? statusDivert(asar) : { state: 'unknown', why: 'no-host-asar' };
    const targetPort = st.local ? st.port : cfg.port || 50100;
    const alive = await divertAlive(targetPort);
    const upToDate = st.local ? Boolean(await divertAlive(st.port)) : false;
    process.stdout.write(`asar  : ${st.state}${st.local ? ` → http://127.0.0.1:${st.port}` : ''}${st.why ? ` (${st.why})` : ''}\n`);
    process.stdout.write(`divert: ${alive ? '运行中' : '未运行'} · 端口 ${targetPort} · 模式 ${cfg.mode} · 帧 ${cfg.frame} · 历史上限 ${cfg.maxHistoryTurns}\n`);
    return st.local && !upToDate ? 1 : 0;
  }

  if (action === 'apply') {
    if (!asar) {
      process.stderr.write('没找到 app.asar（可用 ANTIGRAVITY_INSTALL 指定安装目录）\n');
      return 1;
    }
    if (antigravityRunning() && !args.force) {
      process.stderr.write('Antigravity 正在运行：先完全退出再 apply（或加 --force）\n');
      return 1;
    }
    // 当前若是纯净原版 asar（升级后）则刷新原版备份；若已含看板娘补丁则保留既有原版备份
    ensureAsarBackup(asar);
    const plan = planDivert(asar, port);
    if (!plan.ok) {
      process.stderr.write(`改写端点失败：${plan.why}\n`);
      return 1;
    }
    if (plan.changed) {
      const orig = openAsar(asar);
      const overrides = new Map([[plan.path, plan.override]]);
      const packed = packAsar(orig, overrides);
      const v = verifyPacked(orig, packed, overrides, ctx.host?.root);
      if (!v.ok) {
        process.stderr.write(`asar 自检失败，未落盘：${v.reasons.join(', ')}\n`);
        return 1;
      }
      writeAsarAtomic(asar, packed);
      try {
        writeState(ctx.dataDir, { host: hostFingerprint(ctx.host) });
      } catch {
        /* ignore */
      }
      process.stdout.write(`✓ 端点已改指 http://127.0.0.1:${port}（${plan.path}）\n`);
    } else {
      process.stdout.write('端点已指向本地（无需改写）\n');
    }
    saveDivertConfig(ctx.dataDir, { port, applied: true });
    const alive = await divertAlive(port);
    if (!alive) {
      const pid = spawnDivertDaemon();
      const ok = await waitDivert(port);
      process.stdout.write(ok ? `✓ divert 已启动（pid ${pid}）\n` : '! divert 启动失败，查看插件日志 divert.log\n');
      if (!ok) return 1;
    } else {
      process.stdout.write('✓ divert 已在运行\n');
    }
    if (!args['no-autostart']) writeDivertAutostart();
    process.stdout.write('完全退出 Antigravity 再打开生效。\n');
    return 0;
  }

  if (action === 'revert') {
    stopDivertDaemon(ctx);
    saveDivertConfig(ctx.dataDir, { applied: false });
    if (asar && fs.existsSync(asar)) {
      const r = revertDivertAsar(asar, { hostRoot: ctx.host?.root || null });
      if (!r.ok) {
        process.stderr.write(`还原 app.asar 失败：${r.note || r.why}\n`);
        return 1;
      }
      if (r.changed) {
        try {
          writeState(ctx.dataDir, { host: hostFingerprint(ctx.host) });
        } catch {
          /* ignore */
        }
        process.stdout.write(`✓ ${r.note}\n`);
      } else {
        process.stdout.write(`· ${r.note}\n`);
      }
    } else {
      process.stdout.write('· 未找到 app.asar（可能本来就未改道）\n');
    }
    removeDivertAutostart();
    process.stdout.write('✓ 已停止 divert 并移除开机自启\n重启 Antigravity 生效。\n');
    return 0;
  }

  if (action === 'start' || action === 'stop' || action === 'autostart') {
    if (action === 'start') {
      if (await divertAlive(cfg.port || 50100)) {
        process.stdout.write('divert 已在运行\n');
        return 0;
      }
      const pid = spawnDivertDaemon();
      const ok = await waitDivert(cfg.port || 50100);
      process.stdout.write(ok ? `✓ divert 已启动（pid ${pid}）\n` : '启动失败\n');
      return ok ? 0 : 1;
    }
    if (action === 'stop') {
      stopDivertDaemon(ctx);
      process.stdout.write('✓ 已停止 divert\n');
      return 0;
    }
    const onOff = String(args._[1] || 'on');
    if (onOff === 'on') {
      writeDivertAutostart();
      process.stdout.write('✓ 已写入开机自启（Startup VBS）\n');
    } else {
      removeDivertAutostart();
      process.stdout.write('✓ 已移除开机自启\n');
    }
    return 0;
  }

  process.stderr.write('用法：agy-purge divert [status|apply|revert|start|stop|autostart on|off] [--port N] [--force] [--no-autostart]\n');
  return 2;
}

/* ------------------------------------------------------------------ mascot */

function parseOnOffFlag(raw) {
  if (raw === true) return true;
  const s = String(raw ?? '').trim().toLowerCase();
  if (['on', 'true', '1', 'yes', 'show'].includes(s)) return true;
  if (['off', 'false', '0', 'no', 'hide'].includes(s)) return false;
  return null;
}

function resolveMascotPluginAssetsDir(ctx, cfg) {
  const candidates = [
    ctx.installDir ? path.join(ctx.installDir, 'assets', 'mascots') : null,
    cfg?.pluginAssetsDir || null,
    ctx.repoRoot ? path.join(ctx.repoRoot, 'assets', 'mascots') : null,
  ];
  for (const dir of candidates) {
    if (dir && fs.existsSync(dir)) return dir;
  }
  return null;
}

function cmdMascot(args) {
  const action = String(args._[0] || 'status').trim();
  const ctx = buildContext(contextOptions(args));
  const asar = ctx.host?.asar || null;
  const cfg = mascotConfig(ctx.dataDir);
  const pluginAssetsDir = resolveMascotPluginAssetsDir(ctx, cfg);
  const packOpts = {
    dataDir: ctx.dataDir,
    installDir: ctx.installDir,
    repoRoot: ctx.repoRoot,
    pluginAssetsDir,
  };

  if (action === 'status') {
    const st = asar ? statusMascotAsar(asar) : { state: 'unknown', applied: false, drifted: false, why: 'no-host-asar' };
    const packs = listMascotPacks(packOpts);
    if (args.json) {
      process.stdout.write(
        `${JSON.stringify({ asar: st, config: cfg, packs, userDir: userMascotsDir(ctx.dataDir) }, null, 2)}\n`,
      );
      return st.state === 'error' ? 1 : 0;
    }
    process.stdout.write(`asar  : ${st.state}${st.why ? ` (${st.why})` : ''}\n`);
    process.stdout.write(
      `mascot: ${cfg.applied ? (cfg.enabled ? '已启用' : '已挂钩但隐藏') : '未启用'} · 皮肤 ${cfg.packId} · 缩放 ${Math.round(cfg.scale * 100)}% · 透明度 ${Math.round(cfg.opacity * 100)}% · 静音 ${cfg.muted ? '开' : '关'} · 停靠 ${cfg.dock}\n`,
    );
    process.stdout.write(`皮肤包: 共 ${packs.length} 个（${packs.map((p) => p.id).join(', ') || '无'}）\n`);
    process.stdout.write(`自定义: ${userMascotsDir(ctx.dataDir)}\n`);
    return st.state === 'error' ? 1 : 0;
  }

  if (action === 'apply') {
    if (!asar || !fs.existsSync(asar)) {
      process.stderr.write('没找到 app.asar（可用 ANTIGRAVITY_INSTALL 指定安装目录）\n');
      return 1;
    }
    if (antigravityRunning() && !args.force) {
      process.stderr.write('Antigravity 正在运行：先完全退出再 apply（或加 --force）\n');
      return 1;
    }
    const r = applyMascotAsar(asar, {
      hostRoot: ctx.host?.root || null,
      dataDir: ctx.dataDir,
      pluginAssetsDir,
      preserveEnabled: Boolean(args._preserveEnabled),
    });
    if (!r.ok) {
      process.stderr.write(`应用看板娘失败：${r.note || r.why}\n`);
      return 1;
    }
    if (r.changed) {
      try {
        writeState(ctx.dataDir, { host: hostFingerprint(ctx.host) });
      } catch {
        /* ignore */
      }
    }
    const nextCfg = mascotConfig(ctx.dataDir);
    process.stdout.write(`${r.changed ? '✓' : '·'} ${r.note}\n`);
    process.stdout.write(`当前皮肤：${nextCfg.packId}（运行中可用 agy-purge mascot use/config 或 serve 面板热切换）\n`);
    process.stdout.write('完全退出 Antigravity 再打开生效。\n');
    return 0;
  }

  if (action === 'revert') {
    if (antigravityRunning() && !args.force) {
      process.stderr.write('Antigravity 正在运行：先完全退出再 revert（或加 --force）\n');
      return 1;
    }
    const r = revertMascotAsar(asar, { hostRoot: ctx.host?.root || null, dataDir: ctx.dataDir });
    if (!r.ok) {
      process.stderr.write(`回滚看板娘失败：${r.note || r.why}\n`);
      return 1;
    }
    if (r.changed) {
      try {
        writeState(ctx.dataDir, { host: hostFingerprint(ctx.host) });
      } catch {
        /* ignore */
      }
    }
    process.stdout.write(`${r.changed ? '✓' : '·'} ${r.note}\n`);
    process.stdout.write('重启 Antigravity 生效。\n');
    return 0;
  }

  if (action === 'list') {
    const packs = listMascotPacks(packOpts);
    if (args.json) {
      process.stdout.write(`${JSON.stringify(packs, null, 2)}\n`);
      return 0;
    }
    if (!packs.length) {
      process.stdout.write('未发现可用皮肤包。\n');
      return 0;
    }
    for (const p of packs) {
      const mark = p.id === cfg.packId ? '*' : ' ';
      const kind = p.origin === 'user' ? '自定义' : '内置';
      const tint = p.recolor && p.recolor !== 'none' ? ` · ${p.recolor}染色` : '';
      process.stdout.write(`${mark} ${p.id.padEnd(16)} ${p.name} [${kind}${tint}]${p.license ? ` (${p.license})` : ''}\n`);
    }
    return 0;
  }

  if (action === 'use') {
    const packId = String(args._[1] || '').trim();
    if (!packId) {
      process.stderr.write('用法：agy-purge mascot use <packId>\n');
      return 2;
    }
    const loaded = loadMascotPack(packId, packOpts);
    if (!loaded.ok) {
      process.stderr.write(`切换皮肤失败：${loaded.error || packId}\n`);
      return 1;
    }
    const next = saveMascotConfig(ctx.dataDir, { packId });
    process.stdout.write(`✓ 已切换皮肤：${loaded.pack.name} (${next.packId})\n`);
    process.stdout.write('运行中的 Antigravity 窗口将在约 2.5–5 秒内自动热同步。\n');
    return 0;
  }

  if (action === 'import') {
    const srcDir = String(args._[1] || '').trim();
    if (!srcDir) {
      process.stderr.write('用法：agy-purge mascot import <dir> [--id NAME] [--name LABEL] [--force]\n');
      return 2;
    }
    const r = importMascotPack(srcDir, {
      dataDir: ctx.dataDir,
      id: typeof args.id === 'string' ? args.id : null,
      name: typeof args.name === 'string' ? args.name : null,
      force: Boolean(args.force),
    });
    if (!r.ok) {
      process.stderr.write(`导入皮肤失败：${r.error}\n`);
      return 1;
    }
    process.stdout.write(`✓ 已导入皮肤：${r.name} (${r.packId}) · 共 ${r.importedCount} 张图片\n`);
    process.stdout.write(`目录：${r.destDir}\n`);
    for (const w of r.warnings || []) process.stdout.write(`! ${w}\n`);
    process.stdout.write(`切换到该皮肤：node bin/agy-purge.mjs mascot use ${r.packId}\n`);
    return 0;
  }

  if (action === 'config') {
    const patch = {};
    let hasUpdate = false;
    const validDocks = new Set(['bottom-right', 'bottom-left', 'top-right', 'top-left']);

    if (args.enabled !== undefined) {
      const v = parseOnOffFlag(args.enabled);
      if (v === null) {
        process.stderr.write('无效的 --enabled 值（支持 on/off）\n');
        return 2;
      }
      patch.enabled = v;
      hasUpdate = true;
    }
    if (args.hidden !== undefined) {
      const v = parseOnOffFlag(args.hidden);
      if (v === null) {
        process.stderr.write('无效的 --hidden 值（支持 on/off）\n');
        return 2;
      }
      patch.enabled = !v;
      hasUpdate = true;
    }
    if (args.minimized !== undefined) {
      const v = parseOnOffFlag(args.minimized);
      if (v === null) {
        process.stderr.write('无效的 --minimized 值（支持 on/off）\n');
        return 2;
      }
      patch.minimized = v;
      hasUpdate = true;
    }
    if (args.muted !== undefined) {
      const v = parseOnOffFlag(args.muted);
      if (v === null) {
        process.stderr.write('无效的 --muted 值（支持 on/off）\n');
        return 2;
      }
      patch.muted = v;
      hasUpdate = true;
    }
    if (args.scale !== undefined) {
      const n = Number(args.scale);
      if (!Number.isFinite(n)) {
        process.stderr.write('无效的 --scale 数值（范围 0.5–2.0）\n');
        return 2;
      }
      patch.scale = n;
      hasUpdate = true;
    }
    if (args.opacity !== undefined) {
      const n = Number(args.opacity);
      if (!Number.isFinite(n)) {
        process.stderr.write('无效的 --opacity 数值（范围 0.25–1.0）\n');
        return 2;
      }
      patch.opacity = n;
      hasUpdate = true;
    }
    if (args.dock !== undefined) {
      const d = String(args.dock).trim();
      if (!validDocks.has(d)) {
        process.stderr.write('无效的 --dock 位置（可选：bottom-right / bottom-left / top-right / top-left）\n');
        return 2;
      }
      patch.dock = d;
      hasUpdate = true;
    }

    const next = hasUpdate ? saveMascotConfig(ctx.dataDir, patch) : cfg;
    if (args.json) {
      process.stdout.write(`${JSON.stringify(next, null, 2)}\n`);
      return 0;
    }
    process.stdout.write(
      `${hasUpdate ? '✓ 已更新看板娘配置：' : '当前看板娘配置：'}enabled=${next.enabled} · minimized=${next.minimized} · scale=${next.scale} · opacity=${next.opacity} · muted=${next.muted} · dock=${next.dock}\n`,
    );
    return 0;
  }

  process.stderr.write(
    '用法：agy-purge mascot [status|apply|revert|list|use <id>|import <dir>|config [--enabled on|off] [--scale N] [--opacity N] [--muted on|off] [--hidden on|off] [--dock POS]]\n',
  );
  return 2;
}

/* ------------------------------------------------------------------ freeze */

function forceWritable(file) {
  try {
    if (process.platform === 'win32') spawnSync('attrib', ['-R', file], { windowsHide: true, timeout: 5000 });
    else fs.chmodSync(file, 0o644);
  } catch {
    /* ignore */
  }
}

async function cmdFreeze(args, on) {
  const ctx = buildContext(contextOptions(args));
  const notes = [];
  // 1) app_storage.json 的 autoCheckForUpdates（新版宿主读这个）
  const store = path.join(userDataDir(), 'app_storage.json');
  try {
    if (fs.existsSync(store)) {
      const data = JSON.parse(fs.readFileSync(store, 'utf8'));
      data.autoCheckForUpdates = on ? 'false' : 'true';
      fs.writeFileSync(store, JSON.stringify(data, null, 2), 'utf8');
      notes.push(`app_storage.autoCheckForUpdates=${data.autoCheckForUpdates}`);
    }
  } catch {
    notes.push('app_storage 写入失败');
  }
  // 2) resources/app-update.yml（更底层的更新源）
  const yml = ctx.host?.root ? path.join(ctx.host.root, 'resources', 'app-update.yml') : null;
  const bak = yml ? `${yml}.agypurge.bak` : null;
  try {
    if (yml && fs.existsSync(yml)) {
      forceWritable(yml);
      if (on) {
        const cur = fs.readFileSync(yml, 'utf8');
        const curFrozen = /^url:\s*http:\/\/127\.0\.0\.1:1/m.test(cur);
        // 未冻结的当前文件即宿主原件（升级后）：刷新备份，避免 revert 还原上一版本
        if (!fs.existsSync(bak) || !curFrozen) fs.copyFileSync(yml, bak);
        const text = cur.replace(/^url:\s*.*$/m, 'url: http://127.0.0.1:1');
        fs.writeFileSync(yml, text, 'utf8');
        notes.push('app-update.yml → 127.0.0.1:1');
      } else if (fs.existsSync(bak)) {
        fs.copyFileSync(bak, yml);
        fs.rmSync(bak, { force: true });
        notes.push('app-update.yml 已还原');
      } else {
        const text = fs.readFileSync(yml, 'utf8').replace(/^url:\s*.*$/m, 'url: https://antigravity-hub-auto-updater-974169037036.us-central1.run.app/manifest/');
        fs.writeFileSync(yml, text, 'utf8');
        notes.push('app-update.yml 已恢复默认');
      }
    }
  } catch {
    notes.push('app-update.yml 处理失败');
  }
  process.stdout.write(`${on ? '冻结自动更新' : '解冻自动更新'}：\n${notes.map((n) => `  · ${n}`).join('\n') || '  · 无可改项'}\n`);
  return 0;
}

/* ------------------------------------------------------------------ reanchor */

function cmdReanchor(args) {
  const ctx = buildContext(contextOptions(args));
  const cfg = divertConfig(ctx.dataDir);
  const r = ensureAnchors(ctx, { port: cfg.port || 50100, force: Boolean(args.force) });
  process.stdout.write(`宿主 ${ctx.host?.root || '?'} · 版本 ${r.version || '未知'}\n`);
  for (const n of r.notes || []) process.stdout.write(`  · ${n}\n`);
  process.stdout.write(r.ok ? (r.changed ? '✓ 宿主补丁已重锚（重启 Antigravity 生效）\n' : '· 无需重锚\n') : '! 重锚未完成（见上面 notes）\n');
  return r.ok ? 0 : 1;
}

/* ------------------------------------------------------------------ main */

async function main() {
  const argv = process.argv.slice(2);
  const first = argv[0];
  const isCommand = first && !first.startsWith('-');
  const command = isCommand ? first : 'status';
  const args = parseArgs(isCommand ? argv.slice(1) : argv);

  switch (command) {
    case 'help':
    case '--help':
    case '-h':
      process.stdout.write(HELP);
      return 0;
    case 'version':
    case '--version':
    case '-v': {
      const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
      process.stdout.write(`agy-purge ${pkg.version} · node ${process.version} · ${os.platform()} ${os.arch()}\n`);
      return 0;
    }
    case 'status':
      return cmdStatus(args);
    case 'install':
    case 'apply':
      return cmdInstall(args, { label: command });
    case 'revert':
    case 'restore':
      return cmdRevert(args);
    case 'uninstall':
      return cmdUninstall(args);
    case 'repair':
      return cmdRepair(args);
    case 'prompt':
      return cmdPrompt(args);
    case 'doctor':
    case 'check':
      return cmdDoctor(args);
    case 'serve':
    case 'ui':
      return cmdServe(args);
    case 'handoff':
      return cmdHandoff(args);
    case 'sonar':
      return cmdSonar(args);
    case 'divert':
      return cmdDivert(args);
    case 'mascot':
      return cmdMascot(args);
    case 'freeze':
      return cmdFreeze(args, true);
    case 'unfreeze':
      return cmdFreeze(args, false);
    case 'reanchor':
      return cmdReanchor(args);
    case 'test-hook':
      return cmdTestHook(args);
    case 'hooks-preview':
      return cmdHooksPreview(args);
    default:
      process.stderr.write(`未知命令：${command}\n\n${HELP}`);
      return 2;
  }
}

main()
  .then((code) => {
    process.exitCode = typeof code === 'number' ? code : 0;
  })
  .catch((error) => {
    process.stderr.write(`agy-purge 出错：${error?.stack || error}\n`);
    process.exitCode = 1;
  });
