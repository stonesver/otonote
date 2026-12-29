# 私有状态 checkpoint 与恢复

GitHub runner 是临时环境，持久输入、受信客户端、收据和缓存由私有 R2 checkpoint 恢复。公开内容库不属于私有状态选择。真实配置及目录选择留在仓库外，本文只记录契约。

## 身份与原子性

manifest 绑定规范化 ROOT、区服、精确 allowlist、文件 SHA-256 和大小。checkpoint 可用 `--recorded-root` 记录目标运行根，读取本地暂存字节；恢复必须使用与 manifest 匹配的规范化根，不改写历史状态中的绝对路径。指针在对象上传、读回和本地最终校验后通过 CAS 切换。

schema 2 仅对 inventory 时同设备／inode 的源硬链接记录 `hardlinkTo`；仍接受 schema 1。拒绝循环、向前引用、越界、内容不匹配与符号链接。同内容独立文件恢复为独立 inode，不能为了省空间把它们误合为硬链接。所有对象验证完成后才将 staged 路径放入目标，失败保留原目标树。

manifest 上限 128 MiB，指针仍为 16 MiB。`inspect` 同时报告逻辑 `totalBytes` 和按原 inode 组计算的 `requiredBytes`；空间门槛仍需包含恢复、生产和缓存峰值，不能把物理输入大小当作总容量需求。

## 减少重复读取

同一 `(sha256, size)` 对象每阶段传输并完整验证一次。硬链接在单个校验阶段可复用摘要；传输后开始新的本地字节验证阶段，不能用 inode／mtime 代替最终完整性校验。

对象流报告 `IncompleteReadError` 或 SDK 包装连接中断的 `ResponseStreamingError` 时，清除本次创建的不完整暂存文件，间隔一秒、两秒重新读取该对象，最多尝试三次。每次重新计算大小和 SHA-256，只有完整通过的响应可以提供复用证据。完整响应的大小或摘要不符仍直接失败，不靠重试接受损坏对象。

可选 `--verification-cache` 只由成功恢复生成，位于 ROOT 外临时私有目录，为自有普通 `0600` 文件，绑定 endpoint／bucket、ROOT、区服、选择、指针与 manifest。`objects` 只记录本次完整 GET 并校验 SHA 与大小的原对象及该响应的 ETag。损坏或错绑的本地证据拒绝使用。对象名和自声明 metadata 不构成验证证据。

### 全新 runner 的小文件恢复

生产工作流通过轻量门禁后，只有需要完整恢复时才给 `restore` 加 `--small-pack`。首次按原流程成功恢复后，在私有桶 `state/restore-packs/v1/<region>/` 写入不可变基础包，读回校验后以 CAS 更新独立索引。原对象、历史清单和正式指针均保持原状。包按已验证清单的首次出现顺序拼接不超过 64 KiB 的唯一对象，包含空文件，不压缩、不携带路径。总大小超过 4 GiB 时走原恢复。暂存包会占用恢复阶段的额外磁盘，生产前释放。

恢复先验证当前清单。旧包须重新核验其来源清单、区服、ROOT 和选择，按两份清单共有的摘要与大小恢复，逐项校验包内字节和落盘文件。目标路径、独立副本和硬链接均由当前清单决定。大文件及新增、变化的对象单独下载。交集少于任一方一半时走原恢复并重建基础包。读取或校验失败时丢弃本次包暂存，回退原对象。写包失败不阻断已验证的恢复。

冷启动时可将实际读回的原对象 SHA、大小及 ETag 独立封存于私有 `state/restore-readbacks/v1/<region>/`，绑定桶和来源清单。包命中只在本地记录命中集合与这份收据的摘要引用。checkpoint 核对收据及其适用范围，再用本次分页 LIST 的大小和 ETag 与本地 SHA、大小及原对象读回证据逐项比对。缺少收据、ETag 缺失或变化时完整读取对应原对象，LIST 失败仍停止。包的 ETag 不能证明原对象已校验。输入和证据均不进入 Actions 通用缓存或 artifact。

对照运行摘要里的 `downloadedObjects`（单独下载）、`packHits`、`packReadBytes`、`packWrittenBytes`、`packFallbacks`，以及 checkpoint 的 `priorReadbackReuseObjects`（已计入 `verifiedReuseObjects`）和 `objectVerifyCalls`。控制对象读写、重试和分页请求另计。回退时移除工作流中的 `--small-pack`，无需迁移或删除数据。

## 工作集与保留

Global 的 `--global-working-set-config` 与 `--production-result` 仅在生产结果、私有收据、输入计划和同步状态一致时排除未引用的托管历史代。引用旧代文件时保留整代。未知目录、缺引用、软链接或预检失败停止，不按目录日期猜测可删性。此筛选不删除本地或远端对象，不改变恢复 allowlist；历史 manifest 继续不可变。

JP 验证上一成功计划和 catalog 后复用匹配原资源，保留当前成功运行与共享缓存。仅在生产收据记录并验证后，才在临时 runner 中清理受管旧运行目录；失败不清理、不推进 checkpoint。远端历史 manifest／对象仍由独立运维保留规则管理。

动态资源父目录、客户端信任基线、配置、input plan 和缓存必须按实际引用选入。可重建的 build／conversion 数据可省略，但不能删掉唯一恢复依据。接近 manifest 预算时先审阅工作集，超限应在对象写入前失败。

验证覆盖硬链接与同内容独立文件、对象损坏、传输期间修改、路径／选择错绑、CAS 冲突和失败恢复。真实 shadow 的空间、时长与后续无变化运行分别验收，不从 mock 结果推断云端性能。
