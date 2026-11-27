---
name: handoff
description: >-
  当收到 `[AUTO_HANDOFF_TRIGGERED]` 系统提示或用户主动使用 `/handoff`（或要求总结并交接/开启新对话）时使用。将当前会话提炼为高保真结构化大总结，并调用脚本自动创建继承原对话标题且带 `(续N)` 尾缀的新对话，实现无痛上下文交接。
---

# Context Relay（结构化大总结与续接新对话）

## 何时执行

1. **硬接管自动触发（`[AUTO_HANDOFF_TRIGGERED]`）**：收到 `PreInvocation` 或 `Stop` 注入的 `[AUTO_HANDOFF_TRIGGERED]` 消息（到达硬接管阈值，如默认 `90%` 请求预算，或检测到原生压缩 `compacted=true`）。若此时正处于多步任务半途，**立即原地暂停原任务**并先完成交接。
2. **软提醒自主择机（`[AUTO_HANDOFF_ADVISORY]`）**：进入软提醒区间（如默认 `80%–90%`）时首次 `PreInvocation` 注入。不强行打断正在收尾的局部改动或测试；待当前子任务告一段落或开启下一大阶段前，主动按下方步骤完成交接并返回新对话链接。
3. **仅提醒模式（`remind_only`）**：如果收到 `[AUTO_HANDOFF_SOFT_REMINDER]` 或 `[AUTO_HANDOFF_REMINDER]`，不要自动新建对话，只需在完成当前收尾/回复结尾时提醒用户可按需运行 `/handoff`；除非用户明确要求交接。
4. **手动触发**：用户输入 `/handoff` 或明确要求总结并交接到新对话。
5. **配置、状态与子代理策略**：用户配置与会话状态独立存放在 `~/.gemini/context-relay/config.json` 与 `~/.gemini/context-relay/state.json`（与插件目录解耦，自动从旧版 `~/.gemini/auto-handoff/` 无损迁移，升级不丢失设置）。默认开启 `subagentMode: "codex_relay"` 让子代理走父会话扁平 Codex 接力序列（子代理触发 `[AUTO_HANDOFF_SUBAGENT_RELAY]` 时返回 `[SUBAGENT_RELAY_REQUIRED]` 与 400–800 字卡片供父会话派生兄弟子代理续跑，可按需用 `scripts/subagent-relay.mjs` 记入独立序列，绝不调用 `handoff.mjs` / `CreateConversation`）；会话与日志路径解析同时支持 `antigravity`、`antigravity-cli` 与 `antigravity-ide`。

## 执行步骤

### 第一步：读取当前生效的总结模板（支持多预设与会话链继承）
- 若 `[AUTO_HANDOFF_TRIGGERED]` 消息中已给出模板路径，直接读取该文件。
- 若为手动触发 `/handoff`（或 `/handoff <模板名>`，例如 `/handoff 科研`、`coding-strict`）：运行以下单行命令解析当前对话链生效模板（会自动继承父对话或根对话指定的模板，未单独绑定时使用全局默认模板）：
  ```bash
  node "<PLUGIN_ROOT>/scripts/handoff.mjs" --resolve-prompt [--template "<模板名或ID>"]
  ```
- 严格按照返回模板的结构与要求组织总结（**特别注意完整转载用户最后一次输入、保留用户硬约束、规划大纲与参考链接；多代续接时锚定继承初代根目标不缩水**）。

### 第二步：写入高保真结构化大总结（含本代历程档案互补区块）
在当前会话的 scratch 目录（`<Artifact Directory Path>/scratch/handoff_summary.md`）写入结构化 Markdown 总结：
- **前半部分（接手包）**：保留精确文件路径、行号、命令、配置键值、报错细节与外部参考链接，**完整转载用户最后一次输入原文**与核心历史约束，写清当前对话 ID 与旧 `transcript.jsonl` 路径；
- **文末 `<!-- EPISODE_DIGEST -->` 区块（本代历程档案，约 1k–3k 字）**：专门记录**这一代自己发生了什么**（阶段演进、本代关键用户原话、排查路径与踩坑复盘）。交接脚本会自动把该区块拆出并附加客观行号骨架保存至 `~/.gemini/context-relay/digests/<id>.md` 并入库 FTS5，**不会注入下一代对话上下文**。
- **Codex 风格无感续跑模式（`seamlessMode` / `codex-seamless`）**：开启无感模式或使用 `codex-seamless` 模板时，精炼撰写 ~400–1,000 字高密度工作记忆卡片并附带防重读精确路径/符号/行号锚点即可，**无需手写长段 `<!-- EPISODE_DIGEST -->`**（脚本仍会自动提取客观行号骨架归档）。
- 若已知本对话发生过原生压缩，标出需要用 `handoff_search` 核实的早期模块。

### 第三步：调用交接脚本创建继承标题的新对话
运行插件目录下的 `scripts/handoff.mjs`（具体绝对路径会随 `[AUTO_HANDOFF_TRIGGERED]` 一起注入，或位于 `~/.gemini/config/plugins/context-relay/scripts/handoff.mjs`；若用户本次通过 `/handoff <模板名>` 临时指定了模板，请带上 `--template "<模板名或ID>"`；可选 `--seamless` / `--no-seamless` 与 `--archive-previous` / `--no-archive-previous` 覆写 `~/.gemini/context-relay/config.json` 配置；若终端沙箱拦截访问 `ANTIGRAVITY_LS_ADDRESS`，在沙箱外重试该命令即可）：

```bash
node "<PLUGIN_ROOT>/scripts/handoff.mjs" --summary-file "<Artifact Directory Path>/scratch/handoff_summary.md" [--template "<模板名或ID>"]
```

脚本会自动：
1. 调用内置解析器获取当前对话模型与 `compacted` 状态；
2. 将文末 `<!-- EPISODE_DIGEST -->` 自动拆出并合并客观 `transcript.jsonl` 行号骨架写入 `~/.gemini/context-relay/digests/<oldId>.md`，并将精简后的接手包保留在 `handoff_summary.md`；
3. 通过 `GetConversation` 读取原对话标题、`projectId`、`environmentId` 与 `tags`，按规则生成继承标题（`原标题` → `原标题 (续1)` → `原标题 (续2)`）；
4. 调用 `CreateConversation` 创建新对话，投递接手包（无感模式下自动改用轻量隐式续跑指令框架）与回查指引，把交接关系、档案路径与当前链模板绑定持久化写入历史链账本，增量更新 `history-index.db` FTS5 索引，并在启用 `autoArchivePrevious` 时安全归档上一代旧对话。

### 第四步：交接提示与旧记录回查约定
- 解析脚本输出的 JSON，向用户返回可点击的新对话链接：`[<newTitle>](conversation://<newConversationId>)`。
- 简要说明总结与本代档案路径，并提醒用户点击链接进入新对话继续工作，不在当前旧对话继续扩展长任务。
- 回查旧记录时的触发边界与姿势：
  - **何时主动查**：当用户追问过往轮次/早期决策、交接总结遗漏所需细节、怀疑当前对话被原生压缩，或在普通新对话涉及历史任务时，先查证再作答（禁止凭印象猜测）。
  - **何时不优先查**：核实当前代码库或文件现状时，以直接读取工作区文件/跑命令为准。
  - **渐进漏斗与红线**：**严禁整文件读取 `transcript*.jsonl`**；先用 `handoff_timeline`（纵览各代历程档案或单代轮次时间线）/ `handoff_list_chain` 摸清脉络，再用 `handoff_search_chain` / `handoff_search`（支持 `scope="digests"`、`types="chat_only"`、`order="newest"`、`includeFull: true`）定位，最后用 `handoff_slice`（默认单行工具摘要）分段读取。
