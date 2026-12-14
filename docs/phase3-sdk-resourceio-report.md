# Phase 3：官方 SDK 适配修复与 ResourceIO 最小化验证记录

适用版本：`0.1.12`（分支 `feat/full-bidirectional-sync`）

## 1. 本阶段已修复的 SDK 适配问题

- `agents.list` / `agents.profile` / `agents.config` 统一传入 `scope: "all"`，并正确解析 `agent:config` 返回的 `{ config }` 与 `{ error }` 联合结构。
- `agents.updateConfig` 修正为官方签名 `{ agentId, scope: "all", partial }`（不再错误传 `config`）。
- `roles.list` / `roles.get` 与 `sessions.list` / `sessions.history` 统一传入 `scope: "all"`，采用 SDK First 原则，不再依赖本机不存在的 `roles/` 目录。
- 数据域状态完整区分 `complete`（含空数据）、`excluded`、`partial`、`failed`、`denied`、`unsupported`，自检接口在用户已授权对应能力时输出脱敏错误码、字段结构与数量。
- 移除不必要的 `app/provider.models.manage` 与 `app/runtime.local-machine` 权限声明，按实际用途声明 `app/resources.read`、`app/resources.write` 与 `app/tools.expose-to-model`。

## 2. ResourceIO 最小化验证（仅模拟文件）

- 新增 [resource-probe.js](file:///d:/work/HanakoSync/lib/resource-probe.js) 与 `probe.resources` RPC，在界面「宿主运行时自检」面板提供独立测试按钮。
- 默认仅在扩展自身 `dataDir/resource-probe/` 内读写模拟 JSON/YAML/UTF-8 中文文件，可选传入独立空白测试目录验证 `app/resources.read|write` 授权与未授权错误码；硬拒绝 `.hanako` 根及 `auth.json`、`provider-catalog.json`、`models.json`、`security/` 等受保护真实路径。
- 验证 `writeExpectedVersion` 版本不匹配拒绝行为，以及 `HANA-SECRET-<n>.` 封存文件安全闸（`isSealedCredentialContent` / `assertNotSealedContent`）。
- **边界声明**：模拟文件验证通过仅证明 `ctx.resources` 基础读写行为，**不代表真实宿主供应商配置文件可安全自动写回**。

## 3. 普通 API Key 备份与封存限制核对结论

- `provider:credentials` 仅返回普通 API Key 或 OAuth access token，绝不返回 refresh token；HanakoSync 在 `collect()` 中识别 `oauth`/`accessToken`/`refreshToken`/`accountId`/`authType === 'oauth'` 并自动跳过，仅备份用户勾选的普通 API Key。
- 宿主在启用凭据封存后，文件首字节为 `HANA-SECRET-<n>.`，本机密钥封存后跨设备不可读；本版本增加封存前缀检测，遇到封存文件直接拒绝读取或明文覆盖。
- 宿主目前未在 App SDK 暴露供应商写入或全局重载接口，真实供应商自动写回仍保持禁用状态，保留加密备份与手动恢复兜底。

## 4. 助手联动（仅只读/预览）

- 通过 `ctx.tools.register` 注册三个 `sessionPermission: { readOnly: true }` 工具：`hanako_sync_status`、`hanako_sync_compare`、`hanako_sync_preview`。
- 仅返回脱敏计数、状态与计划编号，不返回原始配置、API Key、GitHub Token 或同步密码；不注册任何写工具，代码库中不调用 `respondApproval`。

## 5. 三个遗留问题修复

1. 首次上传（空仓库）通过 `filterCompleteDomainsForFirstPush` 过滤所有非 `complete` 数据域。
2. `snapshotFingerprint` 纳入 `scope` 与 `domainStatus`。
3. `sync.verifyRestart` / `sync.verifyModelLoad` 明确标记为 `verificationScope: "model-load-only"`，仅验证模型列表已加载，不宣称全部配置已生效。
