# HanakoSync

OpenHanako v2 App：模型目录及明确选中的供应商 API Key 的端到端加密备份、GitHub 私有仓库同步和手动恢复。

> v0.1.4 开发预览，尚未在实际 Hanako 宿主验证。不是完整自动同步：宿主配置写入 API 尚未确认，不支持助手、全局设置、扩展、Skills 或聊天记录同步。

## 安装与使用
1. 当前开发分支尚未提供通过官方打包及实机验收的安装包；不要将源码 ZIP 当作安装包。
2. 授权模型列表和供应商凭据读取，刷新模型目录。默认不备份 Key；仅勾选你拥有且允许迁移的普通 API Key，不迁移 OAuth/session/token。
3. 创建并初始化私有数据仓库。创建仅授权该仓库的 fine-grained PAT：Contents Read and write，Metadata Read。
4. 输入仓库、PAT 和至少16字符的强同步密码，拉取比较后确认上传。另一台电脑使用相同密码拉取，按界面提示手动恢复。
5. 也可生成加密快照并离线复制密文。

## 安全设计
- AES-256-GCM，scrypt N=65536,r=8,p=1，随机 salt 与 nonce；加密核心不依赖第三方运行库。
- 仅连接 api.github.com，拒绝重定向和公开仓库。PAT 与同步密码不保存；模型 Key 默认不读取。
- GitHub 仅保存密文，使用内容 SHA 防止覆盖并拒绝意外删除远端已有 Key。当前是整份快照替换，不做双向合并。
- 手动恢复时 Key 在卡片短暂显示，不要将明文复制到仓库、日志或聊天。历史密文仍保留；密码泄露时应轮换模型 Key。
- 不直接读写宿主目录，不开放模型工具，不调用模型，不运行子进程。

## 测试
Node >=20，无需安装依赖，执行 `npm test`。使用虚构凭据、模拟 GitHub 和宿主，真实宿主及网络仍需验证。

参考：[OpenHanako v2 App 实例](https://github.com/openhanako-labs/openhanako-bilibili-intake)。

## 1.6.60-beta SDK 适配

依据 1.6.60-beta 本机分发 SDK 契约：网络使用 `ctx.network.fetch`，模型目录采用无参 `ctx.models.list()`。新增卡片只读运行时自检（Node 版本、模型字段名、数量、自身权限、网络接口存在性），不读取凭据或访问网络。

宿主 SDK 没有原生聊天供应商写入接口、全局设置读写接口或系统钥匙串接口；模型恢复只能人工录入。助手部分字段另有公开 API，尚未实现。仅请求头凭据暂不支持；已拒绝可识别的 OAuth / 账号绑定凭据，但公开凭据返回结构不保证提供认证类型，仍需用户只选择自己确认的普通 API Key。不要同步登录、OAuth 或其他会话凭据。真实宿主安装、卡片路由及联网仍需验证。

### 安装包修复 (0.1.2)

补充 `contributes.cards[0].face.image` 与 `ui/face.svg`；ZIP 必须包含这些文件，manifest 位于 ZIP 根目录。请使用打包好的安装 ZIP，不必 npm install。新增安装资源静态校验测试；真实宿主加载仍需验证。

### 0.1.3 安装修复

应用图标 `icon: assets/icon.png` 与卡片封面 `face.image: face.svg` 是两个独立的资源声明。安装包包含两者；测试校验 PNG 文件头、尺寸、卡片封面与入口文件。尚未使用真实宿主 SDK 安装校验器。


## 0.1.4 — 对齐已运行的 GithubActionsManager

- `realization: page` / `siteNavEntry: true` / `pageIcon`，改为左侧入口与整页管理。
- 前端使用官方 SDK 的 `hana.ready()`、`hana.api.fetch('health'/'rpc')`，不再手写鉴权。后端保留审计报告中已声明的原生 App context 模型与凭据查询，新增无权限依赖的健康检查及分项自检。
- 自检区分模型权限、总线、接口不可用等问题；仅返回安全错误分类，不回显原始宿主异常。模型凭据读取仍需用户明确授权，绝不绕过权限。
- 当前版本仍不自动写回模型配置。

## 官方 v2 开发规范与独立打包（开发中）

参见 [AGENTS.md](AGENTS.md) 和 [官方规范自检](docs/official-v2-self-check.md)。SDK / packer 来源和完整性证据记录在 release-toolchain.json。禁止扫描本机 HanaAgent、用户数据目录或已安装扩展获取 SDK；旧 Build-Install 脚本已停用。

运行 npm test 可执行本地模拟测试。运行 npm run check:release 可查看发布阻塞原因；当前明确返回失败，不生成安装包。待 GithubActionsManager 独立构建与实机验收通过，并确认官方 SDK / packer 的获取、许可及版本后，再接入正式构建。此分支不发布 Release，不合并 main。
