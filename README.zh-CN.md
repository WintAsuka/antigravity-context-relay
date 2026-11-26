# Antigravity Auto Handoff

[English README](README.md)

面向 **Google Antigravity**（桌面端为主，兼容 CLI）的**纯本地、零外部依赖**上下文监控、动态自动交接、多模板管理与历史切片检索插件。

与其被动等到 Antigravity 原生自动压缩（checkpoint）导致早期决策与约束“失忆”，Auto Handoff 在侧边栏实时展示精确上下文用量，在任务途中或回合收尾抢在原生压缩前暂停并提炼高保真结构化大总结（完整保留初代目标、用户硬约束、最后输入原文、规划大纲与参考文献），自动创建继承原标题、模型、项目、权限与模板偏好的续接新对话（`<原标题> (续1)`）。

## 核心特点

- **彻底独立、零依赖**：纯 Node.js ESM 实现（不依赖 Python 或任何第三方 npm 包）。在 Node 22.5+ 上直接使用内置 `node:sqlite` 解析会话数据库；在老版本或缺少 `.db` 时自动降级到 `transcript.jsonl` 估算，真正跨平台可用。
- **实时上下文监控面板**：侧边栏完整提供 100 格 1% 用量点阵、14 项分类 token 明细、Checkpoints 状态、当前上下文文件列表与 CLI 格式 `Copy as text` 导出，同时叠加交接水位进度条、交接链胶囊条与一键 `/handoff` 按钮。
- **零滞后任务途中 + 回合收尾双保险触发**：
  - **尾部实时增量计数**：[lib/context-report.mjs](lib/context-report.mjs) 在最新 `gen_metadata` 快照之外继续累加 `steps` 表中刚完成的 `PLANNER_RESPONSE` 与工具输出结果，消除 1 轮延迟。
  - **`PreInvocation` + `Stop` 双钩子**：任务途中每次工具刚跑完即可立即暂停交接；当模型最后一次纯文本回复推过阈值时，由 `Stop` 钩子当场拉起交接，不用等用户再发下一条消息。
- **可自定义动态阈值**：支持按请求预算比例（默认 `75%`）、按窗口上限比例、固定 Token 上限与单模型覆盖，支持“检测到原生压缩时立即兜底交接”，并提供 `continue`（自动交接）与 `remind_only`（仅提醒）两种模式。
- **多模板预设库 + 会话链模板继承**：
  - 内置 **4 套场景预设**：
    - **通用全能版（默认）**：多代锚定传承、用户硬约束、最后一次输入完整转载、规划大纲、代码落点、Dead Ends 与参考文献。
    - **工程研发严密版**：强化仓库/分支现状、接口契约、验证命令原始输出与报错栈。
    - **调研与文档写作版**：强化核心研究问题、章节大纲进度、已核实出处 URL 与可信度缺口。
    - **创意写作与剧情版**：去除工程噪音，强化人设红线、人物关系、伏笔信物与最新停顿现场。
  - 支持在侧边栏「总结模板」页复制、创建、编辑与删除多套自定义模板，持久化保存在 `~/.gemini/auto-handoff/prompts/`（插件升级不覆盖，自动兼容迁移旧 `custom.md`）。
  - **按链继承**：为某个对话指定模板（或在聊天里使用 `/handoff <模板名>`）后，后续自动或手动创建的 `(续1)`、`(续2)`… 默认沿用同一套模板。
- **持久化历史链账本 + 跨代检索切片 MCP + 防读全文护栏**：
  - 将多代交接谱系持久化写入 `~/.gemini/auto-handoff/chains.json`，多次迭代与插件升级后仍可完整追溯任意旧对话链接。
  - `PreToolUse` 钩子自动拦截针对 `transcript.jsonl` / `transcript_full.jsonl` 的无限制整文件读取。
  - 内置 MCP 工具 `handoff_list_chain`、`handoff_search_chain`、`handoff_search`、`handoff_slice`（并在侧边栏提供可视化历史链与切片测试器），配合 `rules/AGENTS.md` 中的主动检索触发规则，让模型知道何时该去回查历史而不凭空猜测。

## 推荐搭配

- **桌面端**：**Context Mode**（从源头截断大输出） + **Auto Handoff**（实时监控水位 + 抢在原生压缩失忆前跨会话交接）。
- **CLI 端（`agy`）**：调整好阈值后可与 **billion-context**（`bili antigravity`）搭配，先做会话内增量压缩，压久变杂后再跨会话交接。

## 安装

```bash
git clone https://github.com/WintAsuka/antigravity-auto-handoff.git
cd antigravity-auto-handoff

# 复制安装到 ~/.gemini/config/plugins/auto-handoff（桌面端推荐；自动保留已有 config.json 与用户模板）
node scripts/install.mjs
```

> [!NOTE]
> Windows 下 Antigravity 桌面端的插件扫描器可能会跳过 `--link` 创建的目录联接（Junction），桌面端部署请使用默认的复制安装模式（`node scripts/install.mjs`）。

重启 Antigravity 桌面端，在 Customizations 中开启 **Auto Handoff**，即可在右侧面板打开 **Auto Handoff**。

## 运行测试

```bash
node tests/run-tests.mjs
```

## 致谢与来源声明

- 本项目的会话数据库 protobuf 解析与上下文监控面板前端布局（[lib/context-report.mjs](lib/context-report.mjs)、[sidecars/handoff/main.mjs](sidecars/handoff/main.mjs)、[sidecars/handoff/index.html](sidecars/handoff/index.html)）基于 **Dimitrios Ioannidis** 开源的 **[antigravity-desktop-context](https://github.com/dimitr-io/antigravity-desktop-context)**（MIT License）移植为纯 Node.js 并做扩展，已保留原作者 MIT 版权声明。

## 开源协议

[MIT](LICENSE)
