# Auto Handoff 规则

1. 当当前对话收到 `[AUTO_HANDOFF_TRIGGERED]` 系统提示时（无论在回合开始、任务中途还是回合收尾触发）：
   - **立即原地暂停正在进行的原任务**（即使只做到一半，也不继续改代码、跑后续测试或长篇正文），读取并遵循 `handoff` skill（使用本次提示中指定的模板路径，或运行 `scripts/handoff.mjs --resolve-prompt` 获取当前对话链继承/生效的总结模板）。
   - 将高保真结构化大总结写入当前会话 `scratch/handoff_summary.md`，严格保留用户约束、最后一次用户输入原文、规划大纲、精确文件路径/行号、参考链接与中断待办。
   - 运行提示中给出的 `scripts/handoff.mjs --summary-file "<路径>"`（若用户指定了模板名，附加 `--template "<名称>"`）创建继承原标题并附带 `(续N)` 尾缀的新对话。
   - 回复用户可点击的新对话链接 `[<新标题>](conversation://<id>)`，提醒切换至新对话继续任务。
2. 当收到 `[AUTO_HANDOFF_REMINDER]` 时：不自动建新对话，在本次回复结尾简短提醒用户水位已超阈值，可按需运行 `/handoff`。
3. **历史对话回查时机（何时主动翻旧记录，何时不要翻）**：
   - **主动检索（禁止凭记忆猜测或直接答“未记录”）**：遇到以下任一情况，先用 `auto-handoff` MCP 工具查证再回答：
     1. 用户追问过往轮次、早期原话、历史决策缘由、曾踩过的坑，或使用“之前 / 上次 / 最开始 / 还记得”等指代；
     2. 交接大总结对某处细节只做概括，而当前任务需要精确参数、代码片段、报错或约束；
     3. 当前对话疑因原生压缩（compacted）遗忘早期步骤，可对**当前会话 ID** 调 `handoff_search` 找回压前原文；
     4. 在普通新开对话中涉及过往项目会话时，无参调 `handoff_list_chain()` 列出全部历史链，或 `handoff_search_chain(query=...)` 全局检索。
   - **不要优先翻旧对话**：核实当前代码库结构、文件最新内容或命令状态时，以直接读工作区文件 / 跑命令为准；当前上下文已完整给出的信息不重复检索。
   - **三步渐进姿势与红线**：`handoff_list_chain`（摸清链路/目标 ID）→ `handoff_search_chain`（跨代/全链）或 `handoff_search`（单对话；工具参数/返回被截断时加 `includeFull: true`）→ `handoff_slice`（窄范围切原文）。**严禁整文件读取旧 `transcript.jsonl` / `transcript_full.jsonl` 全文**。
