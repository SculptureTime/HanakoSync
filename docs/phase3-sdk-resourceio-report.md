# Phase 3：官方 SDK 适配修复与 ResourceIO 最小化验证记录

适用版本：`0.1.13`（分支 `feat/full-bidirectional-sync`）

## 1. 真实宿主验证与模拟测试边界

### 已在真实 HanaAgent 1.6.60-beta 宿主实机验证
- `models.listAvailable`（16 个模型，18 项元数据字段）
- `agents.list({ scope: "all" })`（5 个助手）
- `roles.list({ scope: "all" })`（0 条角色，确认无 `roles/` 目录）
- `sessions.list({ scope: "all" })`（557 条会话）
- `ctx.resources` 与 `ctx.tools` 存在性及 `stat` / `list` 真实返回结构
- Node.js FS 访问宿主 `.hanako` 触发 `ERR_ACCESS_DENIED`（确认进程级沙箱硬隔离）

### 本版（v0.1.13）基于真实宿主 `bundle/index.js` 签名修复，待实机复测
- `ctx.resources.read` 返回 `{ content: Buffer | SerializedBuffer, filePath, resource, resourceKey, version }` 的 UTF-8 解码与 JSON/YAML/中文往返校验
- `ctx.resources.writeExpectedVersion` 在版本匹配写入成功、版本不匹配返回 `{ ok: false, conflict: true }`（不抛异常）以及冲突后内容不变校验
- 模拟封存文件（`HANA-SECRET-<n>.`）安全闸验证与外部空目录/符号链接/Junction 校验
- 三个只读助手工具（`hanako_sync_status`、`hanako_sync_compare`、`hanako_sync_preview`）实机对话触发
- `agents.updateConfig({ agentId, scope: "all", partial })` 写前快照 + 返回值检查 + 回读校验 + 失败补偿

### 明确保持禁用（未进入真实写回阶段）
- 真实宿主供应商配置文件（`provider-catalog.json`、`models.json`、`added-models.yaml`）自动写回
- OAuth / 账号绑定凭据与 `auth.json` 同步

## 2. v0.1.13 核心修复摘要

1. **ResourceIO 真实签名适配（[resource-probe.js](file:///d:/work/HanakoSync/lib/resource-probe.js)）**：支持 `Buffer` / `Uint8Array` / IPC 序列化 `SerializedBuffer` 解码；按真实 `{ ok: false, conflict: true }` 与异常双路径判定版本冲突，补充正确版本写入与冲突后内容不变校验；外部目录校验规范路径、非空目录与符号链接/Junction 拦截。
2. **三层能力分离（[hana-1.6.60.js](file:///d:/work/HanakoSync/lib/host/adapters/hana-1.6.60.js)、[index.js](file:///d:/work/HanakoSync/index.js)）**：独立检测 SDK / ResourceIO / Node FS 能力，区分 `manifest` 声明、历史账本残留授权与当前有效权限，移除误导性的 `app/runtime.local-machine` 提示。
3. **快照完整性与会话全量读取**：移除 `sessions` 200 条硬截断，支持分页与上限 `partial` 标记；未知返回结构或 SDK 返回 `{ error }` 时标记 `failed` 且禁止回退到文件系统；首次上传过滤移入 `mergeSnapshots` 公共核心。
4. **SDK 写回事务与模型加载状态**：`agents.updateConfig` 检查返回值并回读校验，失败时补偿回退或标记 `RECOVERY_REQUIRED`；`sync.verifyModelLoad` 严格区分 `verified` / `unverified` / `user_acknowledged`。
5. **助手工具隔离**：默认排除 `sessions`/`skills`，助手预览编号（`assistant-preview-*`）与 `sync.commit` 可执行计划池完全隔离。
6. **跨平台工程校验**：新增 [.gitattributes](file:///d:/work/HanakoSync/.gitattributes) 固定 `vendor/hana-sdk/**` 为 LF，Windows 与 Linux CI 均通过完整 SHA-256 字节校验。
