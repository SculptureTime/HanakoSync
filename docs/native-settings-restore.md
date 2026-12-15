# 原生设置与角色恢复接口核对

核对基线：OpenHanako main 9a6cabf8c513db5edc6cf8179a538c9075885c6e；HanakoSync 随包官方 SDK 1.6.60-beta。公开源码并不能证明已安装商业宿主暴露相同接口。

## 已确认

- core/preferences-manager.ts: PreferencesManager 启动读取磁盘，getPreferences 返回内存快照，savePreferences 原子写盘并刷新缓存。运行中直接替换 preferences.json 不能刷新内存。
- server/routes/preferences.ts: appearance、models、notifications、quick-chat、browser 等原生 HTTP 路由调用宿主 setter。它们是宿主 API，不等于扩展公开 API，且部分 setter 是 patch 而非整体替换。
- lib/tools/update-settings-tool.ts: 官方设置修改工具调用引擎 setter；尚无证据表明 App SDK 可以直接调用该工具，不能用模型对话代替确定性事务。
- vendor/hana-sdk/dist/app-contract/bus-requests.js: roles 仅 list/get；无 preferences/settings domain 映射。server-client.js 绑定宿主提供的 domain，注册 hooks.on/onDecision 不等于获得 engine 对象。
- vendor/hana-sdk/dist/ui.js: hana.api.fetch 只允许 App 自己的路由，host.request 有请求类型白名单。
- hub/event-bus.ts: bus.handle 注册处理函数，并不自动获得 PreferencesManager；仅凭注册事件无法调用宿主 setter。

## 下一步接口契约（设计提案，未实现为宿主 API）

若宿主提供授权的设置读写能力，应以宿主实际契约为准；如果没有，应通过上游扩展 API 增加：

1. 可移植设置读取：返回经过筛选的配置、明确支持的字段、版本或修订号。禁止返回安全、凭据、设备绑定和宿主内部状态。
2. 可移植设置写入：接收明确的 set/unset 字段列表及预期修订号；验证权限、类型和字段白名单；通过 PreferencesManager/原生 setter 一次保存并发布需要的变更事件。
3. 可移植设置回读：校验真正生效的内存值及磁盘值；复用 HanakoSync 加密事务备份、确认和回滚流程。
4. 角色管理：需先确认角色来源及原生 ID，官方 SDK 未公开写入操作。角色卡导入创建助手，不应冒充原有角色定义写回。

插件不应读取 loopback token、修改宿主程序包、冒充桌面端请求、拦截宿主保存函数或通过猜测的 Bus verb 写入。

## 当前交付

自检 nativeRestore 返回明确暴露的方法和系统能力元数据。即便发现同名接口，仍需确认请求语义、权限和原生回读再启用；未验证时自动恢复保持现状。没有独立工具，没有增加权限。
