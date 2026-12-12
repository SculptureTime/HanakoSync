# HanakoSync

HanakoSync 是一款面向 [OpenHanako](https://github.com/liliMozi/openhanako) 的独立配置备份与同步扩展。通过 GitHub 私有仓库保存端到端加密的配置快照，方便在不同设备之间迁移模型配置。

> 当前为开发预览版，支持模型备份与手动恢复，尚不支持完整自动双向同步。

## 功能

- 读取本地模型目录，按供应商展示模型。
- 按需备份普通 API Key。
- 生成、导入和验证加密快照，比较本地与远端模型列表。
- 通过 GitHub 私有仓库上传和拉取快照，检测远端版本冲突。
- 加密保存本地连接配置，支持手动恢复凭据。
- 独立管理页面及宿主运行时自检。

## 安装

适用宿主：OpenHanako 1.6.60-beta（v2 App）。

1. 前往 [Actions 构建产物](https://github.com/SculptureTime/HanakoSync/actions/runs/48946189257)，下载 `HanakoSync-install`。
2. 解压下载的外层 ZIP，找到 `HanakoSync-v0.1.8-install.zip`。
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

- 模型配置暂不支持自动写回宿主，需手动恢复。
- 当前同步模型 ID 列表，尚未覆盖所有模型参数、助手、角色、全局设置、Skills、扩展及聊天记录。
- 当前采用整份快照更新，不支持自动双向合并。
- 已验证扩展安装、模型目录读取及本地加密解密；远端上传及跨设备恢复仍需进一步验收。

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
