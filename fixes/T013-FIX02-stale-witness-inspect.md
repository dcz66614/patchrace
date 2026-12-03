# T013-FIX02 — 修复：陈旧 `witness.json` 使 `inspect` 在 READY 后确定性失败

- **TASK_ID:** P037-T013-FIX02
- **级别：** P1（审查 `reviews/T013_REVIEW.md` §4 P1-02）
- **BASE_COMMIT:** `1a5d3b889f56c02fc0979f5f6fbcede6a33bd8dc`（冻结候选；以总控派发时的实际 base 为准）
- **输入：** 本任务卡、`reviews/T013_REVIEW.md` §4 P1-02、`src/cli/index.ts`
  （`performCheck`、`cmdInspect`）、`src/report/html.ts`（`validateReportInput`）

## 缺陷

`performCheck` 的 READY 分支（与 UNSUPPORTED 分支）既不写也不删
`witness.json` / `merged.bin`；`cmdInspect` 仍读到上一次冲突检查留下的旧
witness，`validateReportInput` 的 decision 校验（本身正确、应保留）随即以
`DECISION_MISMATCH` 拒渲。`check` 命令不受影响（不读 witness）。

## 复现步骤（审查已实测，隔离 `XDG_STATE_HOME`，CLI 全流程）

```bash
export XDG_STATE_HOME=/tmp/t013-p6-state   # 隔离 state
patchrace read src/total.ts --json
patchrace prepare --snapshot <snap> --patch p.diff   # 改 line1 的补丁
# 人工改 line2 后：
patchrace check <patch>                    # → STALE_BASE_CONFLICT, exit 11
patchrace inspect <patch> --html r1.html   # → exit 11，报告正常
# 人工把文件恢复为 base 后：
patchrace check <patch>                    # → READY, exit 0
patchrace inspect <patch> --html r2.html   # → exit 20：
# REPORT_MISMATCH: witness decision "STALE_BASE_CONFLICT" does not match
#   report decision "READY"; the JSON receipt is kept, the report is refused
```

## 改动范围

- 首选：`performCheck` 在 READY / UNSUPPORTED 决策时删除该 patch 的陈旧
  `witness.json` 与 `merged.bin`（通过 store 的既有删除路径；若 store 无
  此 API，新增一个只删这两个派生文件的窄口方法，**不得**删 `base.bin` /
  `patch.diff` / `proposed.bin` / `current.bin` / `receipt.json` /
  `recovery/`）。`validateReportInput` 的校验逻辑**不得放宽**。
- 备选（须在交接中说明理由）：`cmdInspect` 只在当前决策为 stale 系
  （`STALE_BASE_CLEAN_REBASE` / `STALE_BASE_CONFLICT`）时读取 witness，
  其余决策忽略已存 witness——但须保证伪造/错配的 witness 在 stale 决策下
  仍被拒。
- 测试：新增回归（conflict → 恢复 base → `check` READY → `inspect` exit 0
  且报告 decision 为 READY；UNSUPPORTED 后 `inspect` 同理；篡改 witness
  后 `inspect` 仍拒）。
- **禁止修改：** `src/report/html.ts` 的校验逻辑、其余生产源码、计划/项目书、
  T001–T012 证据。

## 验收命令

```bash
npm run typecheck          # exit 0
npm run test:cli           # 全部通过，含新增回归
npm test                   # 全量通过（冻结时 339；以验收时实测为准）
npm run repro:100          # 100/100，LOST 0
```

另须按上节复现步骤手工跑一遍 CLI 全流程并附日志。

## 完成定义

- 复现流程的最后一步 `inspect` exit 0，报告 decision 为 READY；
- fail-closed 校验未被削弱（篡改 witness 仍拒）；
- 交接含复测日志与新增测试编号。

## 失败回退

回退到 BASE_COMMIT；不得以“忽略 witness 不一致”代替清理陈旧文件。
