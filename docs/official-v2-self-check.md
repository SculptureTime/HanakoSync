# v0.1.7 官方规范自检

依据 Hana Global Market 官方 CONTRIBUTING / market-self-check（5c3a1875c50b6868e30f026c639315c644e20fa6）。参考 GithubActionsManager aa31b95c0cd41e7e44d4ceff0b596a93002095b3，其 CI 成功并由用户确认安装可用。

## 通过（代码审查，实际 CI 结果另见 Actions）
- manifest v2，整页入口，图标和封面路径对齐参考项目。
- 官方 defineApp、hana.api.fetch、受控 network.fetch；只申请模型和凭据读取权限。
- 固定 SDK 原始文件与许可证；逐文件摘要校验；只打包运行时 JS，无 SDK source map、测试、开发脚本或用户配置。
- portable ZIP 与 SHA256，验证相对 import 闭包及解压完整性，CI 不依赖本机宿主。
- 无子进程、宿主补丁、权限绕过或模型工具暴露；仅 GitHub 精确域名，密文快照。

## 提交前需修复／验证
- HanakoSync 自身的真实宿主路由、权限、模型读取、网络调用和界面须验收；不能以参考项目实机结果代替。
- 当前 SDK 无法可靠识别所有 OAuth 凭据，先使用虚构供应商进行实机验收，生产凭据备份仍需验证官方凭据使用约束及类型识别。
- 官方 extension-pack 尚无独立可验证获取方式，本地预览 ZIP 不等同于官方市场产物；禁止伪造 entry.json 或提交市场。
- SDK 许可与来源由参考项目的原始 LICENSE、package.json、provenance 提供，未独立检查官方原始 tarball。

## README 及 PR 披露
权限、外部服务、PAT、密文 Git 历史、手动恢复限制、SDK 许可和验收范围已记录。正式市场发布前重新核验并完成官方校验。

## 实机反馈与 0.1.7 调整

0.1.5 已确认安装成功，RPC、Node v26.13.1、SDK 和权限查询正常。模型读取被宿主拒绝，尽管权限列表 app/models.read 与 app/provider.credentials.read 均为 always。0.1.7 改为官方 model:list 目录入口并返回结构化错误元数据，无拒绝后的备用路径，真实模型读取仍待验收。外层 Actions Artifact 不可直接安装，需解压后选择内层 install.zip。

## 0.1.7 实机反馈

0.1.6 模型读取及本地加密、解密比较已验证；GitHub 私有仓库首次拉取显示无快照，上传与显示凭据因原生确认返回 false 未执行。0.1.7 使用页面内确认及定时 Toast，保留明确确认、权限和加密措施。GitHub 上传及实机弹窗待验收。

## 0.1.8

用户明确要求持久化连接，使用 SDK dataDir 内独立 AES-256-GCM vault 与随机本地 key，原子写入并支持清除。数据目录密钥与密文共存，不宣称 OS keychain 保护；不进入安装包、远端同步或日志。连接 RPC 使用现有私有路由 no-store；无新增权限。四面板独立滚动，密码眼睛及离开页面自动隐藏。实机布局和跨重启持久化待验收。
