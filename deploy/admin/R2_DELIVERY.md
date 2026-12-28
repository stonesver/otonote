# 私有管理页的内容发布流程

工作台默认打开“内容发布”。选择国际服或日服，查看待审、暂缓、定时和通用资料变更。两服分别保留筛选条件和选择。候选尚未正式公开时，审核页只展示条目与变更信息，不提供私有图鉴预览。

`content-r2.yml` 负责生产候选，审核通过后切换 R2 内容指针。[静态交付工作流](../r2-prerender.README.md#双服静态交付到-workers)负责把页面发布到正式 Worker。工作台分别显示生产运行、审核状态和正式站内容核对结果。正式站的“内容一致”表示回执中的版本和清单摘要与采样时的 R2 指针一致，包含的跨服引用也已匹配。未取得有效回执时显示“未核对”。

“服务器内容”可展开查看版本、代码、HTML 组合和清单摘要，或从“管理已公开条目”进入对应区服的审核列表。网站公告从本站绑定的公告节点读取，按原有权限[查看和编辑](../../docs/reference/site-notices.md)。玩家榜采集、磁盘空间和可选的 Worker 运行指标只读显示。玩家榜状态来自既有采集摘要，超过 15 分钟失效。访问、下载与主机负载统计及其 CSV 不再通过管理页提供。

工作台刷新时只读取服务器已有的采样结果。可选的 Worker 运行指标来自 Cloudflare Analytics。另行启用正式站核对后，健康采样器每轮向两服各发一次请求，关闭管理页也会继续。若 `/site-status/` 匹配 Worker 优先路由，这两次请求会计入 Worker 用量。

## 日常操作

- 自动追新由配置的调度来源触发 GitHub Actions，无需保持管理页打开。
- 在“核对版本”中逐服查看本轮客户端适配诊断、处理建议和最近 20 条已采样诊断的分组计数。同一运行尝试重复采样只计一次，轮询间隔内被覆盖的回执不计入。旧回执缺少分类时不推断处理结果。升级成功和网页交付分别核对，详见[兼容性复核](../../docs/runbooks/content-pipeline.md#客户端更新与兼容性复核)。
- 手动更新：展开“手动更新与重试”，打开“生产游戏资源”，登录 GitHub，选择 **Run workflow → main → region=global 或 jp → mode=promote**。两服分别运行；`shadow` 仅生产、上传和校验，不切换网站内容。
- 在“公开前审核”按分类和状态筛选，也可搜索名称、编号或所属活动。列表每次加载 40 项，搜索覆盖全部条目。点条目核对发布范围、游戏开放时间和关联内容。手机上点“返回列表”继续选择。Global 的确认时间适用于港澳台、韩服、EN，JP 独立审核。
- 点“多选”可跨筛选勾选，展开“已选”查看或移除条目。“全选当前结果”覆盖尚未加载的匹配条目，自动跳过未来才开放的条目。手机上点“审核已选”核对范围。可以立即发布、按同一时间发布或暂缓，活动组和单项重叠时只处理一次。候选版本刷新后重新确认选择。
- 选择已公开条目并点“撤回已公开内容”，确认名称后等待 Actions 切换公开快照，再核对页面交付。旧直链和待审候选的验收与存量迁移见[公开前审核](../../docs/runbooks/content-pipeline.md#公开前审核)。工作台按北京时间安排定时，服务每分钟检查最近到期的决定。

- 在 GitHub 查看运行进度、错误和发布结果；发布完成后通过“查看正式站交付”检查静态工作流，回到管理页核对对应内容版本。旧批次被新候选替换时需重新确认，暂缓和定时决定不会自动转移。
- 只有网站功能代码变更时使用代码发布流程，无需重新触发游戏资源生产。
- 旧本机任务折叠在历史记录中，不代表当前 Actions 运行。旧检查、拉取、构建、发布按钮不在 R2 profile 中显示；API 能力汇总也不再暴露这些操作，残留排队任务即使被旧 worker 拾取也会取消。

晋级失败可通过“重试已保存的发布”入口重用运行摘要中的发布编号；操作见[恢复流程](../../docs/runbooks/content-pipeline.md#恢复与回滚)。仅正式站交付失败时排查静态交付工作流。

管理页后端仅向配置的仓库、默认使用的 `main` 分支和固定 `retry-content-publication.yml` 提交审核决定。GitHub 令牌留在服务器，不下发浏览器；R2 写权限仍只在 Actions。本机交付回执记录内容与 HTML 的本地身份，健康采样器使用既有 R2 只读权限采样审核、运行回执和远端指针。详见[健康采样和回退](../../docs/runbooks/content-pipeline.md)。备用源站 HTML 回执及其版本告警收在“回源前核对旧网页”，仅用于按需同步和回源检查。原有未迁移 profile 继续使用原任务合同。

## 配置与安装

先核对线上文件 SHA-256，避免覆盖服务器热修。备份将修改的应用文件、`/etc/ournotes-admin/{admin,node}.json`、状态导出 unit 与 `latest-run.json`；不复制或输出 env 文件、令牌或任务数据库。

1. 更新管理服务实际挂载的应用目录 `backend/admin/`，包括 `publications.py`、`update_health.py`、`static/delivery.mjs` 和 `static/publication-review.mjs`。同步健康采样器、[run-update-health.sh](run-update-health.sh) 以及同版本的 `tools.client_compatibility`、`tools.r2_run_record`、`tools.r2_schedule`、`tools.publication_review`、`tools.r2_content`、`tools.materialize_r2_content`、`tools.r2_shared_media`、`tools.r2_charts` 和 `tools.r2_verified_release`。无需新增 Python 或 Node 依赖。在健康采样服务的环境文件中按[配置示例](../r2-prerender.env.example)设置可选的 `STATIC_SITE_ORIGIN`，只填写正式 HTTPS 源，不含路径或末尾斜杠。未配置时不请求正式站。启用后采样器按服读取 `/site-status/{region}.json`，要求响应头 `X-OurNotes-Delivery: static-assets`，套接字超时 4 秒、响应上限 256 KiB。单服读取失败不影响另一服、源站核对或审核。
2. 目标 profile 设置 `productionSource: "github-actions-r2"`、`stateWorkspace: "/resource-state"`、`capabilities: []`，名称改为“Global / JP 内容交付”。保留原 profile ID 以维持历史任务关联。移除该 profile 的旧 `workspace`、`configFile`、`publishUsers`；如果节点没有其他本机生产 profile，也可移除顶层 `repository`。新代码读取状态不再需要任何旧更新器路径。
3. [只读节点示例](node.r2.example.json) 仅供核对字段。保留实际环境现有端口、数据库位置、令牌环境变量名与其他 profile；不要用示例整份覆盖生产配置。`writeTokenEnv` 仍是节点认证合同的一部分，但 R2 profile 没有任何可提交的本机生产任务。
4. 新导出器位于 `/srv/ournotes-admin/export_r2_delivery_state.py`，配套 `ournotes-r2-delivery-state.service/.timer` 放到 `/etc/systemd/system/`。停用旧 `ournotes-resource-state.path`，避免覆盖新状态；运行一次新导出器，确认 schemaVersion=2、productionOwner=github-actions-r2 和两服 delivery.regions。
5. 重启 node/admin 服务，等待实际 HTTP API 可用（容器启动不代表 API 已就绪）。检查两服卡片、新 Actions 入口及指南、历史折叠和无旧按钮，再启用新导出 timer。

旧单元、脚本和配置仅在独立清理审计明确其引用与恢复用途后处置；文档整理不删除它们。**保留现有 tasks.sqlite 和审计数据库**；保留管理服务、节点只读 API、新导出器、新 R2 预渲染服务及其挂载。

导出器每两分钟读取本地 pointer、manifest/物化回执、HTML complete.json 和 symlink，比较两服和跨服库身份，不重复扫描媒体文件。完整文件校验由物化任务负责。异常原子写入 unavailable；节点将超过六分钟或明显来自未来的采样判为不可用。界面显示代码 ID 属于生成该 HTML 的代码身份，不应误作 Git 提交号。

### 开启发布审核操作

先完成[内容管线的审核启用步骤](../../docs/runbooks/content-pipeline.md#公开前审核)，再按[管理配置示例](admin.example.json)设置顶层 `publicationReview.repository` 和 `tokenEnv`。令牌仅授予目标仓库 Actions 写权限，放入现有私有 `admin.env`。在 admin 配置的对应 node 上设置 `publishUsers`，复用既有登录账号；node 配置中的 R2 profile 仍是只读，没有本机生产权限。不配置 `publicationReview` 时不启用提交和定时检查。

默认管理服务只允许 loopback 网络。启用审核提交时需要在实际运行服务中放行到 `api.github.com:443` 的出站连接；使用所附 systemd 单元时，在 admin 服务的专用 drop-in 中用空的 `IPAddressDeny=` 清除全网禁止规则，并由主机出口规则限制目的地。node 服务继续保持 loopback 限制。重启后验证真实 GitHub 提交和定时放行，不能用本机模拟提交代替。预览模式始终只读，不启动定时检查。

## 验证与回退

使用 Python 3.12 运行 `python -m unittest tests.test_admin_publication_review tests.test_publication_review tests.test_admin_r2_delivery tests.test_admin_upgrade tests.test_admin_analytics tests.test_update_health tests.test_notice_delivery`，并运行 `node --test site/tests/admin-*.test.mjs site/tests/publication-review-workbench.test.mjs`。运行 `python -m tools.admin_preview` 可在本地回环端口 18080 查看合成数据，演示始终只读。浏览器验收待审／定时／暂缓状态、提交结果、ready/过期状态、版本展开和历史折叠，确认刷新不会收起正在阅读的内容或清空正在填写的时间。

应用回退应恢复本次部署备份的应用文件与匹配配置，保留新的 R2 交付 timer。已删除旧管线后不要重新启用旧更新器或旧导出器；旧 UI 无法代表当前 Actions 状态。如需更早且不支持纯 stateWorkspace 的 node.py，须先恢复其兼容配置，不能直接搭配本文件的新精简 profile。
