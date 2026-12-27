# hana-plugin-team-workflow

四角色团队工作流插件（**Architect → Guardian → Coder → Ops**），等价移植自 [`dsh-plugin-team-workflow`](../dsh-plugin-team-workflow)，适配 **Hanan agent（openhanako）** 插件体系。**不改动**参考项目任何内容，全部落在本目录。

## 能力

- 慢路径双审查：`Architect → Guardian（方案审查）→ Coder → Guardian（终审）→ Ops`，每阶段最多 3 轮，第 3 轮仍 fail 自动 `escalated`。
- 小 bug 快路径：已确认的本地小 bug 直接委派 Coder，跳过 Architect/Guardian。
- 三层团队记忆 v2：`project` / `consensus` / `workflow`，按 fingerprint/key 去重、单条 ≤2400 字符；project 层按 ≤64 条 / ≤16000 字符淘汰；consensus 默认种子固定 pinned 不淘汰，其它 consensus 条目默认 normal 并按 ≤64 条 / ≤6000 字符淘汰；淘汰项追加归档 `memory-archive.jsonl`；v1 文件只读迁移、下次保存写回 v2。角色切片只含静态规范（preview ≤240 字符 + `{preview; full:<id>}`，默认 1200 token 预算），事件默认不进切片/读取；`read_memory` 默认紧凑 summary/分页。
- HITL 硬门：对外发布 / 危险命令词法硬拦，一次性 grant（批准后由 `tool_call` gate 消费并放行一次，再次执行重新拦截）；`git commit`/`tag`/`push`/发布在 Guardian 终审 pass 之前强制拦截（不随 `hitl` 档位关闭，且不被 grant 放行）。
- 令牌只记位置、历史只追加（`wx` 独占）。

## 与参考插件的差异

| 参考插件（DSH/Cordis） | 本插件（Hanan） |
|---|---|
| 4 个 `dsh-tool-subagent` 预设实例 | 4 个 `plugin_private` 角色 agent + 角色 session，由插件经公开 Bus session API 自建/复用 |
| `tools/pre-execute` 硬 gate | `extensions/gate.js` 的 `tool_call` 事件（Pi SDK 扩展） |
| `ctx.approval.request` / `ctx.userQuestions.ask` | 无插件侧 approval/ask API：`team-workflow_request_approval` 走 Hana 原生 `sessionPermission external_side_effect auto:review`；`team-workflow_ask_user` 为两阶段落盘 gate |
| `.dsh/team-workflow/*` | `.hana/team-workflow/*` |
| `git_diff` Guardian 只读工具 | Guardian 角色 session `permissionMode:read_only` + 只读工具集 |
| Cordis `cordis.patch.yml` / `client.js` 配置页 | `manifest.json` + `contributes.configuration` JSON Schema |

## 记忆 v2、切片与 token 优化

- **存储版本与迁移**：`memory.json` 的 `version` 为 2；`loadTeamMemory` 仍读取 v1/v2（v1 文件在加载时于内存中归一化为 v2，不立即改写；下一次 save 才写回 v2）。每条记忆含 `kind`（fact/decision/event）、`importance`（pinned/high/normal/low）、可选稳定槽位 `key`、`tags`、`createdAt/updatedAt/seenCount`。
- **分类规则**：consensus 条目 `kind=fact`；默认种子（source `seed:consensus-v1`）为 `pinned`，其它 consensus 条目（含手工 `add_memory`，该层仍拒绝 kind/importance/key 参数）默认 `normal`、可被淘汰。project 的显式合法 kind/importance 优先，否则按 source/tags 推断（bootstrap→fact/high；plan-passed/final-review-passed→decision/high；workflow-begin/fast-fix-completed/release-completed→event/low；trigger:user-decision+approval→event/low，其它用户拍板→decision/high；默认 fact/normal）。审批记录只保留截断文本，完整命令仍在 `approvals.json`。
- **bootstrap 稳定槽位**：`project.root` / `project.tech-stack` / `project.structure` 使用 key 原地更新；每次 workflow 的背景记录作为 event/low 保留审计，不进入切片与默认读取。
- **压缩与归档**：`MAX_ENTRIES_PER_LAYER=64`、`MAX_ENTRY_CHARS=2400`、`MAX_LAYER_CHARS={project:16000,consensus:6000}`。超限时按 importance low→normal→high、同档 event 先于 fact/decision、updatedAt 旧→新、createdAt、id 确定性淘汰；`pinned`（consensus 默认种子、显式 pinned 的 project 条目）永不淘汰；手工添加的 consensus 条目默认 normal，会按正常规则被淘汰并归档。被淘汰条目以 JSONL 追加到 `.hana/team-workflow/memory-archive.jsonl`（每行 `{archivedAt, layer, reason, entry}`），归档失败不影响主流程。
- **切片**：`buildMemorySliceText(workspace, audience, { tokenBudget })`，预算 clamp 300..4000、默认 1200（`memorySliceTokens`）。按 `estimateTokens`（CJK/全角字符 ≥0x2E80 约 1 token/字、其它约 4 字符/token；廉价启发式，不是真实 tokenizer）计费。每个分组最多 24 条、preview 240 字符，排序 pinned 优先 → relevance×10+importance → updatedAt/createdAt 新→旧 → id；渲染回时间顺序。各分组预算：Architect project 70% / consensus 30%，Guardian 与 Coder 100% 各自共识，Ops release 55% / tokens 45%，orchestrator project 100%。
- **角色切片静态化**：Guardian 只注入 review 共识（审查标准），Coder 只注入 implementation 共识（实施约定），Ops 注入 release+tokens；Architect 注入 project（fact/decision，排除 event）+ consensus；不再注入 workflow 快照/最近审查/TASK 路径。动态状态只在 handoff prompt 中出现一次。`orchestrator` 仍保留 project + workflow 快照兼容行为。
- **紧凑读取**：`read_memory` 走 `readTeamMemoryView`；默认 `detail=summary`（text >240 截断并附 `textTruncated/textChars`）、隐藏内部字段与 workflow 完整 `issues`、默认排除 project 的 event；`limit`（默认配置 `memoryReadLimit` 或 20）/`offset` 仅作用于 project/consensus，并返回 `paging.layers.{project,consensus}.{total,returned,hasMore,nextOffset}`。`query` 匹配 text/tags/category/kind/id；`includeEvents:true` 才返回事件；`ids:[...]` 或单 `id` 精确匹配并强制返回完整条目（常用于解析切片里的 `{preview; full:<id>}`）；`detail=full` 才附 `path/stats` 与完整 workflow（含 issues）。旧导出 `readTeamMemory` 仍返回完整条目（含事件），供内部/测试使用。
- **handoff prompt 优化**：full 模式下若 TASK.md 已包含 request/background 则不再重复；extraBackground 与 background 规范化空白后去重；`approvedContext` 独立成节 `## 已获用户一次性批准的动作`（仅当角色自己的 grant）。delta 且复用同一角色会话时，request/background/review 的 sha256 上下文哈希未变则只写“（与上一轮相同，见本会话历史）”并记入 `omittedSections`；不是复用会话或无 previousContext 时不省略。Guardian 结论改为紧凑文本（verdict/阶段/轮次、摘要 ≤500、issues 按 blocker→major→minor、comment ≤300、总预算约 1800 字符，超出提示去历史审查目录，完整内容仍在 history）。
- **handoff 指标与配置**：返回 `promptChars/estimatedPromptTokens/systemSliceChars/estimatedSystemTokens/estimatedSystemSliceTokens/omittedSections/memorySliceTokens/roleSessionReset`，prompt 超过 `handoffPromptWarnChars` 时附 `promptWarn`。`roleSessionMaxTurns > 0` 时角色会话使用轮次达到上限后新建会话（`roleSessionReset=true`，`task_mode=delta` 自动提升 full，`task_delta` 仍作为本轮补充注记）；默认 0 保持一直复用。`roleSessions[role].turns` 记录使用次数。

## ⚠️ ResourceIO 边界的刻意偏离（重要）

官方把工作区归为用户资源，要求插件经 `ctx.resources`（ResourceIO，异步、无锁、无原子 rename 原语）读写。本插件把工作区根下的 **`.hana/team-workflow/`** 定性为**插件运行元数据**，统一用 Node `fs` **同步** API + 跨进程文件锁（`.lock` + `Atomics.wait`）+ 临时文件原子 `rename` + `wx` 独占追加历史。

**理由**：团队状态需跨会话共享、随仓库可见，且需同步跨进程锁与原子 rename（ResourceIO 是异步、无锁/rename 原语，二者不可兼得）。

**风险与缓解**：绕过了宿主审计与 ResourceIO 授权边界。范围严格限定为 `.hana/team-workflow/` 目录（除读工作区根 `TASK.md` 生成交接外不读写任何其他用户文件）；`manifest.capabilities` 只声明 `session`/`agent`，不含 `resource.*`。**删除 `.hana/team-workflow/` 即完全还原，无宿主侧副作用。**

## 限制

- 只有会话 `permissionMode=ask` 才有原生人工确认；`auto` 交给 Hana reviewer、`operate` 自动放行。`hitl=on` 的词法硬拦是插件的确定性闸，不依赖 Hana reviewer。
- 角色轮以 Pi 1.7.0 的 `agent_settled` 为整次 run 终态：`turn_end`（每个 assistant turn）与 `agent_end`（之后仍可能重试/压缩/队列续跑）都不再作为完成信号。`agent_end.messages` 只在 `willRetry !== true` 时缓存，最终只返回其中最后一条 assistant 的文本；`agent_settled.aborted===true` 直接 fail-closed。已安装 Hana 1.6.74-beta（Pi 1.7.0）按此语义工作；官方 tag 锁定的 Pi 0.80.3 没有 `agent_settled`，在本插件中会等到超时后 abort 并 fail-closed（无固定延迟回退，详见“宿主契约核对”第 4 条）。
- 角色最终文本由 `agent_end` 的事件 payload 提供，**正常路径完全不读 `session:history`**；仅当 `agent_settled` 到达却没捕获到任何非重试 `agent_end` 时才兜底读一次 history（传 `limit:200`），并取返回列表的最后一条 assistant。官方 history 从旧到新截取最早 N 条（默认 50、上限 200），所以兜底在超长会话仍可能看不到最新消息（返回窗口内最后一条或 fail-closed）；主路径不受该 50/200 上限影响。
- `tool_call` 扩展的 block 语义遵循 Pi SDK 约定（返回 `{ block: true, reason }`）；若未来宿主 Pi SDK 变更该约定，可按 TASK §3.4-R3 回退为把状态机 gate 下沉到工具 `execute`。
- 角色 persona 无法在建 agent 时落库（`HanaAgentCreateInput` 无 `systemPrompt` 字段），改为 `initialFiles["agents"]`（官方 `agents → AGENTS.md` 映射）+ 每轮 `session:send.context.system` 注入。
- 主会话**不注入** system prompt：`extensions/gate.js` 只注册 `tool_call`，不注册 `before_agent_start`，也不读取或返回 system prompt。协议由 `skills/team-workflow/SKILL.md` 静态提供；主 Agent 须在启动/恢复时主动调用 `team-workflow_read_memory` 拉取紧凑记忆视图（默认 summary、事件隐藏）。角色会话的 persona + 静态记忆切片由 `team-workflow_handoff` 经 `session:send.context.system` 注入；动态的 TASK.md/最近审查/workflow 状态只在本轮 handoff prompt 中出现。
- 无 active workflow / 无关会话不进入 gate：`resolveGateContext` 仅在当前 sessionPath 命中 role index 或 main session 映射时才启用，其余完全跳过，不影响普通 git 操作。
- 零运行时依赖：工具与扩展直接使用宿主注入的 `ctx`/`bus`，不 import 裸 `@hana/*` 包。
- 记忆切片是静态规范：角色 system 只注入静态共识/项目事实（event 被排除）；TASK.md、最近审查与 workflow 快照只在每轮 handoff prompt 中出现。主会话仍需主动遵守协议调用 `read_memory`；宿主或模型未加载技能/未调用工具时不会自动兜底。
- token 估算为启发式：`estimateTokens` 按 CJK/ASCII 字符数估算，不是真实 tokenizer；预算只约束注入大小，不保证与模型实际 token 数一致。
- 事件需显式读取：workflow background、approval 用户决定、fast-fix/release 完成等以 `kind=event` 存档；`read_memory` 默认隐藏，需要时 `includeEvents:true`；角色切片永不包含事件（orchestrator 的 workflow 快照是独立结构，不属于条目）。
- consensus 的淘汰策略：默认种子（4 条 `seed:consensus-v1`）固定 pinned、不参与淘汰；手工添加的 consensus 条目默认 normal，按 ≤64 条 / ≤6000 字符淘汰并归档。因此 consensus 一般会保持有界（除非 pinned 条目本身超限）。归档文件位于 `.hana/team-workflow/memory-archive.jsonl`，仅在淘汰时追加；归档失败不阻塞写入，但该次 `stats.archived` 不增加。
- `roleSessionMaxTurns` 默认 `0`：不轮换角色会话，长期复用同一会话；`>0` 时新建会话不继承旧 TASK.md 历史，所以 delta 会自动升级为 full；`roleSessions[role].turns` 是使用次数而非模型回合数。
- 主会话读取默认 summary/分页：旧 `readTeamMemory` 完整视图只保留给内部/测试；工具层默认不返回 `fingerprint/source/seenCount/createdAt`、`stats/path` 与完整 workflow `issues`，需要时用 `detail:"full"` 或 `ids`。

## 宿主契约核对（官方 openhanako v1.6.74-beta + 已安装 server seed）

核对对象：官方 openhanako `v1.6.74-beta` tag 源码，以及本机已安装 HanaAgent `1.6.74-beta` 的 server seed（`%LOCALAPPDATA%\Programs\HanaAgent\resources\seed\server-app-1.6.74-beta.tar.gz` 与 `server-deps-win32-x64-70d5d3684201.tar.gz`，后者内含 Pi 1.7.0）。两者声明的 Pi SDK 版本不同：tag 的 `package.json` / `package-lock.json` 锁定 `@earendil-works/pi-coding-agent@0.80.3`，已安装 seed（`hanako-server@1.6.74-beta`）的 `package.json` 与 `node_modules` 实际为 `1.7.0`；按“已安装 seed 契约优先”，以下 Pi 语义以 `1.7.0` 为准，并保留对版本差异的警惕。

1. **`before_agent_start` 的 `systemPrompt` 是整体替换，不是追加（已据此移除使用）**
   - Pi `1.7.0` `dist/core/extensions/types.d.ts` L1153-1157：`BeforeAgentStartEventResult.systemPrompt` 注释为 “Replace the complete system prompt for this turn. Later handlers observe this exact override.”
   - `dist/core/extensions/runner.js` L1135-1177（`emitBeforeAgentStart`）：L1160-1162 把 `result.systemPrompt` 写入 `currentOptions.forceSystemPrompt`。
   - `dist/core/system-prompt.d.ts` L5-9、L26：`forceSystemPrompt` 是 “Exact full prompt replacement set by a before_agent_start handler”；`sections` 是 “Additional XML-wrapped prompt sections keyed by tag name”。1.7.0 确实在事件上暴露可变的 `systemPromptOptions.sections`（L26、L37-50、L52-56；`types.d.ts` L748-754）。
   - 结论：`{ systemPrompt }` 回退路径会整体替换主会话 system prompt。本插件已删除该 handler 及 `MAIN_PROTOCOL_TEXT` / 记忆切片注入代码，因此不再依赖 `sections`，也避开了 tag（0.80.3）与已安装 seed（1.7.0）在该字段上的潜在差异。
2. **`Bus.subscribe` 支持 `{ sessionPath, types }` 过滤 scope（role-runner 用法成立，已补 scope 测试）**
   - 官方 tag `hub/event-bus.ts` L55-91：`subscribe(callback, filter = {})`，JSDoc 明确 `filter.sessionPath` 只接收该 session 的事件、`filter.types` 只接收这些 `event.type`；L38-53 初始化 `_globalSubs` / `_sessionIndex`；L98-116 `emit(event, sessionPath)` 只通知全局订阅者和匹配 `sessionPath` 的订阅者，L106 做 types 过滤。
   - `core/plugin-context.ts` L198-207 将 `(callback, filter)` 转交 `bus.subscribe(wrapped, filter)`（full-access 下仅拦截 `llm_usage`，不限制其它事件类型）；`hub/index.ts` L149-156 同样透传；`server/loop-bus-handlers.ts` L9-24 是官方消费回调第二参数 `sessionPath` 的实例。
   - 已安装 seed 编译产物：`bundle/index.js` L35572 起（`class VMe` 即 EventBus，含 `_sessionIndex`）；`scripts/chunk-hana-bus-CokbB3m0.mjs` L1099-1126 `subscribe(t, i = {})` 按 `filter.sessionPath` 建索引，L1132 起 `emit` 只遍历全局订阅者 + 目标 session 订阅者。
   - 本插件 `lib/role-runner.js` 在 `session:send` 之前调用 `bus.subscribe(cb, { sessionPath, types: ['agent_end', 'agent_settled'] })`，并在 callback 内按第二参数 `scopedSessionPath !== sessionPath` 二次校验；测试中既用等价 EventBus，也在官方源码可用时直接加载真实 `hub/event-bus.ts` 的 `EventBus` 类验证另一个 session 的 `agent_end`/`agent_settled` 不会唤醒本角色轮，`agent_end` 单独也不收口。
3. **`session:send.context.system` 会生效到角色 session**
   - 官方 tag `hub/index.ts` L525-549：先对 `opts.context` 调 `normalizeSessionTurnContext`（L533-535），再把同一 `opts` 交给 `engine.promptSession(sp, text, opts)`（L540）；返回 `accepted: true`（L544-548）。
   - `core/session-turn-context.ts` L48-72 规范化 context；L136-161 把 `context.system` 作为 `[Hana turn context: system]` 块追加到 system 消息（没有则新建 system 消息）。`core/session-coordinator.ts` L2079-2097 给 session 安装该 context 扩展，L5038 在 prompt 前按 sessionPath 暂存 turn context，L5047 在 prompt 结束后清除（仅本回合生效）。
   - 已安装 seed 编译产物 `bundle/index.js` L364636-364725：`session:send` 先 `_Pe(o.context)` 规范化再用 `n.promptSession(f, s, o)`（L364718）。插件 caller 的 `kind` 为 `"plugin"`，`mc()`（L223391）对 plugin 返回 null，因此走普通 `promptSession` 分支，不经过 app caller 的 `deliverAs` / app 权限分支。
4. **角色轮完成信号：`agent_settled` 是终态，`agent_end` 只提供本次 run 的消息**
   - 事件桥：官方 tag `core/session-coordinator.ts` L2242-2274 的 `session.subscribe((event) => ...)` 把每个 Pi session 事件原样（补 `agentId`）经 `this._d.emitEvent(event, sessionPath)` 发给 EventBus（L2270-2273）；安装版 `bundle/index.js` 的对应订阅同样转发全部事件（含 `agent_end` 与 `agent_settled`）。`hub/event-bus.ts` L98-116 的 `emit` 只按会话与 `types` 过滤，没有额外的事件类型白名单；`core/plugin-context.ts` L198-207 对 full-access 不限制事件类型。
   - Pi 1.7.0 语义（已安装 Hana 1.6.74-beta 的 server-deps，以及 `%TEMP%\pi-coding-agent-1.7.0\package`）：`@earendil-works/pi-agent-core/dist/agent-loop.js` L145-212 在每个 assistant turn（含工具调用中间轮）emit `turn_end`，每次 agent loop 结束 emit `agent_end { messages }`（`messages` 是本次 loop 新生成的消息，含 assistant/toolResult；最后一条 assistant 即最终交付）。`pi-coding-agent/dist/core/agent-session.js` L816 给 `agent_end` 增加 `willRetry`；L1521-1545 表明 `agent_end` 之后仍可能重试/压缩/处理队列/`agent_before_settle` 续跑；真正终态是 `finally` 中 L742-750 发出的 `agent_settled`（payload `{ type: 'agent_settled', aborted }`，不带消息）。安装版 Hana `bundle/index.js` 自己的 run 追踪也以 `agent_settled` 结束 run，注释为：“Pi's settled event closes a run, not agent_end”。
   - 本插件行为：`runRoleTurn` 先订阅 `{ sessionPath, types: ['agent_end', 'agent_settled'] }`，再 `session:send`；回调再次比对 EventBus 第二参 `sessionPath`。收到 `agent_end` 且 `willRetry !== true` 时缓存 `event.messages`（后续非重试 `agent_end` 覆盖；`willRetry === true` 清空缓存并等待重试）；只有收到 `agent_settled` 才收口，`aborted === true` 立即 `{ ok: false }`。最终文本只取缓存消息中**最后一条 assistant**：raw content 数组按官方 `core/message-utils.ts` L47-59 的方式拼接 text block（`join('')`，忽略 thinking/toolCall），Hana history 投影字符串原样使用；最后一条 assistant 无文本时 fail-closed，绝不回退到更早的 assistant 文本。超时仍 `session:abort` + fail-closed；`session_busy` 仍捕获→abort→`{ ok: false }`。
   - `session:history` 仅作兜底：只有 `agent_settled` 到达且未缓存到任何非重试 `agent_end` 消息时才读一次（`limit: 200`），并取返回列表中的最后一条 assistant；正常路径不调用 history。官方 tag `hub/index.ts` L562-595 的 handler 默认 `limit = 50`、上限 200，并从最早到最新收集满 limit 条后 `break`；`core/message-utils.ts` 的 `getBranch()` 也是从根到叶。因此 history 兜底在超过窗口的长期会话仍可能拿不到最新消息（返回窗口内最后一条或 fail-closed），但主路径完全由 `agent_end.messages` 决定，不受 50/200 上限影响。相关测试见 `test/role-runner.test.mjs` 的 multi-turn 工具夹具、`willRetry:true`、目标/其它 session 过滤、`aborted`、`latestAssistantText`，以及“history 只含旧消息（60 条）时仍返回 `agent_end` 新交付”的用例。
   - 旧 Pi 0.80.3 风险：官方 tag 的 `package-lock.json` 锁定 `@earendil-works/pi-coding-agent@0.80.3`；该版本（npm tarball 的 integrity 与 lock 一致）没有 `agent_settled`，且它自己的 `agent-session.js` L685-696 与 L697-720 同样在 `agent_end` 之后做重试/压缩/队列续跑，所以 `agent_end` 不能安全地当作终态。本插件不设固定延迟回退：若在 0.80.3 构建的宿主上运行，`runRoleTurn` 会等到 `timeoutMs` 后 abort 并返回 `ok:false`（默认 900000ms）。**已验证目标为已安装 Hana 1.6.74-beta（Pi 1.7.0）**；真实模型端到端仍未验证。

## 目录结构

```text
hana-plugin-team-workflow/
├── manifest.json            # trust:full-access、minAppVersion:1.6.74-beta、capabilities:["session","agent"]、contributes.configuration(hitl、roleTimeoutMs、memorySliceTokens、memoryReadLimit、handoffPromptWarnChars、roleSessionMaxTurns)
├── tools/                   # 9 个编排工具（team-workflow_ 前缀）
├── agents/                  # 4 个角色 persona 模板（文档参考 + 落库文案源）
├── skills/team-workflow/SKILL.md   # 主 Agent 静态协议
├── extensions/gate.js       # 仅注册 tool_call 硬门（不触碰 system prompt）
├── lib/                     # 纯函数层（workflow-core/store/gate-rules/team-approval/team-memory/role-runner/roles/tool-helpers）
├── test/                    # node:test 纯夹具
├── RELEASE.local.md         # 本地发布记录（仅源码工作区保留，不进 zip）
├── scripts/smoke-official-loader.mjs  # 官方 PluginManager 隔离加载 smoke
└── scripts/pack.mjs         # 零依赖打包 zip（明确排除 RELEASE.local.md）
```

## 安装

1. 设置 → 插件 → 开启「允许全权插件」开关（full-access 插件必须）。
2. 把本目录（或 `dist/hana-plugin-team-workflow-0.2.0.zip`）拖入插件安装区。
3. 配置（可选）：
   - `hitl`：`on` / `off` / `auto`（默认 `on`）。
   - `roleTimeoutMs`：`team-workflow_handoff` 阻塞等待角色整次 run 终态（`agent_settled`）的最大时长（毫秒），范围 `60000..1800000`，默认 `900000`；超时 abort 并 fail-closed。

   - `memorySliceTokens`：角色记忆切片 token 预算（估算），范围 `300..4000`，默认 `1200`；按角色/分组比例分配（见“记忆 v2、切片与 token 优化”）。
   - `memoryReadLimit`：`team-workflow_read_memory` 未显式传 `limit` 时的默认分页大小，范围 `1..100`，默认 `20`。
   - `handoffPromptWarnChars`：handoff prompt 字符告警阈值，范围 `2000..50000`，默认 `12000`；只在返回结果中附 `promptWarn`，不截断 prompt。
   - `roleSessionMaxTurns`：同一角色会话最多复用轮次，范围 `0..50`，默认 `0`（禁用轮换、一直复用）；达到上限后下一次 handoff 新建会话并 `roleSessionReset=true`，delta 自动提升 full。

## 使用（主 Agent 协议）

- 启动/恢复：先调用 `team-workflow_read_memory({ layer: "all" })` 拉取紧凑记忆视图（默认 summary、每层最多 20 条；用 `query/limit/offset/detail` 缩小或展开；事件默认隐藏，需要时 `includeEvents:true`；切片/预览里的 `full:<id>` 用 `ids:[id]` 取全文）。协议见 `skills/team-workflow/SKILL.md`，扩展不会自动注入。
- 启动：`team-workflow_begin({ title, request, change_type, confirmed_small_bug, local_only, background })`。
- 委派：`team-workflow_handoff`（阻塞执行当前角色一轮，自动推进/回环；role 可省略）。
- 状态：`team-workflow_status`；记忆：`team-workflow_read_memory` / `team-workflow_add_memory`。
- 人工节点：`team-workflow_request_approval`（一次性 grant；批准后由 gate 消费放行一次）、`team-workflow_ask_user`（两阶段拍板）。

完整协议见 `skills/team-workflow/SKILL.md`。

## HITL 一次性 grant 行为

- `hitl=on` 时，`extensions/gate.js` 的 `tool_call` 对 `lib/gate-rules.js` 中 `EXTERNAL_PUBLISH_RULES` / `DANGEROUS_RULES` 命中的 shell 命令（`exec_command`、`write_stdin` 及兼容别名）返回 block，并把 `pending` 记录写入 `.hana/team-workflow/approvals.json`。
- 主 Agent 调用 `team-workflow_request_approval` 并通过 Hana 权限管线后，该条变为 `approved`（`lastOutcome: "allowed-once"`）。
- 同一 `mainSessionId` / `role` / `toolName` / 归一化 `command` 再次触发 `tool_call` 时，`extensions/gate.js` 先调用 `consumeApprovalGrant`：指纹命中则将该条置为 `consumed`（写入 `consumedAt`，`lastOutcome: "allowed-once"`）并直接放行这一次（不新建 pending、不返回 block、不修改 workflow state）；未命中才新建或复用 pending，并返回带 `[approval-id]` 的 `TEAM_HITL_APPROVAL_REQUIRED`。
- grant 用后即消费：再次执行相同命令会重新被拦截并新建 pending（旧条保持 `consumed`），必须重新获批。命令按 `normalizeCommand` 语义匹配（CRLF→LF、去首尾空白、连续空格/Tab 合并为一个空格）；`mainSessionId`、`role`、`toolName` 须精确一致（主会话/未登记角色的 `role` 记为 `orchestrator`）。
- `PASS_REQUIRED`（未通过 Guardian 实施阶段终审 pass 时的 `git commit`/`tag`/`push`/对外发布）是独立门槛，走不带 `classification` 的早返回分支，既不消费也不放行任何 grant；角色边界拦截（例如 Guardian 禁 shell、禁写）同理。
- `team-workflow_handoff` 的 `approvedPromptContext` 只选取当前角色自己的 approved grant（按 `mainSessionId` + `role` 过滤），作为独立小节“已获用户一次性批准的动作”附给该角色原样重试一次；其它角色的 prompt 不显示该命令。该重试能真正执行，依赖上述 gate 消费逻辑。

## 验证

```bash
# 单元 + 集成测试（纯夹具，不触碰 ~/.hanako / 参考项目 / 运行中 HanaAgent）
node --test --test-isolation=none test/*.test.mjs

# 官方 PluginManager 隔离加载 smoke（Node ≥ 22 类型剥离，直接 import 官方 .ts）
# 需设置 HANA_OFFICIAL_ROOT 指向官方 tag 根（含 core/plugin-manager.ts），否则自动在 %TEMP% 下查找
node scripts/smoke-official-loader.mjs

# 打包（源码目录下运行；输出 dist/hana-plugin-team-workflow-<manifest.version>.zip，当前 0.2.0，共 38 个分发文件（含根 LICENSE 与 .gitignore）；pack.mjs 已随 zip 分发，解压后也可重打包）
node scripts/pack.mjs
```

> 打包边界：zip 只含运行时代码、`skills`/`agents`、README 与测试夹具，不含 `node_modules`、`test/results`、`dist` 及任何本机状态或临时目录；`RELEASE.local.md` 是源码工作区内的本地发布记录，由 `pack.mjs` 显式排除，不随 zip 分发。该记录中的 sha256 只对应那次本地构建产物；打包时间戳参与 zip 字节，重新运行 `node scripts/pack.mjs` 会生成新的 sha256。

> 环境限制：部分受限沙箱禁止 Node test runner 派生子进程（`spawn EPERM`），`node --test test/*.test.mjs` 会失败；请改用 `--test-isolation=none` 或逐文件运行。136 个测试用例在纯夹具下全部通过，官方隔离加载 smoke `status=loaded`。

测试结果证据写入 `test/results/p0-spike.md`。
