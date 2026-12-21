# 编排验收实施进度

基线：`0be548b`；本次实施按计划 M0 至 M6 顺序推进。所有验证只使用隔离测试和本地确定性命令，未调用真实模型。

## M0 · 复现与能力盘点

- T01：已补充验收条件映射回归用例，确认显式 `covers_criteria` 不会被 `covers_all_criteria` 越权覆盖。
- T02：已核对 ACP、Codex、权限处理和模拟进程测试入口；本阶段未连接真实账号。
- T03：现有 worktree、进程树停止确认、路径范围和脱敏测试保留；当前 Windows 宿主无法直接运行项目 npm 脚本，验证改用 Node 直接入口。
- 提交：`5e29113`。

## M1 · 分类、版本与证据契约

- T04–T07：现有需求、任务、运行版本和测试映射实现已核对；新增稳定 `EvidenceRecord` 契约及缺失/未知证据拒绝逻辑。
- 回归：`tests/orchestration-evidence.test.ts`。
- 提交：`3fc5d82`。

## M2 · 执行限制与证据采集

- T08–T12：核对现有执行前配置/诊断、worktree 范围闸门、进程树停止确认和确定性测试执行器；现有实现拒绝未配置命令、未映射验收项、越权路径和脱敏环境泄漏。
- 证据采集仍依赖本地运行记录；本阶段没有把模型声明转换为事实。
- 提交：沿用仓库已有隔离实现，本次未改动运行记录。

## M3 · 审计分流与自动补证

- T13–T16：新增审计结论 `missing_evidence` 与 `policy_violation`，分别进入补证等待和失败阻断，不降级为通过。
- 类型检查已通过；Vitest 仍受本地缺失 rolldown 可选原生绑定阻断。
- 尚未完成 M4–M6。

- 尚未完成。不得把本文件视为整体计划已完成，也不得把已有历史运行记录当作本次验证结果。

## 验证环境限制

- 项目位于 WSL UNC 路径，Windows `npm` 子进程无法把 UNC 工作目录传给 `cmd.exe`；`node node_modules/typescript/bin/tsc --noEmit` 可运行。
- 当前 `vitest` 缺少 `@rolldown/binding-wasm32-wasi`，因此测试执行被依赖安装问题阻断；未删除现有 `node_modules` 或 `package-lock.json`。
