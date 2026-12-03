# P037 PatchRace — REVIEW_INDEX.md

源码审查包索引（计划 §12.2）。审查包编号：**REVIEW_PACK_T013**。

- **审查任务：** P037-T013（独立审查，`reviews/T013_REVIEW.md`）
- **审查对象（冻结候选）：** `1a5d3b889f56c02fc0979f5f6fbcede6a33bd8dc`
- **审查时 HEAD：** `af43f9b266e40cda8986864037241ac0833eaf8f`（与冻结候选仅差
  `03_tasks/TASK_INDEX.md` 派单行，源码树逐字节一致）
- **审查日期：** 2026-12-02（UTC）
- **SHA-256 口径：** 下表为冻结候选树中各文件的 SHA-256（`sha256sum` 实测）。
  `scripts/verify-release.mjs` 为 T013 新建（任务明确允许的唯一例外），
  其 SHA 为审查结束时的新建文件实测值；`package.json` 的 SHA 含 T013 接入
  `verify:release` 的一行改动。
- **覆盖：** 25/25 文件完整读取（100%）。未审查原因：无。

## 逐文件索引

| 路径 | 行 | SHA-256 | 已完整读取 | 审查包 | 关键函数 | 关联需求 | 关联测试 | 审查结论 |
|---|---|---|---|---|---|---|---|---|
| src/core/hash.ts | 59 | f971adfed5953420d2237e291ae0560f7ee336ea07292a1c689315820a946cff | 是 | REVIEW_PACK_T013 | sha256Bytes, sha256Equal, isSha256Hex | 项目书 §5.5 | tests/unit/hash.test.ts | PASS |
| src/core/types.ts | 283 | 875d708d573767480e6be3de2f3cc6b5edff13e57c2a3d53408383b2d2f7ffd4 | 是 | REVIEW_PACK_T013 | isValidTransition, exitCodeForDecision, EXIT_CODES | 计划 §3.1–3.2；项目书 §5.1、§7.1–7.2 | tests/unit/path-policy.test.ts（状态机表） | PASS（转移表仅声明式，见 P2-06） |
| src/core/path-policy.ts | 423 | 2758420cf04393faeac925c2570e80a6ad874e6a6791176d35ff7ea8503c0861 | 是 | REVIEW_PACK_T013 | resolveWorkspacePath, validateTargetFile, validateDiffTargets, validateExchangePeers | 计划 §5 T002；项目书 §5.2、§5.5、§12 | tests/unit/path-policy.test.ts | P1-01（validateDiffTargets） |
| src/core/snapshot.ts | 203 | 43dc77cd967d47c518bc5bf3cf55563ed0d48f6a5e7a3a58878c5c27fda3b90b | 是 | REVIEW_PACK_T013 | captureSnapshot, isSnapshotStale, verifySnapshotBytes, detectLineEnding | 项目书 §5.1、§5.5 | tests/unit/snapshot.test.ts | PASS（lineEnding 未消费，见 P2-07） |
| src/core/patch.ts | 522 | b0ca39aeeb1c1980a7d9be8fd6adb2572439ccc1fe820cd3d40dc2132eb9ae57 | 是 | REVIEW_PACK_T013 | parseUnifiedDiff, preparePatch | 项目书 §5.2；计划 §5 T004 | tests/unit/patch.test.ts | P1-01（经 validateDiffTargets）；P2-01 上下文标记 |
| src/core/merge.ts | 378 | 37528a5c1576e4b00820dbc1551a893b1124313ca7aa1b414003ec0d4a573d1e | 是 | REVIEW_PACK_T013 | mergeThreeWay, stageMerge, mergeOutcomeToCheckResult | 项目书 §5.3、§4.2 | tests/unit/merge.test.ts | PASS |
| src/core/witness.ts | 257 | cc3fbd0ad4bb13d1565c48496fd9dada2d25cd31ba2130616914fa3c5529b198 | 是 | REVIEW_PACK_T013 | parseConflictBlocks, buildWitnessDocument | 计划 §3.1、§5 T005；项目书 §5.3 | tests/unit/witness.test.ts | PASS |
| src/core/receipt.ts | 127 | 79aa9ec5d23282a682228488611ff0bab9050f986aaafe25407d3cb12f09327b | 是 | REVIEW_PACK_T013 | buildReceipt, receiptForCheck, isValidReceipt | 项目书 §7.1 | tests/unit/cli.test.ts 等 | PASS |
| src/commit/provider.ts | 290 | 6aa9b7176e2b2f39feb5e2fb465aab0cefcbf2905c09b92f1e455e97eb6a4c9d | 是 | REVIEW_PACK_T013 | StagedOnlyProvider, makeReceipt, isSafePatchId | 项目书 §5.4、§7.1；计划 §5 T006 | tests/integration/commit.test.ts | PASS |
| src/commit/capability.ts | 188 | 936b23612f6ad97a1338f6d0b0b2069f355f6a7dd2276430325155562c644b40 | 是 | REVIEW_PACK_T013 | detectLinuxCapability, createCommitProvider | 项目书 §5.4、§13.2；计划 §1.2 | T001 probe；tests/integration/commit.test.ts | PASS |
| src/commit/linux.ts | 727 | dc18ea519f1aae5b6e477201a7f55fad2ec222febe1f2f492f19d6bc3bf82fe4 | 是 | REVIEW_PACK_T013 | LinuxCommitProvider.commit, guardedExchange, ensureExchangeBinary | 项目书 §5.4（8 步）；T001 T4b | tests/integration/commit.test.ts；scripts/repro-commit-race.ts | PASS |
| src/commit/windows.ts | 94 | 75719be97fd236aeeae52c1eb8b9da0e998f16a52e9a0b0c52a04db7fa24d00f | 是 | REVIEW_PACK_T013 | WindowsCommitProvider.probe/commit | T001 NOT_TESTED；项目书 §5.4、§14 | tests/integration/commit.test.ts | PASS（纯门禁） |
| src/cli/index.ts | 1029 | 35f9cdde6daab24f69f8ae172ac824f8a68fb730194ec24e22d61b5fde6f5af3 | 是 | REVIEW_PACK_T013 | main, performCheck, cmdRead/Prepare/Check/Inspect/Apply/Recovery/Delete, isEntryPoint | 项目书 §4.4、§7.2；计划 §5 T007 | tests/unit/cli.test.ts；tests/integration/cli.test.ts、cli-entry.test.ts | P1-02（陈旧 witness） |
| src/adapters/claude-code.ts | 1378 | fe8ae9a4311b1508488c538fdeaa17f0f37e1932bb5618611db8b875a89d2599 | 是 | REVIEW_PACK_T013 | handlePreToolUse, handlePostToolUse, buildFullFileDiff, findLatestSnapshot, runHook | 计划 §5 T008；项目书 §3 | tests/unit/adapters/claude.test.ts | P1-03（isEntryPoint）；P2-03（..foo） |
| src/adapters/opencode-v2.ts | 1909 | 982655b2092d0ba20cce97f6c6cc8eb4631f4048a5fc190cdd8959245cb7b576 | 是 | REVIEW_PACK_T013 | handleExecuteBefore, handleExecuteAfter, parseOpenCodePatch, applyPatchSectionToBase, registerPatchRaceHooks | 计划 §5 T009；项目书 §3 | tests/unit/adapters/opencode.test.ts | PASS；P2-03（..foo）、P2-08（单 pending 回落） |
| src/report/html.ts | 494 | c7599c848463b1b2f1d7cbe2d31dc06a0eca6077adcb11f7e638d17263160ad1 | 是 | REVIEW_PACK_T013 | renderHtmlReport, validateReportInput, escapeHtml, countExternalReferences | 项目书 §4.3、§10；计划 §5 T011 | tests/unit/report.test.ts | PASS |
| src/storage/store.ts | 468 | 9a77306f9c8cfe3ea21a34631adc8fe80e664bc8126e2158e69c64188cdbae7f | 是 | REVIEW_PACK_T013 | PatchStore.create/saveSnapshot/readSnapshot/saveRecovery/deletePatch/clearWorkspace | 计划 §2、§3.3；项目书 §12 | tests/unit/storage.test.ts | PASS；P2-05（readSnapshot 不校验记录字段） |
| scripts/repro_100.ts | 173 | 49cdb2a55a056daf88cf3caaa5cc05da770f8e2d5c1552f1aa70a936b43c029d | 是 | REVIEW_PACK_T013 | main（夹具生成 + 100 组运行 + 证据落盘） | 计划 §5 T010、§7.3 | tests/race/race.test.ts | PASS |
| scripts/verify-docs.mjs | 244 | 284ae2bbaa592a492583c618c965b6698ea25ded3b643c1fdf7b9876a86d3587 | 是 | REVIEW_PACK_T013 | （门禁脚本：TBD/许可证/版本/数字/锚点检查） | 计划 §5 T012 | T012 植入 TBD 反向测试 | PASS |
| scripts/verify-release.mjs | 56 | 566730898c7a3e75fbac81f06468057dfebf4c5ebc990794ce7c93334f8b4e67 | 是 | REVIEW_PACK_T013 | （门禁脚本：typecheck + 全量 + repro:100 + test:race + verify:docs + build） | 计划 §5 T013、§7 | 本审查实测 PASS | PASS（T013 新建） |
| scripts/make-cli-entry.mjs | 25 | 4950a7136c51aaa4ad85b1c2b59764f2d451b9fea65a4d10f8ae31d9989d481c | 是 | REVIEW_PACK_T013 | （生成 dist/cli.js launcher） | 计划 §5 T007 | npm run build | PASS |
| scripts/repro-commit-race.ts | 411 | b82c4d4144f5f649fe9ef1127685675dddda3f7930ec0df60b7cd67b2f1b8b1c | 是 | REVIEW_PACK_T013 | （T006 竞态复现；抽查） | 计划 §5 T006 | npm run repro:commit-race | PASS |
| scripts/race-worker.ts | 64 | 6b46d05b0d9c2fff27c7dbcee8c669bd6d45d11d029b81aa13ec91c96bcf5de5 | 是 | REVIEW_PACK_T013 | （多进程 race worker；抽查） | 计划 §5 T010 | tests/race/race.test.ts | PASS |
| native/linux/exchange.c | 56 | cb8778d48a5692d4c85e13659b912cd029a2ca95dd0efddbc4a20c3b899def44 | 是 | REVIEW_PACK_T013 | main（renameat2 RENAME_EXCHANGE） | 项目书 §5.4；T001 | T001 probe 8/8 | PASS |
| package.json | 32 | （见注） | 是 | REVIEW_PACK_T013 | scripts（含 T013 新建 verify:release） | 计划 §5 T013 | npm run verify:release | PASS |

注：`package.json` 在审查结束时含 T013 的一行新增（`"verify:release"`），
其 SHA 随接入行而变，此处不锁定一个过期值；审查时实测内容为
`patchrace@0.1.0`、零运行时依赖、scripts 含
`build / test / test:cli / test:commit / test:race / probe:commit /
repro:commit-race / repro:100 / verify:docs / verify:release / typecheck`。

## 审查结论（与 reviews/T013_REVIEW.md 一致）

- P0：0 项。P1：3 项（P1-01、P1-02、P1-03，均已复现，修复任务卡在 `fixes/`）。
- P2：17 项，均已明确处置（修复任务 3 项 + 接受为已知限制 14 项）。
- 验收：`npm run verify:release` PASS；全量 339/339；repro:100 100/100
  （LOST 0，冲突 25/25，应用 35/35）；test:race 2/2；typecheck 0；
  verify:docs PASS。
- P1 未清零前不得进入 T014 冻结。
