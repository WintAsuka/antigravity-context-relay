# Antigravity Context Relay

<p align="left">
  <a href="README.md"><img src="https://img.shields.io/badge/Docs-EN%20%7C%20%E4%B8%AD%E6%96%87-blue" alt="EN / 中文"></a>
  <img src="https://img.shields.io/badge/Node-%3E%3D20-339933?logo=node.js&logoColor=white" alt="Node >= 20">
  <img src="https://img.shields.io/badge/%E9%9B%B6%E4%BE%9D%E8%B5%96-Zero%20Deps-4c8df6" alt="零外部依赖">
  <img src="https://img.shields.io/badge/License-MIT-81c995" alt="MIT License">
</p>

[English README](README.md)

**让 Antigravity 长程任务彻底告别中途黑盒压缩失忆、丢失早期硬约束，以及 Prefix Cache 被当场击穿的死循环。**

> **作者推荐用法：**
> 在当前默认 **512k 自动压缩** 的 Antigravity 中，建议开启 **自动续接（`continue`）**，将触发区间设为 **80%–90%**（抢在原生黑盒压缩前主动触发可控交接），开启 **Codex 风格无感续跑模板（`codex-seamless`）**，并推荐搭配 **Context Mode** + **派发子智能体承担具体执行工作**，让主会话专注规划与验收，稳稳跑通数百万 token 的长程任务链。

Antigravity Context Relay 是一款面向 **Google Antigravity**（桌面端、`antigravity-ide` 与 CLI `antigravity-cli`）的**纯本地**上下文实时监控、可控双水位自动交接、自定义总结模板管理与历史切片检索插件，把累计 **2M–3M+ tokens** 的长程任务拆解为可预览、可接力、不丢约束的干净会话链（`<原标题> (续1)` → `(续2)` → …）。

## 侧边栏界面预览

<table>
  <tr>
    <th align="center">上下文监控与双水位进度条</th>
    <th align="center">交接链谱系与 FTS5 历史检索</th>
  </tr>
  <tr>
    <td align="center"><img src="assets/screenshot-monitor.png" alt="Context Relay 上下文监控侧边栏 (Gemini 4 Neon)" width="380"></td>
    <td align="center"><img src="assets/screenshot-history.png" alt="Context Relay 历史链与 FTS5 检索侧边栏" width="380"></td>
  </tr>
  <tr>
    <th align="center">交接设置与 3 档快捷场景预设</th>
    <th align="center">自定义总结模板与链式继承</th>
  </tr>
  <tr>
    <td align="center"><img src="assets/screenshot-settings.png" alt="Context Relay 交接设置与场景预设侧边栏" width="380"></td>
    <td align="center"><img src="assets/screenshot-templates.png" alt="Context Relay 总结模板编辑侧边栏" width="380"></td>
  </tr>
</table>

## 安装

### 方式一：下载 GitHub Release 压缩包安装（免装 Git）

1. 前往 [GitHub Releases](https://github.com/WintAsuka/antigravity-context-relay/releases) 下载并解压最新版本的 `.zip` / `.tar.gz` 发布包。
2. 在解压后的目录打开终端执行：

```bash
# 安装中文版到 ~/.gemini/config/plugins/context-relay（桌面端推荐；自动无损迁移旧版配置、状态与用户模板）
node scripts/install.mjs --lang zh

# 或使用默认纯英文安装
node scripts/install.mjs
```

### 方式二：源码克隆安装（`git clone`）

```bash
git clone https://github.com/WintAsuka/antigravity-context-relay.git
cd antigravity-context-relay

# 安装中文版（或去掉 --lang zh 安装纯英文版）
node scripts/install.mjs --lang zh
```

常用安装参数：
- `--lang en|zh`：指定初始语言（仓库默认 `"en"`，中文环境推荐 `--lang zh`）。
- `--link`：使用符号链接方式安装（适合 Unix 本地调试）。
- `--uninstall`：干净卸载 `~/.gemini/config/plugins/context-relay` 中的插件文件，同时保留 `~/.gemini/context-relay/` 下的个人配置与历史链数据。

> [!NOTE]
> Windows 下 Antigravity 桌面端的 Go 插件扫描器可能会跳过 `--link` 创建的目录联接（Junction），Windows 桌面端请使用默认的复制安装模式（`node scripts/install.mjs --lang zh`）。

### 方式三：Antigravity CLI 安装（`agy`）

```bash
agy plugin install https://github.com/WintAsuka/antigravity-context-relay
```

安装前后均可运行离线自检与清单严格校验：

```bash
node scripts/doctor.mjs --strict
```

重启 Antigravity 桌面端，在 Customizations 中开启 **Context Relay**，即可在右侧面板（`AUX_PANE`）打开 **Context Relay**。

## 为什么用 Context Relay（与原生压缩对比）

| 对比维度 | Antigravity 原生自动压缩 | Antigravity Context Relay |
|---|---|---|
| **总结触发线自由度** | 客户端内部按模型档位写死上限（常见 128K / 256K / 512K），且很多情况下会忽略自定义阈值覆盖。 | **触发区间完全由你掌控**：侧边栏可视化调节**软提醒 → 硬接管**双水位区间（默认 `80% – 90%`）或单点阈值，支持请求预算比例、原生窗口比例、固定 Token 区间及单模型覆写（`modelOverrides`）。 |
| **总结提示词自由度** | 固定内置模板不可修改（部分模型甚至由小模型代总结，或在末尾注入“不准重读文件 / 不准跑 `git diff`”的规则，诱发后续幻觉）。 | **高自由度多模板管理**：内置 5 套场景预设（含 `codex-seamless` 极速无感续跑版）+ 无限自定义模板库（存于 `~/.gemini/context-relay/prompts/`），支持面板编辑、`/handoff <模板>` 切换以及整条 `(续N)` 会话链自动继承。 |
| **历史记录保护** | 压缩后直接用散文覆盖旧对话视野，没有原生跨压缩检索工具；连续压缩多次会产生 `summary(summary)` 漂移，早先阶段彻底失联。 | **原始记录零篡改 + 全链无损回查**：多代谱系持久化存于 `~/.gemini/context-relay/chains.json`，配合 `PreToolUse` 防爆护栏与 `handoff_timeline`、`handoff_list_chain`、`handoff_search_chain`、`handoff_search`、`handoff_slice` 5 个 MCP 工具随时精准回查。 |
| **缓存与注意力保护** | 在同一会话中途原地改写前文前缀，当场击穿 Prefix Cache（`cache_read_tokens` 归零重算），失忆后又容易触发大量重复读文件并二度撞线。 | **前文前缀只增不改**：单代会话生命周期内稳定命中 Prefix Cache，在黄金水位主动带着精确文件/行号地图干净换代，并记录热接力谱系指标，避免“盲目重读 + 重复炸缓存”死循环。 |
| **长程任务托管接力** | 黑盒突然触发且默认不展示摘要，长任务容易因丢失约束、卡死或偏离目标而脱轨。 | **任务途中（`PreInvocation`）+ 回合收尾（`Stop`）双钩子精准拉起**：自动生成结构化交接包、创建继承原标题/模型/项目/权限的 `(续N)` 新会话并立即投递首条续跑指令。 |

## 核心特点

- **彻底独立、零外部依赖**：纯 Node.js ESM 实现（`>=20`，无需 Python 或任何第三方 npm 包）。在 Node 22.5+ 上直接使用内置 `node:sqlite` 解析会话数据库；在老版本或缺少 `.db` 时自动降级到 `transcript.jsonl` 估算。
- **「交接设置」顶部 3 套一键场景预设**：不用手改 JSON 即可在侧边栏一键切换运行策略：
  - **仅观察提醒（Observer Only）**：仅在达到阈值时展示提醒与遥测数据（`mode: "remind_only"`），绝不自动创建续接对话。
  - **无感极速接力（Seamless Relay）**：启用 `seamlessMode: true` 与精炼 `codex-seamless` 记忆卡片，隐藏冗长交接框同时保留 `(续N)` / `(Part N)` 谱系。
  - **结构化归档（Structured + Auto-Archive）**：生成完整结构化大总结、在续接成功入库后自动归档旧对话（`autoArchivePrevious: true`），并开启原生压缩兜底接管（`handoffOnCompacted: true`）。
- **实时上下文监控与 2×2 遥测/配额面板**：
  - 完整提供 **100 格 1% 用量点阵**、14 项分类 token 明细、Checkpoints 状态、当前上下文文件列表、CLI 格式 `Copy as text` 导出、交接水位进度条、交接链胶囊条与一键 `/handoff` 按钮。
  - **2×2 遥测与配额卡片**：**Prompt Cache** 主标题与统计展示**全会话累计缓存命中率**（`Σ cache_read / Σ (uncached + cache_write + cache_read) × 100%`）及最近 12 轮趋势柱状图，并配套最新 + 全会话均值 TPS/首字延迟与 5 分钟热窗估算、模型剩余配额与重置倒计时、公开 API 等效费用与省钱估算。
  - **热接力谱系指标**：每次交接自动记录 `seedTokens`、`modelInherited` 与 `cacheWarmAtHandoff` 至 `chains.json`，模型回退时输出 `cacheWarning`，并在「历史链」面板展示引导词大小与 `Warm relay` 徽章。
- **零滞后任务途中 + 回合收尾双保险触发（`PreInvocation` + `Stop`）**：
  - [lib/context-report.mjs](lib/context-report.mjs) 在最新 `gen_metadata` 快照之外继续累加 `steps` 表中刚完成的 `PLANNER_RESPONSE` 与工具输出结果，消除 1 轮延迟。
  - **可自定义软提醒 → 硬接管双水位区间**（默认 `80% – 90%`）：进入软区间时在 `PreInvocation` 注入一次不打断当前步骤的择机提醒；跨过硬线时立即由 `PreInvocation`（任务途中）或 `Stop`（回合收尾）强制接管。将软线设为等于硬线即可退回单点触发。
- **5 套内置总结模板 + 会话链模板继承**：
  - 内置 `default`（通用全能版）、`coding-strict`（工程研发严密版）、`research-writing`（调研与文档写作版）、`creative-rp`（创意写作与剧情版）与 `codex-seamless`（~400–1,000 字无感续跑精炼版）。
  - 支持在侧边栏「总结模板」页复制、创建、编辑与删除无限自定义模板（存于 `~/.gemini/context-relay/prompts/`）；为某对话绑定模板（或在聊天里使用 `/handoff <模板名>`）后，整条 `(续N)` 链自动沿用。
- **无损跨代检索与切片 MCP + 防读全文护栏**：
  - `PreToolUse` 钩子自动拦截针对 `transcript*.jsonl` 的无限制整文件读取。
  - 通过 `mcp/history-server.mjs` 提供 `handoff_timeline`、`handoff_list_chain`、`handoff_search_chain`、`handoff_search` 与 `handoff_slice` 5 个 MCP 工具，底层由增量 SQLite FTS5 索引（`lib/history-index.mjs`）驱动，并在侧边栏提供可视化「历史链」检索面板。
- **独立子代理接力序列（`subagentMode: "codex_relay"`）**：子代理触顶时通过扁平 Codex 卡片交由父会话派发同级兄弟子代理续跑，并记入独立子代理序列（`scripts/subagent-relay.mjs`），绝不污染主聊天列表。
- **中英双语彻底隔离与一键切换**：英文静态清单（`locales/en/`）与中文清单（`locales/zh/`）、模板（`prompts/` vs `prompts/zh/`）、界面语言包（`sidecars/handoff/locales/{en,zh}.json`）完全隔离；可在侧边栏顶栏点击 `ZH` / `EN` 随时切换，或安装时传 `--lang zh`。
- **状态解耦、旧版无损迁移与多客户端兼容**：配置与数据独立存于 `~/.gemini/context-relay/`（自动无损迁移旧版 `~/.gemini/auto-handoff/`），升级不覆盖；同时支持 `antigravity`（桌面端）、`antigravity-cli` 与 `antigravity-ide`。

## 推荐搭配

- **桌面端**：**Context Mode**（从源头截断单会话内的巨型工具输出） + **Context Relay**（实时监控预算与缓存命中率 + 抢在原生压缩失忆前跨会话无损交接）。
- **CLI 端（`agy`）**：调整好阈值后可与 **billion-context**（`bili antigravity`）搭配，先做会话内增量压缩，压久变杂后再由 Context Relay 跨会话换代。

## 核心配置（`~/.gemini/context-relay/config.json`）

用户配置独立持久化于 `~/.gemini/context-relay/config.json`，会话触发状态存于 `~/.gemini/context-relay/state.json`。所有参数均可在侧边栏「交接设置」中可视化调节或直接编辑 JSON：

| 配置项 | 默认值 | 说明 |
|---|---|---|
| `language` | `"en"` | `"en"`（纯英界面/`(Part N)` 命名）或 `"zh"`（中文界面/`(续N)` 命名）；安装时传 `--lang zh` 自动设为 `"zh"` |
| `mode` | `"continue"` | `"continue"`（自动创建续接对话）或 `"remind_only"`（仅提醒） |
| `thresholdMode` | `"budget_ratio"` | `"budget_ratio"`、`"limit_ratio"` 或 `"fixed"` |
| `softBudgetRatio` | `0.8` | 软提醒比例（`0.1` – `1.0`，`<= budgetRatio`）；设为与 `budgetRatio` 相等即退回单点触发 |
| `budgetRatio` | `0.9` | 硬接管比例（`0.1` – `1.0`） |
| `fixedSoftThresholdTokens` | `160000` | `thresholdMode` 为 `"fixed"` 时的软提醒 Token 阈值 |
| `fixedThresholdTokens` | `200000` | `thresholdMode` 为 `"fixed"` 时的硬接管 Token 阈值 |
| `fallbackThresholdTokens` | `200000` | 无法解析请求预算或窗口上限时的兜底阈值 |
| `minThresholdTokens` | `80000` | 按比例计算阈值时的最低保护下限 |
| `retriggerDeltaTokens` | `30000` | 同一会话内再次触发硬接管前的冷却增量 |
| `handoffOnCompacted` | `false` | 检测到原生压缩（`compacted=true`）时立即触发交接兜底（默认关闭，防止在已压缩过的老会话上突然劫持） |
| `seamlessMode` | `false` | Codex 风格无感续跑模式：全局为默认版时自动选用 `codex-seamless`、隐藏显式交接框并保留 `(续N)` / `(Part N)` 标题 |
| `autoArchivePrevious` | `false` | 仅在续接对话创建与历史链入库成功后，自动调用 `UpdateConversation` 归档上一代旧对话 |
| `subagentMode` | `"codex_relay"` | `"codex_relay"`（默认扁平父代中介接力，不污染主列表）、`"skip"` 或 `"standard"` |
| `skipSubagents` | `false` | 兼容旧版开关，始终与 `subagentMode === "skip"` 保持同步 |
| `modelOverrides` | `{}` | 按模型名/ID 覆写阈值，支持单数字或 `{ "soft": N, "hard": M }` 对象 |

环境变量覆写（向后兼容旧版 `AUTO_HANDOFF_*`）：
- `CONTEXT_RELAY_DISABLE=1`：全局放行开关（关闭钩子触发与整文件读取拦截）。
- `CONTEXT_RELAY_SUBAGENT_MODE`：覆写 `subagentMode`（`codex_relay` / `skip` / `standard`）。
- `CONTEXT_RELAY_DATA_DIR`：覆写用户状态目录（默认为 `~/.gemini/context-relay`）。
- `CONTEXT_RELAY_THRESHOLD` / `CONTEXT_RELAY_SOFT_THRESHOLD`：强制指定数字阈值或 `"soft-hard"` 区间（如 `"120000-150000"`）。
- `CONTEXT_RELAY_DRY_RUN=1`：仅评估阈值，不写入 `state.json`。
- `CONTEXT_RELAY_RECENT_USER_CHARS`：无感续跑模式下自动摘录近期用户原话的字符预算。

## 隐私与安全承诺

- **100% 纯本地运行、零外部遥测上传**：所有 Token 解码、FTS5 索引构建、钩子判定与面板渲染均在本地完成，不向任何外部服务器上报数据（侧边栏仅在拉取模型目录与配额时按需访问本机 `127.0.0.1` 的 Antigravity Language Server）。
- **绝不修改宿主全局配置**：安装器与语言切换仅作用于 `~/.gemini/config/plugins/context-relay` 与 `~/.gemini/context-relay/`，绝不改动 Antigravity 全局 `~/.gemini/config/config.json`。
- **原始日志零篡改**：对 `transcript.jsonl` / `transcript_full.jsonl` 及 Antigravity 的 SQLite `.vscdb` / `.pb` 数据库保持严格只读。
- **干净卸载与自动脱敏诊断**：可随时通过 `node scripts/install.mjs --uninstall` 卸载插件；排查问题运行 `node scripts/doctor.mjs` 时会自动对家目录路径与敏感凭证脱敏。

## 常见问题与排查（FAQ）

<details>
<summary><strong>1. 侧边栏没有出现，或一直显示“等待连接 / 空闲”怎么办？</strong></summary>

1. 确认运行 `node scripts/install.mjs --lang zh` 后已重启 Antigravity，并在 Customizations 中启用了 **Context Relay**。
2. Windows 桌面端切勿使用 `--link` 模式，请使用默认复制安装。
3. 在任意对话中先发送一条消息使客户端写入会话数据，然后运行 `node scripts/doctor.mjs` 检查目录探测与侧边栏状态。
</details>

<details>
<summary><strong>2. 我用的是 Node 20，为什么看不到分类 Token 明细或 Prompt Cache 命中率？</strong></summary>

Antigravity 将实时 `gen_metadata` 与步骤表存储在 SQLite 中，Node.js 内置的 `node:sqlite` 模块从 **Node 22.5+** 才开始提供。在 Node 20 环境下，Context Relay 会自动降级到基于 `transcript.jsonl` 的估算模式以保证自动交接正常运转；如需完整的 14 项分类明细、Prompt Cache 命中率与 TTFT/TPS 遥测，请使用 **Node 22.5+**（或 Antigravity 内置运行时）。
</details>

<details>
<summary><strong>3. 会不会和 <code>antigravity-plugin-context-mode</code> 冲突？</strong></summary>

不会，两者天然互补。**Context Mode** 负责在单次会话内截断/压缩过大的工具输出；**Context Relay** 负责在 `PreToolUse` 拦截无限制整文件读取 `transcript*.jsonl`，并在整条对话接近你设定的水位时接管跨会话续跑。
</details>

<details>
<summary><strong>4. 如何快速自检环境或高效提交 Bug 反馈？</strong></summary>

在项目或插件目录执行：
```bash
node scripts/doctor.mjs
```
（或运行 `node scripts/doctor.mjs --strict` 校验插件清单。）命令输出已内置自动脱敏，可直接粘贴到 [Bug 反馈模板](.github/ISSUE_TEMPLATE/bug_report.yml) 中。
</details>

## 运行测试与贡献说明

```bash
node tests/run-tests.mjs
node scripts/doctor.mjs --strict
```

贡献者在修改 `locales/en/*` 后，请运行 `npm run sync-locales`，确保根目录的 `plugin.json`、`rules/AGENTS.md` 与 `skills/handoff/SKILL.md` 与 `locales/en/*` 保持字节级一致（也可用 `node scripts/sync-locales.mjs --check` 校验）。

## 致谢与来源声明

- 本项目的会话数据库 protobuf 解析与上下文监控面板前端布局（[lib/context-report.mjs](lib/context-report.mjs)、[sidecars/handoff/main.mjs](sidecars/handoff/main.mjs)、[sidecars/handoff/handlers.mjs](sidecars/handoff/handlers.mjs)、`sidecars/handoff/ui/*`）基于 **Dimitrios Ioannidis** 开源的 **[antigravity-desktop-context](https://github.com/dimitr-io/antigravity-desktop-context)**（MIT License）移植为纯 Node.js 并做扩展，已保留原作者 MIT 版权声明。

## 开源协议

[MIT](LICENSE)
