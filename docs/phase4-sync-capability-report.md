# 第四阶段：跨设备配置同步能力矩阵与技术报告（v0.1.14）

适用版本：`0.1.14`（分支 `feat/full-bidirectional-sync`）
目标宿主：OpenHanako / HanaAgent `1.6.60-beta`

## 1. 分数据域能力矩阵与技术依据

| 数据域 | 真实数据源 | 读取方式 | 写回/恢复方式 | 验证方式 | 实机状态 | 限制与兜底方案 |
| --- | --- | --- | --- | --- | --- | --- |
| 模型列表与完整参数 | `models.listAvailable` (`model:list`) | 官方 SDK（`app/models.read`） | 加密备份 + 手动恢复 | 模型加载验证（`model-load-only`） | **已实机验证读取**（7 供应商 / 16 模型 / 18 参数字段） | 宿主 App SDK 无用户级 provider 写口；不绕过沙箱直接写真实 `provider-catalog.json` |
| 普通 API Key | `provider:credentials` | 官方 SDK（`app/provider.credentials.read`，按供应商勾选） | 加密备份 + 手动短暂显示恢复 | 仅对比存在状态，不回显明文 | **已实机验证授权与 OAuth 跳过** | OAuth access/refresh token 永不同步；宿主机启用 `HANA-SECRET-` 封存后跨设备不可读，遇到封存直接拒绝覆盖 |
| 助手（Agents） | `agents.list/profile/config({scope:"all"})` | 官方 SDK（`app/agents.read`） | 官方 SDK `agents.updateConfig({agentId,scope:"all",partial})` + `agents.create` | 写前取快照 + 写后 SDK 回读验证 + 失败补偿回读 | **已实机验证读取**（5 助手）；SDK 写入事务已在模拟测试中验证 | `agent:create` 创建的为 `plugin_private` 助手，非顶层用户助手；已有助手配置更新走官方语义接口且与 Node FS 解耦 |
| 角色（Roles） | `roles.list/get({scope:"all"})` | 官方 SDK（`app/agents.read`） | 只读同步对比 | SDK 只读投影 | **已实机验证读取**（0 条，确认无 `roles/` 目录） | App SDK 无角色创建/更新写口 |
| 全局设置（Settings） | `user/preferences.json`（过滤 `workspace_ui_state` 与设备窗口态） | 白名单可移植过滤（`sanitizePortablePreferences`） | 暂保持禁用（仅模拟环境可写） | — | **模拟测试已验证过滤**；真实写回保持禁用 | App 侧无 `update_settings` 语义写口；`workspace_ui_state` 含本机路径与 `mountId`，已强制剥离 |
| 扩展清单（Extensions） | `extensions/installs.json`（过滤 `location`/`approval`） | 白名单可移植过滤（`sanitizePortableExtensionRecord`） | 暂保持禁用 | — | **模拟测试已验证过滤**；真实写回保持禁用 | `POST /api/extensions/*` 对 App 不可达，不覆盖其他扩展凭据与本机批准记录 |
| Skills | `skills/` | 默认关闭，需用户显式勾选 | 暂保持禁用 | — | 默认关闭 | 含可执行脚本，需显式确认 |
| 聊天记录（Sessions） | `sessions.list/history({scope:"all"})` | 官方 SDK（`app/sessions.read`，默认关闭，支持全量/分页读取） | 暂保持禁用（无整会话导入 API） | — | **已实机验证读取**（557 条） | 默认不读取，助手工具默认排除 |

## 2. 第四阶段（v0.1.14）核心修复

1. **SDK 与文件系统彻底解耦**：移除 `executeSyncCore`、`executeRestoreCore`、`applySnapshotToHost` 对全局 `compatibility.compatible` 的强绑定，按数据域独立校验 `domainCapabilities[domain].write`。即使 Node FS 返回 `ERR_ACCESS_DENIED`，官方 SDK 支持的 `agents` 恢复仍可正常执行；UI 分别展示 SDK / ResourceIO / Node FS 三层通道与分域读写能力。
2. **SDK 写回事务与补偿闭环**：已有助手写入前必须成功获取有效写前快照（否则拒绝写入）；将当前正在写入的助手与此前已写入的助手一并纳入补偿清单，补偿后必须重新调用 `agents.config` 回读验证；未确认全部恢复成功绝不标记 `ROLLED_BACK`，而是标记 `RECOVERY_REQUIRED`。
3. **首次上传全数据域预览与参数校验**：`mergeSnapshots` 在 `!remote` 时遍历全部 `complete` 数据域生成 `planItems` 与统计；`normalizeDomains` 支持 `models` -> `providers` 别名映射，并拒绝任何未知数据域参数。
4. **四态模型加载状态持久化**：在加密基准库中持久化 `modelLoadStatus`（`not_required` / `unverified` / `user_acknowledged` / `verified`），人工确认后再次查询仍返回 `user_acknowledged` 与 `modelLoadVerified: false`，不会误报为真实验证成功。

## 3. 已实机验证 vs 仅模拟测试边界

- **真实 HanaAgent 1.6.60-beta 已实机验证**：`models.listAvailable`、`agents.list`、`roles.list`、`sessions.list`（557 条）、`ctx.resources` 内部与外部独立目录 8/8 验证、`writeExpectedVersion` 版本匹配与冲突返回对象、三个只读助手工具（`hanako_sync_status` / `hanako_sync_compare` / `hanako_sync_preview`）及 `executable=false` 隔离。
- **仅在自动化模拟测试中验证（尚未在真实宿主写入验证）**：`agents.updateConfig` / `agents.create` 写回与补偿回读、可移植全局设置/扩展过滤、四态模型加载持久化、首次上传全数据域预览。
- **明确禁用**：真实宿主 `provider-catalog.json` / `models.json` / `added-models.yaml` / `auth.json` 自动写回、OAuth 凭据迁移。
