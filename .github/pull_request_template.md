## 目标分支检查

- [ ] 常规修改（功能、修复、重构、文档）已以 `staging` 作为 PR 目标分支（`base: staging`）
- [ ] 如目标分支为 `main`，确认本 PR 属于已批准的 `staging -> main` 合并发布（请使用 Merge commit，不要 Squash）或紧急 `hotfix/* -> main` 修复

## 变更说明

- **问题或需求**：
- **修改后行为**：
- **影响范围**：

## 验证与未验证范围

- **离线测试 / 构建预览**：
- **文档与边界检查**（如 `python3 -m tools.docs_status`、`sh scripts/check-repository.sh --scope staged`）：
- **仍未验证的部分**（如线上环境、实机浏览器或私有内容快照）：

## 文档与合规检查

- [ ] 已按需要同步更新 `docs/` 与代码说明（如无需更新文档，请在上方说明原因）
- [ ] 未包含真实环境地址、账号、凭据、原始日志或私有配置
