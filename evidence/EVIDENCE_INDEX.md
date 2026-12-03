# P037 PatchRace — 关键证据索引（随发布包收录，ZIP 内 `evidence/`）

发布包只收录索引与关键 JSON；全部过程证据在 git 的 `06_runtime_evidence/` 中
（约 96 MB，约 2.3 万个文件），不在 ZIP 内。以下路径均为仓库内相对路径。

## 关键 JSON（ZIP 内 `evidence/` 有副本）

| 副本（ZIP 内） | 仓库内原件 | 内容 |
|---|---|---|
| `evidence/t001-probe-result.json` | `06_runtime_evidence/t001-probe/result.json` | T001 能力探测：renameat2 交换 8/8 PASS |
| `evidence/t010-repro-100.json` | `06_runtime_evidence/t010-race/run-2026-12-03T02-07-21-319Z/repro-100.json` | T014-FIX-R1 重冻当日 repro:100 全量结果：100/100，LOST 0，冲突 25/25，应用 35/35 |

## 全部任务证据（仓库内，git 已追踪）

| 任务 | 证据位置 |
|---|---|
| T001 | `06_runtime_evidence/t001-probe/`（result.json + 探针输入/目标文件） |
| T006 | `06_runtime_evidence/t006-commit/run-*/`（hash-manifest.json、repro-commit-race.log、各场景收据与恢复副本） |
| T010 | `06_runtime_evidence/t010-race/run-*/`（repro-100.json、repro-100.log；`work/` 复现目录为大体积过程证据，不进 ZIP） |
| T011 | `06_runtime_evidence/t011-report/`（4 份静态 HTML 报告，0 外链） |
| T012 | `06_runtime_evidence/t012-docs/` |
| T013-FIX02 | `06_runtime_evidence/t013-fix02/manual-repro.log` |
| T014（本任务） | `06_runtime_evidence/t014-freeze/`（8 条验收命令的完整日志与退出码、打包日志、独立重算日志、解包冒烟日志） |
| T014-FIX01 | `06_runtime_evidence/t014-fix01/`（版本对齐重冻：8 条验收命令的完整日志与退出码、打包日志、独立重算日志、解包冒烟日志；新 repro 运行 `06_runtime_evidence/t010-race/run-2026-12-02T23-17-56-433Z/repro-100.json`） |
| T014-FIX02 | `06_runtime_evidence/t014-fix02/`（SECURITY.md 过时句修正重冻：8 条验收命令的完整日志与退出码、打包日志、独立重算日志、解包冒烟日志；新 repro 运行 `06_runtime_evidence/t010-race/run-2026-12-02T23-27-36-623Z/repro-100.json`） |
| T014-FIX-R1 | `06_runtime_evidence/t014-fix-r1/`（R1 P0-01 修复重冻：8 条验收命令的完整日志与退出码、打包日志、独立重算日志、解包冒烟日志；新 repro 运行 `06_runtime_evidence/t010-race/run-2026-12-03T02-07-21-319Z/repro-100.json`；全量 379/379） |
| FIX-R1 审查 | `reviews/FIX-R1_REVIEW.md`（独立审查：P0 0、P1 0、P2 6 项非阻断）、`fixes/FIX-R1-01-opencode-patch-refusal.md`、`fixes/FIX-R1-02-adapter-race-regression.md`、`01_spec/SPEC_AMENDMENT_A_OPENCODE_PATCH_REFUSAL.md`（T009 偏离修正案）、`06_runtime_evidence/fix-r1-plugin/FIX-R1-04-LOG.md`（真实 OpenCode 服务器验证 PARTIAL 日志） |
| T013 审查 | `reviews/T013_REVIEW.md`、`05_reviews/REVIEW_INDEX.md`、`fixes/`（6 份修复任务卡） |

## 任务总索引

`03_tasks/TASK_INDEX.md`——T001–T013 + 全部 FIX + T013-REVERIFY 的结果提交、
验收数字与总控核验记录；T014 行由总控更新。
