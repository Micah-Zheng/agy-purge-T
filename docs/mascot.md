# 桌面看板娘（Mascot）

> 在 Antigravity 客户端主窗口内挂载可拖拽、可互动、可热切换多皮肤的轻量悬浮看板娘。零 npm 依赖，与 `divert` 共享 `app.asar` 备份与自愈重锚，默认**不强制启用**，完全可选。

## 架构概览

1. **宿主挂载**：向 Antigravity `resources/app.asar` 的 `/dist/ipcHandlers.js` 注册单条只读/配置白名单通道 `agy-purge:mascot`，向 `/dist/preload.js` 注入极简 Shadow DOM 浮层脚本。
2. **严格沙箱与防污染**：
   - Preload 运行在 `contextIsolation: true, nodeIntegration: false` 沙箱内，仅使用 `ipcRenderer` 与浏览器 DOM API，不访问文件系统、不含 `eval` / `new Function`、不发起外部网络请求。
   - 仅挂载在本地回环（`127.0.0.1` / `localhost` / `::1`）的 Antigravity Hub 主帧，自动跳过 SSH 远程后端、iframe、DevTools 与内嵌浏览器洞（`data-browser-hole` 兼容三层 `WebContentsView`）。
   - **默认静默（Fail-Closed）**：`mascot.json` 缺失、损坏、`applied !== true` 或 `enabled !== true` 时自动静默不渲染。
3. **外部多态皮肤包**：图片存放在插件目录或用户数据目录，不打进 `app.asar`，热切皮肤、调缩放与导入新角色无需重写 `app.asar` 或重启客户端。

---

## 快速启用与常用命令

> 与其余命令一致，在仓库目录内使用 `node bin/agy-purge.mjs ...`。

```bash
# 1. 退出 Antigravity 进程后启用看板娘（或安装时顺带开启）
node bin/agy-purge.mjs mascot apply
# 等价：node bin/agy-purge.mjs install --mascot

# 2. 查看挂载状态与当前配置
node bin/agy-purge.mjs mascot status
node bin/agy-purge.mjs mascot status --json

# 3. 列出并热切换皮肤（运行中窗口约 2.5–5 秒自动热同步，无需重启）
node bin/agy-purge.mjs mascot list
node bin/agy-purge.mjs mascot use whale-gemini   # Gemini 星辉蓝紫粉染色鲸鱼娘
node bin/agy-purge.mjs mascot use hajimi         # 哈基米 · 曼波胖橘猫
node bin/agy-purge.mjs mascot use doro
node bin/agy-purge.mjs mascot use whale

# 4. 调整显示参数
node bin/agy-purge.mjs mascot config --scale 1.15 --opacity 0.95 --dock bottom-right
node bin/agy-purge.mjs mascot config --muted on
node bin/agy-purge.mjs mascot config --hidden on      # 暂时隐藏
node bin/agy-purge.mjs mascot config --enabled on     # 重新显示

# 5. 从本地图片目录导入自定义角色（如 Doro 表情包或任意角色图集）
node bin/agy-purge.mjs mascot import ./my-doro --id my-doro --name "我的 Doro"
node bin/agy-purge.mjs mascot use my-doro

# 6. 彻底撤销 app.asar 挂钩（完全退出 Antigravity 后执行）
node bin/agy-purge.mjs mascot revert
```

也可以运行 `node bin/agy-purge.mjs serve` 打开本地回环面板，在「看板娘」卡片中**实时预览**（含 Gemini 选择性染色画布渲染）并一键切换皮肤、开关显示/静音、调整缩放、透明度与停靠角落。

---

## 内置皮肤与开源署名

| ID | 名称 | 资源形态与特效 | 许可与来源 |
| --- | --- | --- | --- |
| `whale`（默认） | 鲸鱼娘 | 12 态高清无损 `.webp`（约 1.68 MB） | MIT · 源自 [Sutera-Diffusus/dsh-whale-musume](https://github.com/Sutera-Diffusus/dsh-whale-musume)（完整版权声明见仓库根目录 [NOTICE.md](../NOTICE.md)） |
| `whale-gemini` | 鲸鱼娘 · Gemini | 0 KB 额外图像 · 通过 `basePack: "whale"` 复用 12 态并在渲染端做选择性蓝系染色（Gemini 蓝 → 紫 → 玫红，完整保留肤色/白蕾丝/金边）+ 星辉 `✦` 光环与专属台词 | MIT · 复用 `whale` 图源 + 本仓库染色引擎 |
| `hajimi` | 哈基米 | 12 态原创矢量 `.svg`（约 67 KB）· 曼波胖橘猫（蜂蜜水、小鱼干、炸毛飞机耳哈气、护目镜扳手、提后颈彩蛋）+ 音符 `♪` 光环 | MIT · 本仓库原创矢量立绘 |
| `doro` | Doro | 12 态轻量原创矢量 `.svg`（约 37 KB）+ 樱花 `✿` 光环 | MIT · 本仓库原创矢量立绘，可直接作为自定义 Doro 图集模板 |

---

## 自定义皮肤包与热导入

### 方式一：一键智能导入（推荐）

将任意包含 `.webp` / `.png` / `.gif` / `.svg` / `.jpg` 图片的目录交给 `import` 命令：

```bash
node bin/agy-purge.mjs mascot import "D:\pics\doro" --id doro-custom --name "桃乐丝"
```

导入器会自动根据文件名关键词（如 `idle`、`think`、`run`、`tool`、`done`/`success`、`alert`/`error`、`head`/`摸头`、`belly`/`戳`、`drag`、`coffee`、`sleep`、`greet`）匹配 12 种状态；若目录里只有一张图，会自动作为 `idle` 并供其余状态回退使用。

### 方式二：手工放置皮肤目录

将皮肤目录放到 `<plugin_data>/agy-purge/mascots/<packId>/`（同名 `<packId>` 会覆盖内置皮肤），结构如下：

```text
<packId>/
├── manifest.json
├── idle.webp
├── thinking.webp
└── ...
```

支持的 12 个状态键：`greet`、`idle`、`thinking`、`running`、`tool`、`success`、`alert`、`petHead`、`petBelly`、`drag`、`coffee`、`sleep`。缺失状态会自动按回退链降级（例如 `thinking` → `running` → `idle`）。

### 方式三：零图复制派生换色皮肤（`basePack` + `recolor`）

在 `<plugin_data>/agy-purge/mascots/<newId>/manifest.json` 中仅写清单，即可复用任意已有皮肤（如 `whale`）的全部状态并叠加选择性蓝系染色与主题光环：

```json
{
  "id": "whale-sakura",
  "name": "鲸鱼娘 · 樱吹雪",
  "basePack": "whale",
  "recolor": "sakura",
  "theme": {
    "accent": "#FF7BAC",
    "glow": "rgba(255, 123, 172, 0.44)",
    "aura": "sakura"
  }
}
```

- 可选 `recolor` 预设：`none`（默认）、`gemini`（星辉蓝紫玫红）、`sakura`（樱花粉）、`cyber`（霓虹青紫）、`gold`（鎏金）。选择性染色仅重绘蓝/青蓝系像素，自动保护肤色、纯白蕾丝与透明通道。
- 可选 `theme.aura` 环境光环：`none`、`gemini`（`✦` 星芒）、`music`（`♪` 音符）、`sakura`（`✿` 花瓣）。
- 派生包也可在 `states` 中只覆写个别状态图片，其余状态自动继承自 `basePack`（内置循环继承保护，最大深度 3）。

### 安全与体积护栏

- `packId` 仅允许 `^[a-zA-Z0-9_-]{1,48}$`，manifest 内图片路径严格限制在皮肤目录内部（拦截 `..` 与绝对路径穿越）。
- 单张图片上限 **2 MB**，单个皮肤包总大小上限 **8 MB**；超限文件会被跳过并附带告警。

---

## 窗口交互与状态联动

- **左键拖拽**：按住看板娘拖动至窗口任意位置，松手自动吸附并记住偏移；窗口缩小时自动夹紧回可视区域内。
- **双区互动与双击投喂**：单击上半身触发「摸头（`petHead`）」台词与漂浮粒子，单击下半身触发「戳肚子（`petBelly`）」台词，**双击看板娘**即可投喂小憩（`coffee` 态，例如鲸鱼娘喝咖啡、哈基米喝蜂蜜水）。
- **主题光环与菜单色点**：每个皮肤自带主题色、阴影光晕与专属环境粒子（`✦` / `♪` / `✿`）；右键菜单 / 齿轮按钮带皮肤色点标识，并可一键「投喂小憩」、切换皮肤、隐藏气泡（静音）、调节缩放/透明度、最小化为角落 38px 状态徽章或隐藏看板娘。
- **工作态联动**：结合界面运行状态与 `plugin_data/agy-purge/log/events.jsonl` 最近事件（仅尾读 4 KB，不修改任何 hook 契约）实时呈现思考、执行、工具调用、完成/急救提醒、小憩与休眠状态。

---

## 协同、升级自愈与回滚

- **与 `divert` 无损共存**：`divert` 与 `mascot` 共享同一份纯净原版备份 `resources/app.asar.agypurge-asar.bak`，不会互相覆盖备份；先撤其一时以精确外科方式还原对应模块，两者全部撤回后自动清理 `.bak`。
- **宿主升级自动重锚**：Antigravity 小版本升级覆盖 `app.asar` 后，运行 `node bin/agy-purge.mjs reanchor`（或 `divert` 守护进程定时重锚）会自动重打看板娘挂钩；仅启用看板娘而显式关闭 `divert` 时，`reanchor` 只重锚看板娘，不会误开 `divert` / `sonar` / `freeze`。
- **卸载保护用户皮肤**：`node bin/agy-purge.mjs uninstall` 默认保留 `<plugin_data>/agy-purge/mascots/` 下的自定义皮肤；仅当显式传入 `--purge-mascots` 时一并清理。若 `app.asar` 仍带挂钩，卸载后会静默不渲染并提示退出宿主后运行 `agy-purge mascot revert` 彻底还原。
- **体检项**：`node bin/agy-purge.mjs doctor` 包含独立的 `mascot` 检查项，未启用时静默通过，启用后校验 `app.asar` 指纹漂移与当前皮肤包可读性。
