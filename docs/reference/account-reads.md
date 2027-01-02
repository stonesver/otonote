# 三服邮箱认证与账号读取

## 范围与限制

支持港澳台、EN、韩服的 BHK 邮箱密码认证、养成、抽卡及本人舞台排名查询。一次手动同步只做一次 SDK 认证和一次游戏登录。所选功能共用本次请求的身份，请求结束后不缓存玩家密码或令牌。App 暂不开发。Google 游戏授权未接通，不将本站 Google OAuth 当成游戏身份。

导入保留缺卡拒绝，不静默丢卡后覆盖原档案；未返回的养成保持未读取。游戏内人工对账及尚未接通的认证方式见[未结事项](../BACKLOG.md)。

## 区服与 API

| serverId | 官方名称 | 游戏服务器编号 | 记录展示时区 |
| --- | --- | --- | --- |
| `global-hmt` | TW/HK/MO | 2 | UTC+8 |
| `global-en` | EN Region | 3 | UTC |
| `global-kr` | Korea | 4 | UTC+9 |

EN 的 UTC 是本站明确的显示约定，不代表官方日界线。SDK 的 app/channel/server 参数来自所支持渠道的应用配置，与上表的游戏服务器编号分别处理。

- `GET /api/growth-export/capabilities/?serverId=global-en`：返回所选 serverId、支持列表、nonce、authMethods 和所选服维护状态。支持的方法目前仅 `email_password`。
- **全站统一同步入口（[AccountSyncHub.astro](../../site/src/components/AccountSyncHub.astro) / [account-sync-hub.mjs](../../site/src/lib/account-sync-hub.mjs)）**：页面顶部个人入口栏、侧栏、`我的养成`、`/tools/gacha-history/` 与激奏舞台「我的排名」均统一打开同一居中 `账号同步中心` 弹窗；玩家可一次勾选要同步的服务（`卡库与养成档案`、`抽卡记录查询`、舞台语境下可选 `激奏舞台本人排名`），单个 403/认证错误立即中止后续请求且不自动重试，密码、令牌与结果在关闭或离开时清空。
- 同步中心要求能力响应带有 `batchSync: true`。每次只提交一个 `POST /api/growth-export/sync/`，携带 `serverId`、`account`、`password` 和不重复的 `services` 列表。可选 `growth`、`gacha`、`arena`，仅选中舞台时需要 `seasonId` 和 `bandId`。不支持批量的网关不会收到密码，也不回退到多次独立提交。
- 按所选顺序执行只读请求。`results` 保留成功项，单项数据解析错误记入 `errors`，游戏认证或传输失败停止后续读取。全部失败时返回错误。网页登录单独暂停或全局熔断时同时阻断旧入口和批量入口，见[登录控制](../runbooks/login-diagnostics.md#共享登录控制)。
- `POST /api/growth-export/read/` 和 `/gacha-history/`：JSON 包含 `serverId`、`account`、`password`。历史客户端省略 serverId 时兼容港澳台；无效区服、额外参数、冲突来源拒绝。
- `POST /api/growth-export/arena-rank/`：同一网关的本人查询，必填 `serverId`、`seasonId`、`bandId` 及邮箱密码；拒绝额外玩家 ID 或名次参数。能力响应 `arenaPersonal` 表示源码接通，不保证所选服已开放舞台；协议、段位版本核验和临时结果清空见[舞台契约](arena-stage.md#我的排名与段位)。
- 沿用同源/Host/Origin、nonce、no-store、限流和并发限制。nonce 不代表玩家登录状态；每次请求新建客户端并独立认证。
- 服务器列表必须同时匹配官方名称、编号及该服固定主机白名单。只有公开发现可访问共同 bootstrap，玩家 RPC 不能跨服。
- `PlayerPreLogin` 未明确存在角色即停止，不注册或创建角色。维护和要求更新使用独立错误码，不误判为密码错误。

养成和抽卡导出均携带真实 `serverId` 与本次 `clientVersion`。前端导入与查询要求来源与当前区服一致；浏览器个人养成仍按区服隔离，旧港澳台来源保留兼容。未读取的养成组保持未知，保留既有账号加成；未知卡片不作为完整卡库保存。

## 本地文件导入

本地工具仅选养成时继续输出 `ournotes-growth-snapshot`。选择抽卡或激奏时输出 `otonote-personal-sync` 版本 1，含 `serverId` 和 `results`，后者只包含所选的 `growth`、`gacha`、`arena` 原始格式快照。所选读取共用一次认证，全部成功才提供下载。激奏仅记录游戏返回的版本，段位换算沿用网站的版本匹配规则。

同步中心在浏览器解析不超过 8 MB 的文件，核对文件、各项来源和当前区服。导入不提交凭据或上传文件。养成仍需用户确认保存，抽卡沿用单次报告交接，激奏显示文件中的赛季、乐队和查询时间，仅在舞台范围匹配时可打开详情。操作步骤见[本地工具说明](../../packaging/growth-tool/README.md)。

## 试炼进度

养成导出可选携带 `trialEvents`。从 `PlayerData.try_events`（字段 63）仅提取活动编号、各类别的编号与等级，以及试炼曲编号与最高分。未返回的活动或类别显示为未读取。养成备份按区服保存这些记录，同一活动的手动进度带本地标记。同步预览列出等级差异，默认保存本次记录。确认同一账号时可选择保留本地全部试炼记录及其原读取时间，卡库与养成仍使用本次导入的数据。推荐计算不会推进等级。

## 客户端版本

`DISCOVERY_VERSION` / 兼容名 `CLIENT_VERSION` 仅是公开发现的起始值，不是固定的实服版本。

1. 共同 `GetServerList` 和所选服务器的公开 `MasterdataService/Version`，分别识别 `client update required` 及唯一、格式合法的 `x-client-recommended-version`，各最多重试一次。
2. 全部发生在提交玩家凭据之前；所选服维护也在这里停止。
3. 将协商版本用于该请求的 SDK `app_ver`、RPC 头、PlayerLogin protobuf 和导出来源。共享的 SDK profile 不被并发请求修改。
4. 认证后若再要求升级，停止本次读取，不自动重发密码、不重新登录。

网页网关、桌面本地工具及现有排行榜客户端使用相同逻辑。排行榜成功来源记录实际协商版本；失败但未能确认版本时为 null，另列 discoverySeedVersion，避免把起始值冒充实服版本。

这解决版本号门禁，不代替协议兼容性或数据内容更新验证。

## Google 游戏授权边界

本站 OAuth 不等于游戏认可的身份。Android 侧授权码与游戏配置的 server client 绑定，网页回调也须符合官方登记来源；目前没有验证可供本站使用的游戏身份交换闭环。不能通过增加按钮宣称已经接通，也不要求玩家提供 Google 密码、Cookie 或令牌。

如果官方客户端支持将身份绑定邮箱，须以同一区服、同一已有角色对账后才能使用邮箱入口；不自动绑定或创建新账号。

## 修改与交付验证

自动测试覆盖三服路由、跨服拒绝、已有角色、每次独立认证、全链路版本一致、公开升级上限、认证后不重试、维护、代理参数、前端保存和时区。自动测试用合成 SDK 配置验证。Git 源码不包含真实配置；本地工具发行 ZIP 内置最小应用配置，启动时自动载入，详见[本地工具说明](../../packaging/growth-tool/README.md)。网关与网站代码分别交付，保留生产配置；实际账号读取、游戏内对账和桌面二进制安装是独立验收。
