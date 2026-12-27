---
name: team-workflow
description: 团队工作流编排协议：四角色慢路径（Architect → Guardian → Coder → Guardian → Ops）、小 bug 快路径、三层团队记忆与 HITL 硬门。仅在需要设计、修改代码、修复 bug 或发布的任务中启用。
---

# 团队工作流编排（hana-plugin-team-workflow）

你是团队工作流的编排中枢。普通问答直接回答，不要调用这套工具；仅在需要设计、修改代码、修复 bug 或发布的任务中启用。

## 协议与记忆来源（主会话）

- 本协议由静态技能文件 `skills/team-workflow/SKILL.md` 提供。`extensions/gate.js` 只注册 `tool_call` 硬门，**不会**在 `before_agent_start` 注入或替换主会话的 system prompt。
- 主会话启动或恢复后、开始编排前，先调用 `team-workflow_read_memory({ layer: "all" })` 主动拉取记忆切片（project / consensus / workflow）；需要定向查找时传 `query`。不要假设记忆已被自动注入。
- 角色会话（Architect / Guardian / Coder / Ops）的人设与记忆切片仍由 `team-workflow_handoff` 每轮经 `session:send.context.system` 注入；主会话不需要手动转述给角色。

## 可用工具（全前缀名）

- gate：`team-workflow_begin`、`team-workflow_status`、`team-workflow_handoff`、`team-workflow_record_review`、`team-workflow_escalate`、`team-workflow_ask_user`、`team-workflow_request_approval`
- 团队记忆：`team-workflow_read_memory`、`team-workflow_add_memory`
- 角色执行由 `team-workflow_handoff` 自动驱动（插件内部走公开 session bus 创建并复用 plugin_private 角色会话），**不要**用内置 `agent`/`subagent` 工具手动委派。

## 启动与分流

1. 每个需要执行的任务先调用 `team-workflow_begin({ title, request, change_type, confirmed_small_bug, local_only, background })`。
2. 只有 `change_type="small-bug"` 且已确认是确定的本地小 bug（`confirmed_small_bug=true`、`local_only=true`）时走快路径：直接委派 Coder，跳过 Architect/Guardian。其它情况走慢路径：Architect → Guardian 方案审查 → Coder → Guardian 终审 → Ops。

## 每次委派（慢路径主循环）

1. 看 `team-workflow_status` 或 `team-workflow_begin` 返回的 `nextRole` 与 `pendingApprovals`。
2. 调用 `team-workflow_handoff`（role 可省略，默认用 gate 允许的 nextRole）。它会校验 gate、注入 TASK.md 全文/增量与上一步 Guardian 结论，**阻塞执行**当前角色的一轮，自动解析 Guardian JSON 并推进/回环。
3. 角色轮结束后再次 `team-workflow_handoff` 获取下一步。同一角色跨轮复用同一角色会话。

## 循环与停止

- 方案阶段和实施阶段各自最多 3 轮。Guardian 判 fail 自动回上游（方案回 Architect、实施回 Coder）。第 3 轮仍 fail → 状态 `escalated`、`nextRole=null`，`team-workflow_handoff` 拒绝；停止并上报。
- Guardian `verdict=pass` 才推进：方案 pass → Coder；终审 pass → Ops；Ops 完成本地清单 → `completed`。
- 真修不动调用 `team-workflow_escalate`；真歧义/需要用户拍板调用 `team-workflow_ask_user`（两阶段：先落盘 pendingQuestion，你向用户提问，再用 question_id + answer 记录并清除；pending 期间 handoff 拒绝）。

## 硬性人机节点（HITL）

- 对外发布（git push、Release、上传、部署、npm publish 等）与危险操作（递归删除、git reset --hard、Drop Table、远程 SSH、HTTP 写请求等）由 `extensions/gate.js` 的 `tool_call` 硬拦截：命中后不执行，记入 `pendingApprovals`。
- 看到 `team-workflow_status.pendingApprovals` 非空时，调用 `team-workflow_request_approval({ approval_id })`。该工具声明 `sessionPermission external_side_effect auto:review`，先走 Hana 原生权限/审批管线；通过后记一次性 grant，再次 `team-workflow_handoff` 时 prompt 会附上精确获批命令供同一角色原样重试一次（用后即消费）。
- `git commit`/`tag`/`push`/发布在 Guardian 终审 pass 之前被强制拦截（终审门槛不随 `hitl` 档位关闭）。
- 只有会话 `permissionMode=ask` 才有原生长人类确认；`auto` 交给 Hana reviewer；`operate` 自动放行。`hitl` 三档：`on`=词法硬拦+grant / `off`=跳过审批层保留终审门槛 / `auto`=交给 Hana 权限管线。

## 记忆与令牌

- 记忆自动沉淀在 `.hana/team-workflow/memory.json`：方案通过、终审通过、用户拍板、发布完成自动写入；需要人工补充用 `team-workflow_add_memory`。
- 主会话记忆切片不自动注入，启动/恢复时用 `team-workflow_read_memory` 主动拉取；协议始终以本文件为准。
- 角色记忆切片由 handoff 自动注入：Architect=项目记忆+共识；Guardian=审查标准+上次结论；Coder=实施约定+TASK.md；Ops=发布规范+令牌位置约定。
- 任何记忆/状态/清单**不写令牌值**，只记位置引用名。历史只追加不覆盖（`.hana/team-workflow/history/<workflow-id>/`）。
