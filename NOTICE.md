# NOTICE

## 上游与方法论来源

`agy-purge` 的产品形态与方法论来自：

- **YuJunZhiXue/dsh-purge** — <https://github.com/YuJunZhiXue/dsh-purge>（MIT）
  - 镜像：<https://github.com/mmparko/dsh-purge>

借鉴的部分：

1. 「宿主层 / 模型层要分开处理」这个诊断框架；
2. 覆盖提示词（`prompt-inject.md`）的优先级与按模型换稿的做法；
3. 补丁项的状态机（applied / pending / drift / conflict / skipped）与 `*.bak` 一次性备份语义；
4. 命令行词汇：`apply` / `revert` / `uninstall` / `doctor`。

**没有**借鉴或复制：任何代码文件、宿主补丁逻辑、二进制修改方式、红队数据表结构。`agy-purge` 的目标宿主是 Google Antigravity，实现完全基于 Antigravity 的 `plugin.json` + `hooks.json` 扩展点，与本项目无关的第三方代码未包含在内。

## 本项目

- 作者：machine-gun-tt
- 许可：MIT（见 LICENSE）
- 仓库：<https://github.com/machine-gun-tt/agy-purge-T>

## 看板娘素材署名

内置皮肤包 `assets/mascots/whale/` 中的 12 张透明背景 `.webp` 状态立绘取材自以下 MIT 开源项目：

- **Sutera-Diffusus/dsh-whale-musume** — <https://github.com/Sutera-Diffusus/dsh-whale-musume>（MIT License，提交 `ab40261107d4d1701aeec02a96f27ddfa20c5533`）
  - 版权声明：`Copyright (c) 2026 Sutera-Diffusus`

内置皮肤包 `assets/mascots/whale-gemini/` 通过 `basePack: "whale"` 复用上述素材并在运行时执行选择性蓝通道 Gemini 配色染色，同样遵循 MIT 协议并保留上述版权声明。

内置皮肤包 `assets/mascots/doro/` 与 `assets/mascots/hajimi/` 中的矢量 `.svg` 形象为本项目按 MIT 协议原创绘制。

## 名称归属

`Antigravity`、`Gemini` 为 Google LLC 的商标；`DeepSeek Harness` 为对应权利人的产品名称。本项目与上述公司无隶属、赞助或背书关系。

## 二次开发要求

保留本文件与 README 的「署名」章节，并在你的衍生物里明确写出上游：

> Based on agy-purge (https://github.com/machine-gun-tt/agy-purge-T), whose methodology derives from dsh-purge (https://github.com/YuJunZhiXue/dsh-purge).
