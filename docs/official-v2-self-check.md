# 扩展自检

适用版本：0.1.8。依据 OpenHanako 官方 [贡献指南](https://github.com/liliMozi/hana-marketplace/blob/5c3a1875c50b6868e30f026c639315c644e20fa6/CONTRIBUTING.md) 和 [自检规范](https://github.com/liliMozi/hana-marketplace/blob/5c3a1875c50b6868e30f026c639315c644e20fa6/skills/market-self-check/SKILL.md)。

## 已验证

- manifest v2、整页入口、图标、封面及运行文件完整性。
- 固定 SDK 版本、文件 SHA256 和许可证。
- 独立 CI 构建、ZIP 解压和摘要校验；无本机宿主构建依赖。
- 加密快照、冲突检测、连接配置加密存储及清除的自动化测试。
- 实机安装、RPC、模型目录读取、本地加密备份及解密比较。

## 待验收

- GitHub 上传、跨设备恢复、连接配置跨重启保存及当前版本界面。
- 普通 API Key 类型识别和官方凭据使用约束；不迁移 OAuth 或会话凭据。
- 官方市场打包器尚未接入，当前安装包仅供本地安装，不属于官方市场发布产物。

## 权限与数据

仅申请模型目录及供应商凭据读取权限；不调用模型、不直接修改宿主数据、不开放模型工具。网络范围限定为 api.github.com；远端只存储加密快照。本地连接信息加密存储，密钥与密文同处扩展私有目录，不等同于系统钥匙串。第三方 SDK 来源及许可证单独记录。
