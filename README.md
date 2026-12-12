# HanakoSync

Hanako v2 App，模型目录及用户明确选中的普通 API Key 加密备份、GitHub 私有仓库同步和手动恢复。v0.1.8 是本地安装预览，尚未完成本扩展真实宿主验证，不是完整自动双向同步。

## 独立构建

Node.js >=22；无需安装 HanaAgent，也不从本机提取 SDK。

```sh
npm ci
npm test
npm run build:hanako
```

生成 release/HanakoSync-v0.1.8-install.zip 和 SHA256SUMS.txt。Actions 构建产物可下载；源码 ZIP 不是安装包。与已实机验收的 GithubActionsManager aa31b95c 一样，使用固定官方 SDK 子集、defineApp、hana.api.fetch 和 fflate ZIP（顶层 hanako-sync/）。SDK 字节对照参考仓库，按原始 provenance SHA256 逐项校验，保留 Apache-2.0 LICENSE。SDK 来源与许可依据由参考项目记录，未独立核对上游发行包。官方市场打包器尚未接入，不生成官方 entry.json，不自动发布或投稿。

## 使用及限制

从 Hanako 应用管理本地安装构建 ZIP，授权模型读取，在左侧导航打开 HanakoSync 完整页面，先执行只读自检。备份 API Key 需额外授予 app/provider.credentials.read，并明确选择普通 API Key。SDK 无法可靠识别所有 OAuth 凭据，禁止选择登录态、账号绑定、OAuth 或 session token；本版本先用虚构测试供应商做实机验收，不建议使用生产凭据。全局配置和模型供应商没有已确认的写接口，仅支持手动恢复；助手、Skills、聊天等不在当前范围。

## 权限及数据

- app/models.read：模型目录；app/provider.credentials.read：按选择读取供应商凭据。不会调用模型、暴露模型工具或读写宿主文件。
- 仅访问 api.github.com：使用限定仓库的 fine-grained PAT（Metadata Read、Contents Read and write）检查私有仓库、上传下载加密快照。拒绝重定向。PAT、仓库名和同步密码可加密保存到本机扩展私有数据目录，密码不上传 GitHub。
- AES-256-GCM + scrypt（N=65536,r=8,p=1）。Git 历史保留密文；密码泄露须轮换模型密钥。默认不备份 Key。人工恢复仅在本地 UI 短暂显示选定 Key。
- SHA 冲突检测，防止丢失已备份密钥。仍为整份快照，不进行双向合并。

参见 [开发规范](AGENTS.md)、[自检报告](docs/official-v2-self-check.md) 和 [SDK 来源](vendor/hana-sdk/SDK_PROVENANCE.json)。

## 0.1.7 权限诊断

0.1.5 已经用户实机安装、RPC 自检成功，但模型接口返回 APP_CAPABILITY_DENIED，即使权限账本显示 app/models.read 为 always。改用 SDK 官方 models.listAvailable（model:list），保留错误的实际 capability、operation、code 等安全元数据。无权限拒绝后的自动备用查询，不扩大权限、不读取 Key 做自检。实际模型读取仍需实机验证。

## 0.1.7 交互修复

0.1.6 实机确认模型目录 16 个模型/7 家供应商、加密备份及解密比较正常；上传与显示 Key 在原生 confirm 对话框处返回取消。改用页面内确认层，右上角 Toast 成功 3.5 秒/失败 6 秒；首次拉取空仓库保留本地密文。仍需实际验证 GitHub PUT 和明文显示，勿分享真实 Key。

## 0.1.8 连接与布局

四个面板各自滚动，桌面外层固定高度；窄屏允许主区域滚动。同步密码默认隐藏，可点击眼睛切换，离开页面时重新隐藏。连接支持手动保存及成功拉取后自动保存，重开页面自动填充；清除已保存连接同时删除本地加密文件和密钥文件，不影响远端快照。参考 GithubActionsManager 的应用私有文件凭据存储，采用 AES-256-GCM 与本地随机密钥。密钥和密文同在本机扩展数据目录，并非系统钥匙串；能读取该目录的本机程序可能解密，勿将该目录上传或共享。没有新增宿主权限。真实宿主持久化仍需验证。
