# 玩家榜采集运行约定

## 三服任务与版本升级

`--server` 明确选择 `global-hmt`、`global-en` 或 `global-kr`，默认保持港澳台。SDK 语言、官方主机、已有角色检查、榜单来源及发布目录均使用相同区服。公开版本协商发生在账号认证前，SDK 与游戏登录使用本次协商版本；不通过修改固定版本号维护客户端兼容。

EN/韩服从网站已验证的 Global 投影选择活动，但每轮认证前必须核对公开内容 manifest 的 `releaseRecord.masterVersion`，再比较该港澳台来源版本与目标服当前官方 Master 清单中的 `MasterEvent`、`MasterChallengeMusic`、`MasterLiveMusic`、`MasterText` 四张表的 SHA-256 和长度。只接受固定官方 CDN 主机、对应区服路径、完整且不重复的表记录；拒绝重定向。表不一致返回 `ranking_region_event_tables_differ`，来源或清单不可验证返回 `ranking_region_event_verification_failed`；两者均在 SDK 登录前停止且不覆盖旧榜单，后续周期可重试。榜单来源保存比较证据。

活动计划按 `MasterEvent` 的 `Asia/Tokyo`（UTC+9）源时间解析；国际服页面换算为北京时间（UTC+8），采集与最终归档使用同一绝对时刻，不根据网页语言或抽卡记录显示时区转换。此适配仅覆盖活动表一致的区服；不同活动配置需要独立投影。EN/韩服的显式 `--master-dir` 维护计划缺少内容版本绑定时拒绝认证。

新增 `capture@.service/.timer` 与 `finalize@.service/.timer` 模板，分别以 `global-en`、`global-kr` 实例启用。每服独立 observations、state、暂停状态及最终归档；港澳台保留原有服务名称和路径。所有六项正式任务先在主机端通过 `dispatch.lock` 最多排队 120 秒，再由同一个 `--lock-dir` 采集锁保护登录，共用既有只读 credentials 与 SDK 挂载，不复制凭据。服务总超时 310 秒，覆盖排队与原有执行预算。直接维护入口遇到采集锁忙仍跳过本轮，不改变快照或暂停状态。

上线前备份现有镜像身份、服务文件、私有 env 和状态；从干净基础镜像构建并固定新采集镜像，验证其中包含 `ranking_regions.py`、最新共享认证模块且不含 SDK。准备共用锁目录和两服 state（UID/GID 10001、0700）以及 observations（UID/GID 10001、0755）。切换期间先暂停采集/归档 timers 并确认任务空闲，检查各服已有暂停原因，不自动 `--resume`。安装单元、更新镜像 pin 后保持停用。另获恢复授权并核对全局和各任务暂停状态后，再启动常驻进程并依次人工运行三服采集，核对真实 `serverId`、`eventId`、`clientVersion`、新鲜度和公开接口，再恢复原有约十分钟周期及新增区服 timers。失败时停止新增 timers，恢复旧单元、env 与镜像；保留所有快照、归档和安全暂停状态。旧镜像受上游版本限制，回滚本身不代表恢复采集。


## 页面降级

国际服页面依据[公共状态](../reference/game-service-status.md)判断登录暂停、服务不可用和当前服维护。此时仍可浏览已采集的活动榜、最终记录与激奏榜快照，激奏指定名次实时查询暂停。进行中的榜单显示距采集时间，快照过期时保留历史数据并标注过期。限制期间或快照过期后停止展示 PT 收官预测与达标时间，保留已有趋势和历史时速。最终记录不按进行中快照处理。

## 常驻采集和会话

`ournotes-arena-live.service` 运行 `python -m tools.ranking_worker serve`，同时处理回环实时查询和定时任务。定时单元在原有主机锁内用 `docker exec` 提交任务。容器内私有 Unix 套接字只接受 `event`、`finalize`、`arena`、`population` 和三个固定区服。进程停止时任务失败，不另起容器登录。切换前应同时停止相关 timer 和旧任务，核对三个观察目录、原有状态目录、只读凭据及[共享登录控制](login-diagnostics.md#共享登录控制)。安装单元不代表允许解除暂停。

所有任务在 `capture.lock` 内执行。每轮仍先核对公开范围、版本与区服。每服最多保留一份采集账号的游戏认证头，只在进程内存中复用，且须匹配账号、主机、协商版本且未被人工全停作废。重启丢弃全部会话。认证失败作废对应会话，本轮不再登录，不做保活或定时续登。真实有效期与三服会话能否同时有效须单独验收。网页玩家凭据不进入采集进程。

SDK 自动熔断或单独执行 `pause-ranking-login` 时，常驻进程只复用已有会话。缺少会话的区服在服务发现前跳过，绑定不匹配时停止读取，不提交密码、不覆盖旧快照或任务状态。实时查询在无可用会话时返回暂停。仅关闭网页登录可单独执行 `pause-web`。人工全停、控制状态异常和任务自身的暂停仍须处理。旧版进程不识别独立开关，切换或回滚前保留全局暂停，确认各进程版本后再考虑解除。

## 程序、配置和数据

- 程序镜像由经过验证的源码构建，部署记录固定镜像 ID 或 digest。每次公开发现得到的 `game.client_version` 同时用于 SDK、游戏请求和榜单来源记录；榜单 protobuf 解码规则的历史来源版本单独说明。
- 真实 `capture.env`、SDK XML、账号和密码只存在于受保护的运行目录。仓库仅保存 `deploy/player-rankings-capture.env.example` 字段模板。
- 定时采集读取网站 `/content/current.json`，逐层校验 manifest 与 `projection/game-modes.json` 的 SHA-256，按 `Asia/Taipei` 的开始、结束时间选择唯一正在进行的 Global 活动，并从同一份公开投影取得歌曲和榜单开关。网站发布新活动内容后，下一次采集自动使用新活动。维护时仍可用 `--master-dir` 与 `--event <ID>` 从私有同版 Master 显式指定活动；正式 service 使用 `--event auto`。
- `RANKING_SDK_RESOURCES` 指向宿主机私有 SDK XML，运行时只读挂载为 `/run/ranking-sdk/resources.xml`。容器 UID 10001 必须有读取权限；宿主目录保持受限。不要把真实 XML 加入构建上下文。
- 账号和密码继续由已有 credentials 目录只读挂载；榜单 observations 和运行 state 继续沿用既有持久目录。
- 必须从干净 Python 基础镜像构建。不能将包含 SDK XML 的旧采集镜像作为基础镜像，再通过删除文件宣称完成脱敏；旧镜像层仍能恢复文件。

## 故障定位

运行状态只记录固定错误码、阶段、`clientVersion`、`discoverySeedVersion` 和公开活动 ID；未能确认实际版本时 clientVersion 为 null。阶段依次为选活动、配置、发现服务、SDK 登录、检查已有角色、游戏登录、读取榜单、原子发布。没有进行中的活动时状态为 `waiting/no_active_event`，不登录或覆盖旧快照；公开内容不可访问、哈希不符、活动时间异常或重叠时为 `ranking_event_selection_failed`，不永久暂停，下次调度重试。不要打印请求头、远端错误文本、账号或 SDK XML。

进行中的活动同时关闭活动积分榜、单曲榜和总分榜时，采集任务记录 `waiting/event_rankings_disabled` 和活动 ID，正常结束。该轮只更新任务状态，保留已有榜单快照，跳过登录和归档计划登记。玩家排行榜默认显示“本期活动不设排行榜”，可通过活动选择器查看往期最终榜。

无重试地停止认证、限流和角色异常的现有策略继续保留。整个采集成功前不替换历史榜单；读取失败不刷新观察时间，也不将旧数据标为新鲜。

## 迁移与回滚

1. 私下记录旧镜像 ID、服务文件摘要及外置配置备份；不输出真实配置。
2. 从已验证来源将 SDK XML 存放到外部受保护文件，确认可由容器 UID 10001 读取。只比较摘要，不打印内容。
3. 构建干净镜像，验证源码版本、离线采集测试及镜像内不存在 SDK XML；记录最终镜像 ID。
4. 将外部环境文件中的镜像值替换为固定镜像 ID，并补充 SDK 资源路径；安装通过常驻进程分派 `--event auto` 的新版 service 单元。确认宿主机可访问网站当前 Global 内容，且活动投影含当前活动；保留调度周期、凭据和持久数据目录。旧 `RANKING_EVENT_ID` 与 `RANKING_MASTER_DIR` 不再被 service 使用。
5. 先只读检查现有 `status.json` 是否 `paused`，并按固定错误码处理原因；认证或限流暂停不得因换期自动解除。修复后必要时通过正式入口带 `--resume` 执行一次。检查状态中的 `eventId`、阶段、结果，以及公开接口的活动 ID、观察时间和新鲜度；不另外创建自动登录或无限重试。
6. 若失败，保留最后成功榜单及当前安全暂停状态，按故障阶段处理。回滚需恢复旧镜像和旧 service 组合；旧版本仍可能被上游拒绝，不得将回滚声明为采集恢复。

离线验证：`python3 -m unittest tests.test_player_ranking_collection tests.test_player_rankings tests.test_ranking_regions tests.test_ranking_finalizations`。实际环境配置和私有迁移记录不随此文档提交。

## 活动积分榜与全服累计

国际服活动的累计任务由港澳台、EN、韩服共同完成。活动投影 `globalAchievements` 从 `MasterEventGlobalAchievementReward` 读取一套共享的门槛和奖励。个人排名、奖励线和本服贡献随所选区服变化。日服单独统计。

- `event-points` 通过 `GetRankingList` 读取本服前 100 名。按 `MasterEventRankingReward` 各档结束名次合并请求一次百名外的分数，只保留实际返回的名次与 PT。涉及奖励线时，EN 和韩服登录前还要核对这张表的摘要和长度。
- 有累计奖励的进行中活动在同次登录中调用一次 `VisitTop`，传入活动 ID 和 `skip_visit_count=true`，只取响应字段 4 的本服贡献。每服观察目录中的 `event-<ID>-points.json` 和 `event-<ID>-cutoffs.json` 以 0600 分别保存最近 2016 次贡献与奖励线采样。最终榜重新读取排名与奖励线，保留最后一次贡献采样及原时间。
- 公开查询返回本服的 `cutoffs` 和 `serverPoints`。第一页还可返回本服 `pointHistory`、最近 145 轮 `cutoffHistory` 和三服合计 `globalProgress`。查询服务只读同活动的三服快照，优先使用各服已校验的归档。缺少任何一服的有效采样就不返回合计，仍可查看本服排名和预测。
- 三服定时任务错开执行。合计取各服最近一次采样，记录最早与最晚采样时间，按最早到期的快照判断新鲜度。近 24 小时的趋势按不重叠的轮次统计，每轮每服各取一个值，三次采样跨度超过十分钟即停止向前计算。相对起始样本或上次完整刷新，三服贡献都上涨才标记 `refreshed`。任一贡献回退时重新建立基准。
- 预测需要至少八分钟的正增长观测、未过期数据和进行中的活动。总 PT 用最近两次完整刷新估算时速，超过两小时没有完整刷新就暂停预测。累计预测不以末档奖励为上限。
- 各档奖励线按本服、名次和实际采集时间计算。表中时速取近一小时内首尾分数的增速，缺档不补零，最近一小时内有回退时不预测。图表可切换近 1、6、24 小时的实测记录或从当前到收官的预测，实测图在缺档处断开。
- 收官线采用近一小时时速和近 6、24 小时的趋势。一小时时速的权重为 1，最后 6 小时内线性升至 4。两个长窗口只取最近一次分数回退之后的记录，至少需要三次采集。6 小时窗口的权重在实际跨度从 2 小时增至 6 小时的过程中由 0 线性升至 2，24 小时窗口则在 8 至 24 小时之间由 0 线性升至 3。各长窗口取间隔至少为实际跨度一半的样本对，使用其时速中位数。按可用权重归一后，从最后一次采集外推至活动结束。
- 对有收官预测的档位按名次做递减保序回归。相邻档位倒挂时合并为一组取均值，迭代至顺序一致。允许并列，预测不低于本档当前 PT。校正不改动实测积分、时速或三服累计值。

上线时核对活动投影中的 `globalAchievements`，确认查询服务可以读取三服公开观察目录。用同一活动的连续两轮采样核对三服总和、下一档差额与时速。切换区服后合计和目标应保持一致，奖励线按本服返回值核验。

## 活动总分榜

活动投影的 `totalMusic` 开关决定总分榜是否适用；适用但未采集时保留入口并明确提示缺失，不混用单曲榜。采集、待归档计划与最终榜读取均支持 `total-music`，继续使用既有账号区服、共享锁、暂停状态和约十分钟运行流程。源码变更需正常重建并固定采集镜像，完成观察服务与网页交付后才影响线上；本地真实读取不代表已经更新生产镜像或定时任务。

Global 1.1.0 已核验 `GetChallengeMusicTotalRanking`：请求字段 1 为活动 ID；响应字段 1 为列表，条目字段 1 为公开资料、2 为官方总分、3 为公开队伍。响应字段 2、3 是采集账号的个人排名与分数，一律丢弃。网站按官方总分和返回顺序展示，不自行累加单曲分数，也不将总榜附带队伍称为取得该总分的固定队伍。

当前港澳台活动真实响应返回前 100 条；该请求没有已核验的范围分页参数，不宣称支持 T1000。网页分页仅遍历已经采集的条目。其他区服、历史活动及结算后的总榜仍需独立真实验收。

## 活动结束后的最终榜单

- `ournotes-player-rankings-finalize.timer` 每约 10 分钟触发独立任务。任务读取并校验网站当前 Global 活动投影，选择已结束、含已支持榜单且尚未归档的活动，结束后的首次调度即可采集（取消额外 10 分钟等待）；一次只处理一期。它与在线采集共用 `capture.lock`，状态写入独立的 `finalize-status.json`。
- 任务优先复用本服会话，重新读取游戏最终榜单，全部验证成功后只创建 `observations/global-hmt/archive/event-<ID>-post-end.json` 和同名 `.meta.json`。归档文件使用不可覆盖创建；元数据包含活动身份、采集时间和 SHA-256。已有归档仅补齐缺失的元数据，不重新抓取或改写原数据。失败时保留待重试状态，不改动 `current.json`。
- 部署时先核对归档文件的活动 ID、结束时间与摘要，再确保 `archive` 目录为 `0755`、归档文件与元数据为 `0644`，使只读排行榜服务可以访问。元数据不包含玩家信息；不要在部署日志中输出完整榜单。页面会把归档活动列入选择框，历史快照保留原采集时间。
- 回滚时停用并停止 finalizer timer/service，恢复旧采集镜像和旧的排行榜后端目录链接；不要删除已生成的归档。现有 `current.json` 和历史归档应分别核验。

- 每次自动采集保存已验证活动的开始、结束时间、榜单读取计划及内容来源证据到私有 state/event-plans（目录 0700、文件 0600），不保存玩家资料或凭据。归档任务优先处理最早结束且未归档的计划；公开新版本移除旧活动时仍保留补采依据。一次只补一期，不解除认证暂停，失败不创建最终记录。新活动与归档任务继续约十分钟调度并共用登录锁。
- 公开查询中最终归档优先于同活动的旧 current，返回 isFinal=true、eventState=ended、expiresAt=null。页面展示“已结束 · 最终记录”，不按实时 TTL 报过期；活动结束但尚无最终读取的情况显示“等待最终采集”。
- 新快照仅额外保留榜单返回的头像卡标识及固定官方 HTTPS CDN 名片图片。忽略非允许来源、查询参数与私有资料字段；旧归档不改写补字段。网页使用本区服内容资源展示封面、头像及活动加成属性图标，页面配色不随乐队改变。

## 舞台玩家排行榜

舞台榜沿用本服务已有的 SDK、独立账号区服、受保护 credentials 和共享登录锁。字段、网页状态及隔离契约见[舞台玩家排行榜](../reference/arena-stage.md#玩家排行榜)。运行时不写活动榜 `current.json`，观察文件按区服、赛季及乐队分别原子发布，已有赛季文件保留用于历史查询。

```sh
python3 -m tools.collect_arena_rankings \
  --server global-hmt --content-base https://<site-origin> \
  --root <observations-root> --state-dir <existing-capture-state> \
  --lock-dir <shared-login-lock-directory> --sdk-resources <private-sdk-resources.xml>
```

默认选择已核验投影中唯一进行中的赛季及已开放乐队，每个乐队默认查询第 1～1000 名，按每页最多 100 名顺序读取，全部乐队共享本轮认证。可用 `--season <id>` 查询已开始的已收录历史赛季，`--band <id>` 限定乐队，`--limit <1-1000>` 收紧区间。本地已受审投影可用 `--projection <arena.json> --projection-sha256 <sha256>` 指定；没有摘要、投影区服覆盖未核验或赛季未发布时不认证。不把配置表一致等同于其他区服账号榜单可用。

公开昵称单独按显示字段解析：最多 100 个字符，控制字符和连续空白规范为普通空格，避免合法榜单中的制表符阻断整批读取。玩家标识及认证字段保持严格校验；非法 UTF-8、过长昵称和畸形结构仍拒绝，不截断身份或跳过榜单记录。

认证与限流错误写入固定错误码并暂停本入口；同时尊重同一 state 目录中活动采集、归档任务已有的暂停状态。`--resume` 只解除本入口经人工处理后的暂停，不解除其他采集任务的暂停。不会因下一轮或赛季切换自动重试认证。

EN／韩服使用 `ournotes-arena-rankings-capture@.service`，配套两份具体区服 timer 分别在每小时第 4／6 分开始、每 10 分钟刷新，错开港澳台的第 2 分。观察挂载和 state 按 `%i` 分隔，沿用同一只读 credentials、SDK 与共用 `capture.lock`。三服舞台榜定时任务与活动榜采集、归档共用宿主机的 `dispatch.lock`，最多排队 120 秒。容器内的 `capture.lock` 继续保护登录。若状态为 `arena_capture_failed`，按 `stage` 和 `reason` 区分失败阶段和校验错误。跨页出现重复玩家时整轮作废，保留上一轮快照。动态入口仍是一个共享限流服务，同时检查根目录和所选 EN／韩服子目录的既有暂停状态。不可只扩充公开 `serverScopes`，还必须逐服核验已有角色、实际接口和 Master 表；若有原生 Master 绑定，发现版本不符时在提交凭据前停止。

激奏榜单采集、按需查询、人数探测与本人段位换算在 Master 版本变化时，先从所选区服的官方清单核对已审核版本与当前版本的 `MasterArenaSeason`、`MasterArenaLeague`、`MasterArenaRank` 三张表。文件摘要和长度全部一致才允许绑定受审规则；清单缺失、版本不符、重复条目、异常地址或无法核验时，公共采集停止且不登录账号，本人查询不绑定旧规则换算段位。段位名称继续使用已审核投影，未审核的新卡、文本和其他资料不会随榜单公开。采集仍绑定原公开内容身份与投影摘要，不替换内容指针或审核记录。

`arena_rank_tables_changed` 表示段位、赛季或乐队规则真实变化，`arena_master_verification_failed` 表示未能完成等价核验。此时按[输入核验闸门](../reference/arena-stage.md#当前生产输入与核验闸门)复核受审表、已发布记录、文本和图标依赖，再经人工审核更新私有复核包与内容。不能仅替换版本字符串。人数汇总与本人结果的 `masterVersion` 记录用于换算的核验规则版本，`observedMasterVersion` 另行记录真实游戏版本。本人核验失败仍可返回游戏提供的名次和积分，但不绑定旧规则。采集失败保留旧快照，不解除认证暂停或绕过人数探测冷却。

人数探测在公开配置预检通过、开始账号认证或使用已有会话读取前记录冷却起点；此后认证或探测失败仍须等待 6 小时。未使用账号的预检失败不占用冷却。个人查询镜像的构建上下文除既有认证模块外，须包含 `tools/arena_public.py` 与 `tools/ranking_regions.py`；两者只读取已发布投影和官方摘要，不依赖采集凭据或私有审核输入。

采集镜像增加相应模块及 Docker 构建白名单；已有镜像需正常构建、固定并验收，不能仅更换网页宣称线上接口已可用。公开编成复用已有卡牌字段白名单；采集失败不会替换上次完整快照。只读 Query 服务提供 `/api/v1/arena-rankings`，沿用 `/api/v1/` 代理。部署模板 `ournotes-arena-rankings-capture.service/.timer` 以北京时间每小时第 2、12、22、32、42、52 分低频刷新前 1000 名，错开原活动榜整十分任务，仍由共享锁避免同时登录。安装与启用前核对固定镜像、现有挂载和暂停状态；源码合并不会自动安装服务。当前页面刷新只读取已发布观察，不触发登录。

离线验证：`python3 -m unittest tests.test_arena_rankings tests.test_player_rankings tests.test_player_ranking_collection -q`，以及 `node --test site/tests/arena-rankings.test.mjs`。

## 舞台动态名次服务

切换镜像前核对现有服务的全部只读源码挂载。已有积分历史覆盖文件可能覆盖新镜像的同名采集器；只更新已验证的新采集器，保留既有历史发布接口，并验收总榜快照和活动窗口内的历史写入兼容。只读 Query 服务同样保留已有路由；需要独立交付时，可在另一回环端口运行完整、未经拼接的已验证后端，仅将两个舞台观察 GET 路由代理到该端口。不要用未验证的新旧源码拼接替代产物验收。

常驻进程内的动态名次查询仅由访问触发。独立维护入口为 `python3 -m tools.arena_live`。必须由现有受保护挂载提供 `--sdk-resources`、`--state-dir`、`--lock-dir`；credentials 仍只读挂载，不能来自浏览器。默认核对正常内容指针的受审舞台投影，也支持 `--projection <arena.json> --projection-sha256 <sha256>`，范围未核验时在认证前停止。

服务只监听本机回环地址，默认端口 18766；缓存与并发预算见[查询契约](../reference/arena-stage.md#按需名次查询与低频更新)。`deploy/ournotes-arena-live.service` 和 `deploy/arena-live.locations.conf` 是待交付示例；先重建并固定已有采集镜像，再检查共享锁、state 权限、正常内容覆盖和回环监听，最后接入同源路径 `/api/v1/arena-rankings-live`。没有安装或启用这些文件时，网站继续明确展示保存榜单，不能声称动态官方查询已可用。

认证与限流暂停写入独立 `arena-live-status.json`，并尊重其他捕获任务已有暂停状态；重启不解除。人工核验原因后才能处理该文件；不得由网页、健康检查或自动重启清除暂停。无访问时不会登录或请求官方，健康检查 `/healthz` 也不登录。生产安装、重新加载代理和服务启用仍属独立交付操作。

指定名次／范围最多 100 名，每次缓存未命中只读一次官方榜单；不聚合更大范围，不自动串行扫榜。默认前 1000 名继续读保存观察文件。段位筛选已移除；人数区读取独立汇总。

本人排名由现有 `tools.growth_web` 网关的批量同步接口或旧的 `/api/growth-export/arena-rank/` 处理，不能复用此处的采集小号身份。重建登录网关时须包含 `tools.arena_personal`；沿用 `deploy/growth.locations.conf` 的同源代理，不新增凭据挂载、共享身份或公开观察文件。已安装旧网关未声明 `arenaPersonal` 时，页面明确提示未开放。真实本人响应、三服隔离与版本匹配仍需独立验收，不以本地合成测试代替。

验证：`python3 -m unittest tests.test_arena_personal tests.test_growth_web tests.test_arena_live tests.test_arena_rankings -q` 和 `node --test site/tests/arena-*.test.mjs`。还需核验前后台恢复、名次范围、429、并发合并、过期游标及失败保留结果；测试回放不等于常驻服务上线。

## 已移除的趋势采集

专用趋势采集器及页面展示已移除，采集镜像不再携带对应 CLI。不创建替代趋势 timer。清理部署时只停用明确属于该功能的任务；共用 SDK、凭据、登录锁、榜单服务和榜单刷新任务继续保留。旧不可变内容保留读取校验兼容，新构建忽略旧复核中的趋势记录。

## 舞台大段位人数探测

复用上文的 `tools.collect_arena_rankings` 命令参数，加 `--population`，切换为大段位人数探测，不执行前 1000 名批量保存。一次选定所需乐队，在同一次认证内顺序探测；每团最多 48 次、每服单轮合计最多 160 次榜单请求，每次至多 100 个连续名次并复用本轮窗口，请求间隔和墙钟预算见[人数契约](../reference/arena-stage.md#大段位人数与榜单规模)。同一区服每次尝试后冷却 6 小时；此模式不允许 `--resume` 绕过暂停或冷却。`ournotes-arena-population-capture.service/.timer` 为低频模板，任务结束后至少 6 小时才再次调度；启动抖动不绕过捕获器的持久冷却。模板不会自行安装或启用，正式排程需核对与现有采集的合计负载。

镜像须包含 `tools/arena_population.py` 与 `backend/arena_population.py`。输入投影须有已核验的 `sourceMasterVersion` 与完整源段位覆盖；缺少时在提交凭据之前停止。公开文件为 `observations/<serverId>/arena/season-<seasonId>/population-band-<bandId>.json`，仅含白名单汇总；与 `band-<bandId>.json` 排名条目分开保存。Query 的 `/api/v1/arena-population` 只读这些文件，不持有账号，不接受浏览器触发探测。轻微榜尾或边界变化通过有界邻近窗口修正并计入观测区间；超出容错阈值、无法定位、每团次数或时间预算耗尽只跳过该团且不立即重试，其他通过全部校验的乐队可发布；失败的乐队不替换旧汇总、不重写旧时间。全轮请求预算耗尽时停止新增探测并完成已有独立结果的最终版本核验；其他错误仍停止整轮，认证／限流继续按既有暂停约定处理。

发布 schemaVersion 2 汇总前，先部署支持新旧格式的 Query 与前端，再切换采集镜像；旧版读取器不能读取新区间字段。界面必须同时说明估算和观测区间的经验性质，不能宣称统计置信度。人工验证若获明确授权，使用独立的一次性审计标记并保留共享锁、暂停、版本与请求预算；尝试仍推进正常持久冷却，不把临时验证变成常驻绕过入口。

多服输入优先选用 `sourceMasterVersions[serverId]`。EN 与韩服的 `ournotes-arena-population-capture@.service` 使用同样的分服挂载；配套 timer 每 6 小时分别在第 17／27 分触发，捕获器的持久冷却仍优先，未满 6 小时不会查询。首次失败或未获得一致结果时继续显示未知，不因其他区服已有汇总而复制人数。 人数一致性尚未通过时可先只启用榜单 timer，人数 timer 保持未启用；不能把已安装模板当作已开启探测。

本人、公开排名与人口探测使用不同用途，不能拿采集小号的段位替代分布。`ArenaRewards` 的每团最大名次字段只有客户端证据，进行中赛季可用性尚未验证；当前实现只使用已核验的 `ArenaRanking`。真实人数汇总、榜尾变化时的稳定性与常驻负载均需独立验收；合成分布测试不代表实服已采集。

验证：`python3 -m unittest tests.test_arena_population tests.test_arena_content tests.test_arena_rankings -q`、`node --test site/tests/arena-population.test.mjs`，并完成吸顶、禁用入口、缺失／过期和区服切换的浏览器回归。

## 向现有公开快照加入舞台投影

手动运行 Global `shadow` 时，若三服清单一致但受审表或引用文本变化阻止续绑，查看 Actions 摘要中的 `Private Arena comparison`。
显示 `saved` 时，私有状态桶的 `diagnostics/global/<run-id>/<attempt>/arena-changes.json` 保存原复核包摘要、三服 Master 版本、清单和变化的表文件（Base64）。对照原复核包检查已公开行及引用，另行复核客户端行为。此文件不能直接作为审核包，不会变更已批准范围或公开指针。

手动 Global `shadow` 在预检中因行为依据缺失或变化而停止时，同一私有诊断目录中的 `arena-target.json` 记录原审核发布 ID、候选发布 ID 和候选清单摘要。按这两个 ID 核对同一组客户端探针的实测结果。再次续绑 Master 时保留最初审核的客户端身份。目标文件本身不提供行为依据。

共享媒体内容可使用 `tools.recompute_published_rankings` 的受审补充入口，在原有完整库存核验、媒体身份核对、不可变写入回读与指针 CAS 流程中同时加入 `projection/arena.json`。必须额外提供 `--arena-review`、`--arena-master-root`、`--expected-arena-review-sha256` 三项；缺一即停止。复核文件的游戏发布身份、区服及 `masterVersion` 必须精确匹配当前公开 manifest 的 `releaseRecord.masterVersion`，表与图标仍逐项核对摘要，不在现有发布目录覆盖文件。

使用新的私有工作目录，先不加 `--publish` 完成本地验证；审查生成投影和回执后，再以相同固定基线执行正式发布。并发指针变化会中止，保留原指针与所有旧媒体。这个补充流程不把复核文件复制到公共资源，不为未核验的新 Master 自动沿用旧条件。正常内容候选仍通过 `arenaReview` 显式绑定同版复核材料。

需要使用既有受保护发布环境时，手动工作流 `recompute-song-rankings.yml` 接受可选 `arena_bundle_sha256`。输入包存放于私有对象库的 `state/objects/<sha256>`，为 JSON 对象：`review` 是复核文件，`files` 是表文件名／图标相对路径到 Base64 内容的映射。仅允许复核中列出的已知 Master 表与 `rank-icons/rank-<1-7>.webp`，包摘要、大小和封闭库存先于落盘检查，随后继续执行表摘要和同版 Master 核验。复核文件、原始输入和凭据不上传到工作流构建产物；使用与正常内容同步相同的发布环境和区服并发锁，先 `verify`，再以同一指针和摘要 `promote`。

正常内容同步在受保护环境中按区服绑定私有输入包。Global 使用 `OURNOTES_ARENA_REVIEW_BUNDLE_SHA256`。JP 可单独设置 `OURNOTES_JP_ARENA_REVIEW_BUNDLE_SHA256`，留空时不加载审核包。完整生产前由 `tools.arena_review_inputs` 有界下载、校验并解包到临时私有输入目录，向生产容器传递摘要固定的复核路径。摘要变化会使生产门禁和已封存候选同时失效。JP 使用本服的完整 Master 版本核对清单，不执行 Global 三服续审。

Global 的 Master 更新按[舞台资料核验闸门](../reference/arena-stage.md#当前生产输入与核验闸门)自动续绑。无关文本变化无需重做审核包。若返回 `arena_review_required`，先核对三服清单和网络，再复核有变化的受审表、舞台引用文本及客户端身份。需要更新时保留原批准范围，逐服核对绑定并验证两种语言的投影后，再切换私有包摘要。显式 `arenaReview` 仍要求精确身份。图标在读取复核时校验并转为白名单内嵌数据，无需修改下载的 Master 目录。Global 正常生产在上传前还强制检查两种语言的舞台条件、段位、基础 AP、非空资料和 manifest 的 Master 绑定；复核包未配置或投影退化同样阻止发布，保留原公开指针。未核验奖励和已退役趋势不作为必需能力。
