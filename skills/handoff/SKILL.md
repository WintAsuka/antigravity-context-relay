---
name: handoff
description: >-
  当收到 `[AUTO_HANDOFF_TRIGGERED]` 系统提示或用户主动使用 `/handoff`（或要求总结并交接/开启新对话）时使用。将当前会话提炼为高保真结构化大总结，并调用脚本自动创建继承原对话标题且带 `(续N)` 尾缀的新对话，实现无痛上下文交接。
---

# Auto Handoff（结构化大总结与续接新对话）

## 何时执行

1. **自动触发**：收到 `PreInvocation`（任务途中每次调模型前，含最新已完成工具步骤的实时水位）或 `Stop`（回合收尾回复自身推过阈值时自动拉起）注入的 `[AUTO_HANDOFF_TRIGGERED]` 消息（按插件配置与当前模型请求预算动态触发，或在检测到原生压缩 `compacted=true` 时触发兜底）。若此时正处于多步任务半途，**立即原地暂停原任务**并先完成交接。
2. **仅提醒模式**：如果收到 `[AUTO_HANDOFF_REMINDER]`，说明用户将模式设为了 `remind_only`，不要自动新建对话，只需在回复结尾简洁提醒用户即可；除非用户明确说要执行 `/handoff`。
3. **手动触发**：用户输入 `/handoff` 或明确要求总结并交接到新对话。

## 执行步骤

### 第一步：读取当前生效的总结模板（支持多预设与会话链继承）
- 若 `[AUTO_HANDOFF_TRIGGERED]` 消息中已给出模板路径，直接读取该文件。
- 若为手动触发 `/handoff`（或 `/handoff <模板名>`，例如 `/handoff 科研`、`coding-strict`）：运行以下单行命令解析当前对话链生效模板（会自动继承父对话或根对话指定的模板，未单独绑定时使用全局默认模板）：
  ```bash
  node "<PLUGIN_ROOT>/scripts/handoff.mjs" --resolve-prompt [--template "<模板名或ID>"]
  ```
- 严格按照返回模板的结构与要求组织总结（**特别注意完整转载用户最后一次输入、保留用户硬约束、规划大纲与参考链接；多代续接时锚定继承初代根目标不缩水**）。

### 第二步：写入高保真结构化大总结
在当前会话的 scratch 目录（`<Artifact Directory Path>/scratch/handoff_summary.md`）写入结构化 Markdown 总结：
- 保留精确的文件路径、行号、命令、配置键值、报错细节与外部参考链接；
- **完整转载用户最后一次输入原文**与核心历史约束；
- 写清当前对话 ID 与旧 `transcript.jsonl` 路径；
- 若已知本对话发生过原生压缩，标出需要用 `handoff_search` 核实的早期模块。

### 第三步：调用交接脚本创建继承标题的新对话
运行插件目录下的 `scripts/handoff.mjs`（具体绝对路径会随 `[AUTO_HANDOFF_TRIGGERED]` 一起注入，或位于 `~/.gemini/config/plugins/auto-handoff/scripts/handoff.mjs`；若用户本次通过 `/handoff <模板名>` 临时指定了模板，请带上 `--template "<模板名或ID>"`；若终端沙箱拦截访问 `ANTIGRAVITY_LS_ADDRESS`，在沙箱外重试该命令即可）：

```bash
node "<PLUGIN_ROOT>/scripts/handoff.mjs" --summary-file "<Artifact Directory Path>/scratch/handoff_summary.md" [--template "<模板名或ID>"]
```

脚本会自动：
1. 调用内置解析器获取当前对话模型与 `compacted` 状态；
2. 通过 `GetConversation` 读取原对话标题、`projectId`、`environmentId` 与 `tags`；
3. 按规则生成继承标题（`原标题` → `原标题 (续1)` → `原标题 (续2)`）；
4. 调用 `CreateConversation` 创建新对话，附上结构化总结、旧对话 `transcript.jsonl` 路径，以及禁止整文件读取、改用 `handoff_search` / `handoff_search_chain` / `handoff_slice` 回查的指引，并把交接关系与当前链模板绑定持久化写入历史链账本（后续 `(续N)` 对话默认沿用同一模板）。

### 第四步：交接提示与旧记录回查约定
- 解析脚本输出的 JSON，向用户返回可点击的新对话链接：`[<newTitle>](conversation://<newConversationId>)`。
- 简要说明总结存档路径，并提醒用户点击链接进入新对话继续工作，不在当前旧对话继续扩展长任务。
- 回查旧记录时的触发边界与姿势：
  - **何时主动查**：当用户追问过往轮次/早期决策、交接总结遗漏所需细节、怀疑当前对话被原生压缩，或在普通新对话涉及历史任务时，先查证再作答（禁止凭印象猜测）。
  - **何时不优先查**：核实当前代码库或文件现状时，以直接读取工作区文件/跑命令为准。
  - **三步检索与红线**：**严禁整文件读取 `transcript*.jsonl`**；先 `handoff_list_chain` 摸清链路，再用 `handoff_search_chain` / `handoff_search`（省略工具细节时加 `includeFull: true`）定位行号，最后用 `handoff_slice` 分段读取。
