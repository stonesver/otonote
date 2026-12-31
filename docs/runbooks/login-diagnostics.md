# BHK 登录诊断日志

网页登录养成和抽卡记录共用 `/api/growth-export/` 网关。下述日志只帮助定位**启用后**的请求；此前关闭访问日志的时段无法回溯。

## 共享登录控制

同一宿主机上的网页登录和榜单采集共用一个持久目录。模板将宿主机 `/var/lib/ournotes-login-control` 以读写方式挂入两个容器的 `/run/login-control`。目录由管理员拥有，组为专用 GID 10002，权限 2770。两个容器都加入该组。锁和原子替换的状态文件权限为 0660。不要把目录放进公开站点或临时文件系统。

首次安装在服务停止时用同版模块执行 `python3 -m tools.login_guard init --directory /var/lib/ournotes-login-control`。初始化默认暂停，已有状态拒绝覆盖。相同命令把 `init` 改为 `status` 可查看状态和按来源累计的 SDK 尝试、会话复用次数。状态只含控制信息和计数，不含账号、凭据或远端响应。

- `pause` 人工暂停新登录和采集会话复用。状态缺失、损坏或不可写时禁止提交。SDK 请求中途退出会留下 `interrupted` 暂停标记。
- 所有 SDK 登录共用文件锁，从检查到收到结果后落盘都在锁内。每滚动 60 秒共允许 24 次尝试，超额返回 `login_budget_exhausted`。复用不消耗登录次数。网页仍有单独的请求数和并发限制。
- SDK 返回 `800000`、HTTP 429、明确要求验证或提示频率过高时立即暂停。该信号不能单独证明出口 IP 被封。普通密码错误、网络超时不触发全局暂停。榜单任务自己的认证暂停继续生效。
- 仅在确认原因消除且获许运行后人工执行 `resume`。状态变更使旧采集会话失效，重启、等待、轮询、单项任务的 `--resume` 均不能解除全局暂停。全局恢复也不会解除单项暂停或启动服务。

## 记录范围

- Nginx 专用访问日志 `/var/log/nginx/ournotes-growth.access.log`：UTC+8 时间、随机请求 ID、固定路由名、HTTP 方法和状态、请求与上游耗时。包括未到达网关的代理错误。现有 Nginx logrotate 每日轮转、保留 10 份。
- 网关容器标准输出：同一请求 ID、固定路由 `sync`、`growth`、`gacha_history` 或 `arena_rank`、`start` / `stage` / `finish`、阶段、累计毫秒、结束状态和经过白名单过滤的错误码。SDK 返回非零服务码时，还记录限长 200 字符、先遮蔽敏感片段的原始提示和 `original` / `redacted` / `omitted` / `missing` 状态。正常处理的 POST 有开始与结束事件；若进程退出，可能只有开始与阶段事件。容器现有 `local` 日志驱动以 1 MiB × 2 文件限量；systemd journal 另保存网关输出，具体保留时长受服务器日志策略控制。
- 私有管理面板的「登录诊断」每分钟读取宿主机生成的快照，显示近 24 小时 POST 状态数、网关错误码和最近 50 条失败。快照合并当前及最近轮转的 Nginx 日志（兼容日期后缀与压缩文件），网关阶段优先来自持久 journal，读取失败时回退到容器日志；若没有结束事件，阶段显示 `no_gateway_finish`。面板显示快照时间和首末请求时间，便于判断覆盖范围。
- 不记录邮箱、密码、玩家 ID、令牌、请求/响应正文、查询参数、请求头、IP、User-Agent、Referer 或异常堆栈。SDK 提示只在通过敏感信息过滤后落盘；原文无敏感内容时保持原样，包含本次提交的账号或密码、邮箱、电话、URL、令牌等时遮蔽，过长或带控制字符时省略并标记状态。SDK 原始响应对象始终不落盘。错误原因分类与提示文字独立，无法识别的原因仍记为 `unclassified`。请求 ID 由 Nginx 生成并传给网关；直接访问回环网关时，网关自行生成随机 ID。

## 排查

先按反馈时间在专用 Nginx 日志中找 POST 状态与 `requestId`，再用该 ID 查网关阶段：

```sh
grep '2026-10-08T06:' /var/log/nginx/ournotes-growth.access.log
journalctl -u ournotes-growth.service --since '2 hours ago' --no-pager -o cat | grep '"requestId":"这里替换为日志中的ID"'
```

Nginx 有记录、网关无同 ID：检查代理到回环网关的连接。网关只有开始和阶段、没有结束：检查容器退出或正在等待的阶段。`finish` 的状态是网关尝试发送的响应，Nginx 状态才是代理对客户端的结果；两者不同可提示客户端中断。错误码用于区别官方 SDK、游戏登录、游戏读取、限流和输入拒绝。浏览器自身未发送请求时两层都没有相应 POST 记录；仍需用户提供准确时间和页面状态。

## 发布边界

新 `log_format` 位于 `deploy/nginx.conf.template` 的 HTTP 作用域，专用 `access_log` 与请求 ID 传递位于 `deploy/growth.locations.conf`。两项 Nginx 配置必须一起安装并通过 `nginx -t` 后再重载；网关镜像也需更新，才能看到阶段事件。合并源码本身不会启用线上日志。

管理面板快照导出器安装到 `/srv/ournotes-admin/growth_diagnostics_snapshot.py`，两个 systemd unit 安装到 `/etc/systemd/system/`。统计服务的私有配置中，目标站点增加 `"growthDiagnosticsFile": "/logs/growth-diagnostics.json"`；该路径只读挂载自 `/var/log/ournotes-stats`。先运行一次 service 确认 JSON 无敏感字段，再重启统计和管理服务、启用 timer。统计容器不接触 Docker socket，公开 `/events` 不提供读取诊断的能力。

网关全局启动上限为每滚动 60 秒 24 次、并发处理 2 次。HTTP 429 在面板中单独统计；出现持续 429 时应结合时间段和网关 `busy` / `rate_limited` 错误码判断，不能用页面浏览量推算登录压力。`sdk_service_500002` 是官方 SDK 返回的非零服务码，代码本身没有经核实的业务定义；只有匹配到已知安全提示时才显示原因分类。
