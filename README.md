# HanakoSync

HanakoSync 是一款面向 [OpenHanako](https://github.com/liliMozi/openhanako) 的独立配置备份与同步扩展。通过 GitHub 私有仓库保存端到端加密的配置快照，方便在不同设备之间迁移模型配置。

> 当前为开发预览版，支持模型与全量配置加密同步、自动写回宿主及三方自动双向合并（面向本地安装场景）。

## 功能

- 读取本地模型目录与完整模型参数，覆盖助手（Agents）、角色（Roles）、全局设置、Skills、扩展配置及聊天记录。
- 按需备份普通 API Key，自动跳过 OAuth、登录会话或账号绑定凭据。
- 生成、导入和验证 v2 压缩加密快照（兼容 v1 快照），支持全量数据域差异对比。
- 支持一键自动写回宿主（自动恢复），写入前在扩展私有目录自动留存最近 5 份回滚备份，同时保留手动查看凭据作为兜底。
- 支持基于加密基准快照的自动双向三方合并（存在冲突时手动选择 / 本地优先 / 远端优先），支持两阶段预览确认与逐项选择（保留本地 / 采用云端 / 跳过）。
- 恢复前自动创建加密备份（保留最近 5 份，支持历史回滚），写入失败自动回滚并校验结果；检测到未完成事务时阻断后续修改操作。
- 通过 GitHub 私有仓库上传和拉取快照，检测远端 SHA 版本冲突。
- 加密保存本地连接配置与合并基准状态，提供独立管理页面及宿主运行时自检。

## 安装

适用宿主：OpenHanako 1.6.60-beta（v2 App）。

1. 前往本仓库 [Actions 构建产物](https://github.com/SculptureTime/HanakoSync/actions) 下载最新构建的 `HanakoSync-install`。
2. 解压下载的外层 ZIP，找到 `HanakoSync-v0.1.12-install.zip`。
3. 在 OpenHanako 的扩展市场选择「本地安装」，导入该安装包。
4. 安装完成后，从左侧导航栏打开 HanakoSync。

请使用构建生成的安装包，不要直接安装 GitHub 源码 ZIP 或 Actions 的外层压缩包。当前尚未发布正式 Release。

## 使用

1. 创建并初始化一个 GitHub **私有仓库**，用于保存加密快照。
2. 在 [GitHub Token 设置](https://github.com/settings/personal-access-tokens/new) 中创建 Fine-grained Token，仅授权该数据仓库，设置 Contents 为 Read and write、Metadata 为 Read。
3. 在 HanakoSync 中填写仓库地址（`owner/repo`）、Token 和至少 16 字符的同步密码。
4. 刷新模型目录。默认仅备份模型列表；如需备份 API Key，请明确勾选允许迁移的普通 API Key 供应商。
5. 点击「拉取并比较」，确认远端状态后上传加密快照。
6. 在另一台设备上使用同一个数据仓库和同步密码拉取快照，根据提示手动恢复模型及凭据。

也可以直接生成加密备份，通过密文进行离线迁移，无需 GitHub。

## 安全与隐私

- 快照使用 AES-256-GCM 和 scrypt 密钥派生，GitHub 仅接收密文；同步密码不会上传。
- 网络请求仅访问 `api.github.com`，拒绝公开数据仓库及重定向。
- 本地连接配置加密保存在扩展私有数据目录。密钥与密文保存在本机，并非系统钥匙串；请勿共享该目录。
- 默认不读取 API Key；不支持迁移 OAuth、登录会话或账号绑定凭据。
- 手动恢复时，选中的 Key 仅在本地短暂显示。
- 远端更新使用 SHA 冲突检测，避免覆盖其他设备刚上传的快照。

Git 历史会保留旧密文。请妥善保管同步密码；若密码泄露，建议轮换已备份的 API Key。

## 当前限制

- 自动写回与全量数据域同步通过读写本机 `HANA_HOME`（默认 `~/.hanako`）与官方 SDK 协同实现，适用于本地信任安装；写回模型或全局设置后建议重启宿主使配置完全生效。
- 不迁移 OAuth、登录会话或账号绑定凭据，也不包含二进制附件和大体积缓存文件。
- 已完成单元测试与双端双向合并模拟测试；真实宿主跨设备恢复仍需在实机进一步验收。

## 开发与构建

需要 Node.js 22 或以上版本。独立构建不要求预装 OpenHanako。

```bash
npm ci
npm test
npm run build:hanako
```

构建完成后，安装包及 SHA256 校验文件位于 `release/` 目录。

SDK 运行文件随源码提供，并在构建时校验完整性。第三方 SDK 许可与来源见 [SDK 许可证](vendor/hana-sdk/LICENSE) 和 [来源记录](vendor/hana-sdk/SDK_PROVENANCE.json)。

## 反馈

欢迎通过 [Issues](https://github.com/SculptureTime/HanakoSync/issues) 提交问题和功能建议。请勿在反馈中包含 Token、API Key、同步密码或其他敏感信息。
