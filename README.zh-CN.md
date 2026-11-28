# Antigravity Context Relay

[English README](README.md)

面向 **Google Antigravity**（桌面端、`antigravity-ide` 与 CLI `antigravity-cli`）的**纯本地、零外部依赖**上下文监控、动态自动交接、多模板管理与历史切片检索插件。

**设立目标**：全面提升 Antigravity 在**长程复杂任务托管**中的稳定性与可控性。把容易在单会话内被原生强制压缩摧毁的跨阶段长任务（累计 **2M–3M+ tokens** 的任务链），拆解为可预览、可接力、不丢约束的干净会话链（`<原标题> (续1)` → `(续2)` → …），让挂机跑长任务时既能“放手去干别的”，又不用担心中途失忆脱轨。

## 界面预览

<table>
  <tr>
    <th align="center">上下文监控与双水位进度条</th>
    <th align="center">交接链谱系与 FTS5 历史检索</th>
  </tr>
  <tr>
    <td align="center"><img src="assets/screenshot-monitor.png" alt="Context Relay 上下文监控侧边栏" width="380"></td>
    <td align="center"><img src="assets/screenshot-history.png" alt="Context Relay 历史链与 FTS5 检索侧边栏" width="380"></td>
  </tr>
</table>

## 为什么用 Context Relay（与原生压缩对比）

| 对比维度 | Antigravity 原生自动压缩 | Antigravity Context Relay |
|---|---|---|
| **总结触发线自由度** | 客户端内部按模型档位写死上限（常见 128K / 256K / 512K），且很多情况下会忽略自定义阈值覆盖。 | **触发区间完全由你掌控**：侧边栏可视化调节**软提醒 → 硬接管**双水位区间（如 `80% – 90%`）或单点阈值，支持请求预算比例、原生窗口比例、固定 Token 区间及单模型覆写（`modelOverrides`），并支持 `continue` / `remind_only` 模式。 |
| **总结提示词自由度** | 固定内置模板不可修改（部分模型甚至由小模型代总结，或在末尾注入“不准重读文件 / 不准跑 `git diff`”的规则，诱发后续幻觉）。 | **高自由度多模板管理**：内置 5 套场景预设（含 `codex-seamless` 极速无感续跑版）+ 无限自定义模板库，支持面板编辑、`/handoff <模板>` 切换以及整条 `(续N)` 会话链自动继承，强制保留初代根目标、硬约束与最后用户输入原话。 |
| **历史记录保护** | 压缩后直接用散文覆盖旧对话视野，没有原生跨压缩检索工具；连续压缩多次会产生 `summary(summary)` 漂移，早先阶段彻底失联。 | **原始记录零篡改 + 全链无损回查**：多代谱系持久化存于 `~/.gemini/context-relay/chains.json`，配合 `PreToolUse` 防爆护栏与 5 个 MCP 时间线/检索/切片工具，可随时精准回查任意祖代记录的原始行切片。 |
| **缓存与注意力保护** | 在同一会话中途原地改写前文前缀，当场击穿 Prefix Cache（`cache_read_tokens` 归零重算），失忆后又容易触发大量重复读文件并二度撞线。 | **前文前缀只增不改**：单代会话生命周期内稳定命中 Prefix Cache，在黄金水位主动带着精确文件/行号地图干净换代，避免因突然失忆引发的“盲目重读文件 + 重复炸缓存”死循环（搭配 Context Mode 效果更佳）。 |
| **长程任务托管接力** | 黑盒突然触发且默认不展示摘要，长任务容易因丢失约束、卡死或偏离目标而脱轨。 | **任务途中（`PreInvocation`）+ 回合收尾（`Stop`）双钩子精准拉起**：自动生成结构化交接包、创建继承原标题/模型/项目/权限的 `(续N)` 新会话并立即投递首条续跑指令，持续推进长程任务链。 |

## 核心特点

- **彻底独立、零依赖**：纯 Node.js ESM 实现（不依赖 Python 或任何第三方 npm 包）。在 Node 22.5+ 上直接使用内置 `node:sqlite` 解析会话数据库；在老版本或缺少 `.db` 时自动降级到 `transcript.jsonl` 估算，真正跨平台可用。
- **中英双语彻底隔离与一键切换**：
  - 仓库默认使用纯英文（`"language": "en"`），将中英两套静态宿主清单（`locales/en/` 与 `locales/zh/`）、内置总结模板（`prompts/` 与 `prompts/zh/`）、侧边栏界面语言包（`sidecars/handoff/locales/{en,zh}.json`）、Hook 提示词、MCP 紧凑输出及续接命名规则（英文 `(Part 2)` → `(Part 3)` vs 中文 `(续1)` → `(续2)`）彻底隔离、互不混杂。
  - 可在侧边栏顶栏点击 `ZH` / `EN` 按钮随时一键切换（自动写回 `~/.gemini/context-relay/config.json` 并同步 `plugin.json`、`rules/AGENTS.md` 与 `skills/handoff/SKILL.md`），或安装时直接指定 `--lang zh`；跨语言续接时自动在 `(Part N)` 与 `(续N)` 之间平滑换算编号。
- **用户状态目录解耦、旧版无损迁移与多宿主兼容**：用户配置（`~/.gemini/context-relay/config.json`）、运行状态（`~/.gemini/context-relay/state.json`）、历史链账本、档案、自定义模板、FTS5 索引与模型目录均独立存放于插件目录之外，升级/覆盖安装插件不会丢失任何个人设置与状态；首次读取或安装时会自动无损迁移旧版 `~/.gemini/auto-handoff/` 数据。会话与日志探测兼容 `antigravity`（桌面端）、`antigravity-cli` 与 `antigravity-ide`。
- **实时上下文监控与遥测/配额面板**：侧边栏完整提供 100 格 1% 用量点阵、14 项分类 token 明细、Checkpoints 状态、当前上下文文件列表与 CLI 格式 `Copy as text` 导出，同时叠加交接水位进度条、2×2 **遥测与配额卡片**（12 轮前缀缓存命中率趋势条与 `cache_read / (uncached + cache_creation + cache_read)` 口径悬浮卡、最新 + 全会话均值 TPS/首字延迟与 5 分钟经验热窗倒计时估算、模型剩余配额与重置倒计时、公开 API 等效费用与缓存省钱估算）、交接链胶囊条与一键 `/handoff` 按钮。
- **热接力谱系指标**：每次交接自动记录 `seedTokens`、`modelInherited` 与 `cacheWarmAtHandoff` 至 `~/.gemini/context-relay/chains.json`，模型回退时输出 `cacheWarning`，并在「历史链」面板展示引导词大小、热接力或模型回退冷启动徽章。
- **零滞后任务途中 + 回合收尾双保险触发**：
  - **尾部实时增量计数**：[lib/context-report.mjs](lib/context-report.mjs) 在最新 `gen_metadata` 快照之外继续累加 `steps` 表中刚完成的 `PLANNER_RESPONSE` 与工具输出结果，消除 1 轮延迟。
  - **`PreInvocation` + `Stop` 双钩子**：任务途中每次工具刚跑完即可立即暂停交接；当模型最后一次纯文本回复推过阈值时，由 `Stop` 钩子当场拉起交接，不用等用户再发下一条消息。
- **可自定义软提醒 + 硬接管双水位区间**：支持按请求预算比例（默认 `80% – 90%`）、按窗口上限比例、固定 Token 区间（默认 `160k – 200k`）与单模型覆写（`modelOverrides` 同时兼容单数字与 `{ soft, hard }` 对象）。进入软区间时在 `PreInvocation` 注入一次自主择机提醒（不打断正在收尾的原子步骤，也支持设为与硬线相等退回单点）；跨过硬线或检测到原生压缩时立即由 `PreInvocation` + `Stop` 双钩子强制接管，并支持 `continue`（自动交接）与 `remind_only`（仅提醒）两种模式。
- **多模板预设库 + 会话链模板继承**：
  - 内置 **5 套场景预设**：
    - **通用全能版（默认）**：多代锚定传承、用户硬约束、最后一次输入完整转载、规划大纲、代码落点、Dead Ends 与参考文献。
    - **工程研发严密版**：强化仓库/分支现状、接口契约、验证命令原始输出与报错栈。
    - **调研与文档写作版**：强化核心研究问题、章节大纲进度、已核实出处 URL 与可信度缺口。
    - **创意写作与剧情版**：去除工程噪音，强化人设红线、人物关系、伏笔信物与最新停顿现场。
    - **极速无感续跑版（`codex-seamless`）**：约 400–1,000 字 Codex 风格精炼工作记忆卡片（无需手写长段 `<!-- EPISODE_DIGEST -->`、附防重读精确路径/符号/行号锚点），配合 `seamlessMode` 实现隐式无感续跑且保留 `(续N)` / `(Part N)` 标题后缀。
  - 支持在侧边栏「总结模板」页复制、创建、编辑与删除多套自定义模板，持久化保存在 `~/.gemini/context-relay/prompts/`（插件升级不覆盖，自动兼容迁移旧 `custom.md`）。
  - **按链继承**：为某个对话指定模板（或在聊天里使用 `/handoff <模板名>`）后，后续自动或手动创建的 `(续1)`、`(续2)`…（英文模式下为 `(Part 2)`、`(Part 3)`…）默认沿用同一套模板。
- **持久化历史链账本 + 跨代检索切片 MCP + 防读全文护栏**：
  - 将多代交接谱系持久化写入 `~/.gemini/context-relay/chains.json`，多次迭代与插件升级后仍可完整追溯任意旧对话链接。
  - `PreToolUse` 钩子自动拦截针对 `transcript.jsonl` / `transcript_full.jsonl` 的无限制整文件读取。
  - 内置 5 个 MCP 工具 `handoff_timeline`、`handoff_list_chain`、`handoff_search_chain`、`handoff_search`、`handoff_slice`（并在侧边栏提供可视化历史链与切片测试器），配合 `rules/AGENTS.md` 中的主动检索触发规则，让模型知道何时该去回查历史而不凭空猜测。

## 推荐搭配

- **桌面端**：**Context Mode**（从源头截断大输出） + **Context Relay**（实时监控水位 + 抢在原生压缩失忆前跨会话交接）。
- **CLI 端（`agy`）**：调整好阈值后可与 **billion-context**（`bili antigravity`）搭配，先做会话内增量压缩，压久变杂后再跨会话交接。

## 安装

### 一键 CLI 安装（`agy`）

```bash
agy plugin install https://github.com/WintAsuka/antigravity-context-relay
```

### 源码安装（中文版 / 桌面端推荐）

```bash
git clone https://github.com/WintAsuka/antigravity-context-relay.git
cd antigravity-context-relay

# 安装中文版到 ~/.gemini/config/plugins/context-relay（桌面端推荐；自动从 ~/.gemini/auto-handoff/ 无损迁移并保留配置、状态与用户模板）
node scripts/install.mjs --lang zh

# 或使用默认纯英文安装
node scripts/install.mjs
```

> [!NOTE]
> Windows 下 Antigravity 桌面端的插件扫描器可能会跳过 `--link` 创建的目录联接（Junction），桌面端部署请使用默认的复制安装模式（`node scripts/install.mjs --lang zh`）。

重启 Antigravity 桌面端，在 Customizations 中开启 **Context Relay**，即可在右侧面板打开 **Context Relay**。

## 核心配置（`~/.gemini/context-relay/config.json`）

用户配置独立持久化于 `~/.gemini/context-relay/config.json`，会话触发状态存于 `~/.gemini/context-relay/state.json`（已有 `~/.gemini/auto-handoff/` 数据会自动无损迁移；仓库/插件目录中的 `config.json` 仅作默认初始模板与旧版兜底）。所有参数均可直接在侧边栏「交接设置」中可视化调节，或直接编辑 `~/.gemini/context-relay/config.json`：

| 配置项 | 默认值 | 说明 |
|---|---|---|
| `language` | `"en"` | `"en"`（纯英界面/提示词/`(Part N)` 命名）或 `"zh"`（中文界面/提示词/`(续N)` 命名）；安装时传 `--lang zh` 可自动设为 `"zh"` |
| `mode` | `"continue"` | `"continue"`（自动创建续接对话）或 `"remind_only"`（仅提示） |
| `thresholdMode` | `"budget_ratio"` | `"budget_ratio"`、`"limit_ratio"` 或 `"fixed"` |
| `softBudgetRatio` | `0.8` | 软提醒比例（`0.1` – `1.0`，`<= budgetRatio`）；设为与 `budgetRatio` 相等即退回单点触发 |
| `budgetRatio` | `0.9` | 硬接管比例（`0.1` – `1.0`） |
| `fixedSoftThresholdTokens` | `160000` | `thresholdMode` 为 `"fixed"` 时的软提醒 Token 阈值 |
| `fixedThresholdTokens` | `200000` | `thresholdMode` 为 `"fixed"` 时的硬接管 Token 阈值 |
| `fallbackThresholdTokens` | `200000` | 无法解析请求预算或窗口上限时的兜底阈值 |
| `minThresholdTokens` | `80000` | 按比例计算阈值时的最低保护下限 |
| `retriggerDeltaTokens` | `30000` | 同一会话内再次触发硬接管前的冷却增量 |
| `handoffOnCompacted` | `true` | 检测到原生压缩（`compacted=true`）时立即触发交接 |
| `seamlessMode` | `false` | Codex 风格无感续跑模式：全局为默认版时自动选用 `codex-seamless`、隐藏显式交接框防止复述/重读，并保留 `(续N)` / `(Part N)` 标题 |
| `autoArchivePrevious` | `false` | 仅在续接对话创建与历史链入库成功后，自动调用 `UpdateConversation` 归档上一代旧对话 |
| `subagentMode` | `"codex_relay"` | 子代理（subagent）上下文策略：`"codex_relay"`（默认推荐：触发时走 Codex 扁平接力并记入独立子代理序列，由父会话派兄弟子代理续跑，绝不污染主列表）、`"skip"`（跳过检测）或 `"standard"`（跟随主会话标准流程） |
| `skipSubagents` | `false` | 兼容旧版开关，始终与 `subagentMode === "skip"` 保持同步 |
| `modelOverrides` | `{}` | 按模型名/ID 覆写阈值，支持单数字或 `{ "soft": N, "hard": M }` 对象 |

环境变量覆写（向后兼容旧版 `AUTO_HANDOFF_*` 环境变量）：
- `CONTEXT_RELAY_DISABLE=1`（兼容 `AUTO_HANDOFF_DISABLE=1`）：关闭 Context Relay 钩子检测（自动放行，不触发交接也不拦截日志读取）。
- `CONTEXT_RELAY_SUBAGENT_MODE`（兼容 `AUTO_HANDOFF_SUBAGENT_MODE`）：覆写 `subagentMode`（`codex_relay` / `skip` / `standard`）。
- `CONTEXT_RELAY_DATA_DIR`（兼容 `AUTO_HANDOFF_DATA_DIR`）：覆写用户状态与配置存储目录（默认为 `~/.gemini/context-relay`）。
- `CONTEXT_RELAY_THRESHOLD`（兼容 `AUTO_HANDOFF_THRESHOLD`）：强制指定数字阈值（或 `"soft-hard"` 区间，如 `"120000-150000"`）。
- `CONTEXT_RELAY_SOFT_THRESHOLD`（兼容 `AUTO_HANDOFF_SOFT_THRESHOLD`）：当 `CONTEXT_RELAY_THRESHOLD` 为单数字时，可选指定软提醒 Token 阈值。
- `CONTEXT_RELAY_DRY_RUN=1`（兼容 `AUTO_HANDOFF_DRY_RUN=1`）：仅评估阈值，不写入 `state.json`。
- `CONTEXT_RELAY_RECENT_USER_CHARS`（兼容 `AUTO_HANDOFF_RECENT_USER_CHARS`）：无感续跑模式下自动摘录近期用户原话的字符预算。

## 运行测试与贡献说明

```bash
node tests/run-tests.mjs
```

贡献者在修改 `locales/en/*` 后，请运行 `npm run sync-locales`，确保根目录的 `plugin.json`、`rules/AGENTS.md` 与 `skills/handoff/SKILL.md` 与 `locales/en/*` 保持字节级一致（也可用 `node scripts/sync-locales.mjs --check` 校验）。

## 致谢与来源声明

- 本项目的会话数据库 protobuf 解析与上下文监控面板前端布局（[lib/context-report.mjs](lib/context-report.mjs)、[sidecars/handoff/main.mjs](sidecars/handoff/main.mjs)、[sidecars/handoff/handlers.mjs](sidecars/handoff/handlers.mjs)、`sidecars/handoff/ui/*`）基于 **Dimitrios Ioannidis** 开源的 **[antigravity-desktop-context](https://github.com/dimitr-io/antigravity-desktop-context)**（MIT License）移植为纯 Node.js 并做扩展，已保留原作者 MIT 版权声明。

## 开源协议

[MIT](LICENSE)
