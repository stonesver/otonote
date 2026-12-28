# 共享计分

此目录是计分算法和公开排行计算的实现来源。纯模块不依赖网站目录、DOM、部署配置或网络；输入的规则、谱面和编成由调用方提供。服务器仍在内容更新时生成公共派生数据，浏览器和 Web Worker 仍计算个人配队，不新增计算 API。

- `scoring-engine.mjs`、`scoring-rules/*.mjs`：稳定快照、编成、谱面重建、普通及激奏计分和回放。
- `song-ranking*.mjs`、`song-skill-windows.mjs`：显式输入的排行计算和排序。
- `server/song-ranking-data.mjs`：仅 Node 可用的文件读取、校验及缓存适配器。调用方必须传入 `publicRoot` 和 `cacheRoot`；默认按此包的实际源码计算缓存指纹。
- `data/`：已审计的公开规则及 native 审计元数据基线，不是运行配置或账号资料。内容生产将当前 Master 参数绑定为版本化规则产物。`tools/build_formal_scoring_rules.py` 同步生成基线和旧网站 JSON 投影。

网站原 `site/src/lib` 路径保留薄转发入口，便于逐步迁移调用方。区服上下文、分享 URL 和页面代码留在网站层。Node 专用入口不能由浏览器导入。

内容编译时写入 `rules.skillSemantics.levels`。队长、普通演出和激奏执行器按生效等级读取同一份判定。只有未适配机制可从搜索候选中排除，数据错误仍需报告。诊断按 `mechanismId` 合并受影响的卡片和等级，适配和回归见[新技能接入流程](../../docs/reference/skill-semantics.md#新技能接入与差异关闭)。

算法版本由 `scoring-rules/model-version.mjs` 声明；规则文件另有 `ruleSetVersion` 和 `sourceReleaseId`。内容清单和排行缓存指纹覆盖实际共享实现。目录迁移没有改变算法版本或数值行为。

离线边界验证：`node --test site/tests/shared-scoring-package.test.mjs`。现有计分、原生回放和 Worker 测试继续通过网站兼容入口验证同一份实现。

## 精确匹配内核

`scoring-rules/maximum-pairing-kernel.ts` 使用 AssemblyScript 编写无托管分配的增广路径内核。
生成的 WebAssembly 字节嵌入同名 `.mjs`，浏览器 Worker 与 Node 使用同一实现，不另行下载
运行文件。权重、强制顶点奖励及路径运算保持在 binary64 安全整数范围内，原生评分器不变。

按角色合并的完整配对矩阵只传入每张成员卡对应的角色行号。同一行的后续卡片只替换
权重严格更高的格子。强制顶点奖励大于任意两条配对边的权重差，因此只要还有未占用的
必选角色，各留影列的起始最短路就一定来自这些角色。每次增广后只重查最佳起始角色
已被占用的列，并按列顺序直接更新其唯一出边。后续残量路径仍可重新分配已选配对，
同权边沿用原有扫描顺序。含缺边的配对图使用通用增广路径。

修改内核后，在仓库根目录重新生成并运行独立穷举及约束上界回归：

```sh
npm exec --yes --package=assemblyscript@0.28.20 -- node tools/build_pairing_kernel.mjs
node --test site/tests/pairing-bound.test.mjs site/tests/bonus-constrained-score-bound.test.mjs
```

生成工具也接受已安装的 `asc` 可执行文件路径作为首个参数。普通构建直接使用已提交的内嵌字节，
无需编译器。测试覆盖通用图与角色／留影压缩图、必选及禁用条件、并列结果，以及交替求解和内存扩展。

## 发挥与养成场景

`performance-scenarios.mjs` 规范化有版本的原始操作条件；`performance-scenario-calculator.mjs` 将同一批样本用于普通或激奏。玩家样本、技能顺序、LUCK 随机和对手条件分别记录。明确判定不能反推出原始时机；参考输入不等于实机回放。

`formal-performance-state.mjs` 是普通技能生命条件、消耗与转换的共用状态。激奏任务、普通连击和结算保持各自语义，COMBO 排名使用最大任务连击。活动适配器在同一演出流程中作用于其确认环节，奖励换算仍独立。证据及边界见[机制审计](../../docs/reference/performance-scenarios.md)。

`gekisou-skill-runtime.mjs` 先按歌曲任务范围解析技能，再把条件程序、效果算子和生命周期组合起来。`skill-condition-program.mjs` 保留条件集合的 OR/AND 与事件参数；`gekisou-effect-operators.mjs` 只负责底层效果，不决定发动时机。卡片 ID、技能 ID 和等级都来自规则数据。真正缺失的机制抛出 `UnsupportedSkillMechanismError`，供推荐器隔离相关配对并报告覆盖范围。条件综合力效果使用相同的能力错误类型；实用推荐先验证队长综合力，只排除无法计算的队长选择，并保留必选队长约束。配对模型缓存区分允许的队长集合，结果与候选缓存都保留未支持队长的诊断；数据损坏仍是错误。内容发布另以 `scoring-compatibility.mjs` 生成诊断报告，不以技能覆盖率阻断资料更新。

`growth-scenarios.mjs` 解析持有、实际、参考与目标养成，先生成满足培养数量的变体，再交给候选搜索。保存目标不会写入个人实际卡库。搜索、Worker 和展示仍在网站层，核心模块不依赖 DOM 或个人存储。

新增离线场景验证：`node --test site/tests/performance-scenarios.test.mjs site/tests/growth-scenarios.test.mjs site/tests/team-planning-integration.test.mjs`。数据基线和算法版本分开绑定，更新情景或规则必须重算。
