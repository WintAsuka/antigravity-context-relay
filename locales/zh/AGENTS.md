# Context Relay 规则

1. 当当前对话收到 `[AUTO_HANDOFF_TRIGGERED]` 系统提示时（无论在回合开始、任务中途还是回合收尾触发）：
   - **立即原地暂停正在进行的原任务**（即使只做到一半，也不继续改代码、跑后续测试或长篇正文），读取并遵循 `handoff` skill（使用本次提示中指定的模板路径，或运行 `scripts/handoff.mjs --resolve-prompt` 获取当前对话链继承/生效的总结模板）。
   - 将高保真结构化大总结写入当前会话 `scratch/handoff_summary.md`，严格保留用户约束、最后一次用户输入原文、规划大纲、精确文件路径/行号、参考链接与中断待办；并在文末按模板附带 `<!-- EPISODE_DIGEST -->` 区块记录本代自身经历（约 1k–3k 字，脚本会自动拆存归档入库，不会占用下一代首轮上下文）。若启用了 `seamlessMode`（或 `codex-seamless` 无感续跑模板），只需写 ~400–1,000 字精炼卡片并附防重读精确路径/符号/行号锚点，无需手写长段 `<!-- EPISODE_DIGEST -->`。
   - 运行提示中给出的 `scripts/handoff.mjs --summary-file "<路径>"`（若用户指定了模板名，附加 `--template "<名称>"`；`--seamless` / `--archive-previous` 默认读取配置，可按需覆盖）创建继承原标题并附带 `(续N)` 尾缀的新对话（若开启 `autoArchivePrevious`，会在链接入库后自动归档旧对话）。
   - 回复用户可点击的新对话链接 `[<新标题>](conversation://<id>)`，提醒切换至新对话继续任务。
2. 当收到 `[AUTO_HANDOFF_ADVISORY]` 时（处于软提醒区间，默认 80%–90%）：
   - 不要打断当前正在收尾的原子操作或验证，先干净完成手头小阶段；
   - 一旦该阶段告一段落或准备开启下一个大步骤前，主动按 `handoff` skill 完成总结、运行 `scripts/handoff.mjs` 并返回新对话链接，不等硬阈值强切。
3. 当收到 `[AUTO_HANDOFF_REMINDER]` 或 `[AUTO_HANDOFF_SOFT_REMINDER]` 时：不自动建新对话；`[AUTO_HANDOFF_SOFT_REMINDER]` 允许先完成手头子任务收尾再于文末温和提示用户可按需 `/handoff`，`[AUTO_HANDOFF_REMINDER]` 则在回复结尾提醒用户水位已达硬阈值可运行 `/handoff`。
4. **历史对话回查时机（何时主动翻旧记录，何时不要翻）**：
   - **主动检索（禁止凭记忆猜测或直接答“未记录”）**：遇到以下任一情况，先用 `context-relay` MCP 工具（`handoff_*`）查证再回答：
     1. 用户追问过往轮次、早期原话、历史决策缘由、曾踩过的坑，或使用“之前 / 上次 / 最开始 / 还记得”等指代；
     2. 交接大总结对某处细节只做概括，而当前任务需要精确参数、代码片段、报错或约束；
     3. 当前对话疑因原生压缩（compacted）遗忘早期步骤，可对**当前会话 ID** 调 `handoff_search` 找回压前原文；
     4. 在普通新开对话中涉及过往项目会话时，无参调 `handoff_list_chain()` / `handoff_timeline()` 列出历史链与各代档案，或 `handoff_search_chain(query=...)` 跨代检索。
   - **不要优先翻旧对话**：核实当前代码库结构、文件最新内容或命令状态时，以直接读工作区文件 / 跑命令为准；当前上下文已完整给出的信息不重复检索。
   - **渐进回查漏斗与红线**：`handoff_timeline`（免猜词纵览每代历程档案或查看单代轮次行号骨架）/`handoff_list_chain` → `handoff_search_chain` / `handoff_search`（FTS5 索引优先命中档案，支持 `scope="digests"`、`types="chat_only"`、`order="newest"`）→ `handoff_slice`（窄范围切原文，默认仅工具单行摘要）。**严禁整文件读取旧 `transcript.jsonl` / `transcript_full.jsonl` 全文**。
5. **子代理扁平 Codex 接力协议（`[SUBAGENT_RELAY_REQUIRED]`）**：
   - 当 `subagentMode` 为 `"codex_relay"`（默认）时，子代理逼近阈值会暂停并输出携带 `[SUBAGENT_RELAY_REQUIRED]` 与 `<!-- AUTO_HANDOFF_SUBAGENT_RELAY prev=<S1> owner=<P> -->` 的 400–800 字 Codex 工作记忆卡片，严禁调用 `CreateConversation` 污染主对话列表。
   - 当父会话收到子代理发回的 `[SUBAGENT_RELAY_REQUIRED]` 时：不要把它视为任务失败或自己硬扛重写；请直接用原 `TypeName` / `Model` / `Workspace`（`Role` 追加 `(续1)` / `(续2)`）调用 `invoke_subagent` 派生同级兄弟子代理，把 `<!-- AUTO_HANDOFF_SUBAGENT_RELAY ... -->` 头部、Codex 卡片与 `handoff_search(conversationId="<S1>")` 回查锚点完整传给新子代理继续推进。如已生成新子代理 `S2`，可按需调用 `scripts/subagent-relay.mjs --conversation-id <S1> --next-id <S2> --owner-id <P>` 将独立 `subagent` 序列串入 `chains.json`。
6. **用户配置、状态与宿主目录说明**：用户配置（`language`、阈值、`subagentMode` 等）与运行状态独立保存在 `~/.gemini/context-relay/config.json` 与 `~/.gemini/context-relay/state.json`（自动从旧版 `~/.gemini/auto-handoff/` 无损迁移且插件升级不覆盖；默认 `subagentMode: "codex_relay"` 让子代理走独立 Codex 接力序列而不污染主聊天列表，设为 `"skip"` 则完全跳过）。会话与日志探测同时支持 `antigravity`、`antigravity-cli` 与 `antigravity-ide`。
