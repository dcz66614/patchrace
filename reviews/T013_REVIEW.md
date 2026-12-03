# P037 PatchRace — T013 独立源码审查报告

- **TASK_ID:** P037-T013
- **审查者：** 独立审查会话（与 T001–T012 施工者不同会话、独立视角）
- **FREEZE_CANDIDATE:** `1a5d3b889f56c02fc0979f5f6fbcede6a33bd8dc`
- **审查时 HEAD：** `af43f9b266e40cda8986864037241ac0833eaf8f`（`P037-T013 dispatched`）
- **审查对象核对：** `git diff 1a5d3b8 HEAD` 仅改 `03_tasks/TASK_INDEX.md` 1 行（派单行），源码树与冻结候选逐字节一致；审查期间无新合入。
- **审查日期：** 2026-12-02（UTC）
- **审查标准：** `01_spec/PROJECT_BOOK.md` 1.0.0 FROZEN（与 `~/workspace/verify/p037/PROJECT_BOOK.md` 原件一致，见 T001 核对）+ `IMPLEMENTATION_PLAN.md` §5 T013、§7。
- **审查结论：P0 0 项；P1 3 项（均已复现，须修复后复审）；P2 17 项（均已明确处置：修复任务 3 项 + 接受为已知限制 14 项）。P0/P1 未清零前不得发布。**

---

## 1. 审查方法

1. 先读原文：`IMPLEMENTATION_PLAN.md` §5 T013、§7；`PROJECT_BOOK.md` 全文；`03_tasks/TASK_INDEX.md`（T001–T012 + T004-FIX01 + T012-FIX01 全部已核验发现）。
2. 逐文件通读源码（见 §2 覆盖表，`src/` 共 8,829 行；含脚本、native 与 package.json 共 9,890 行；测试文件抽查关键断言，未逐行重读全部测试）。
3. 全仓 grep 审计：网络/遥测 API（`fetch`/`http`/`WebSocket`/telemetry）、`fs.writeFile` 全量落点、`spawn`/`exec` 全量落点、`eval`/`Function`（零命中）。
4. 对每个可疑点做可复现探针（命令 + 输入 + 实际输出见 §4）；只凭“读代码觉得可能有问题”但无法复现的，一律降级为 P2 并写清复现尝试。
5. 实测验收：`npm run verify:release`（新建，见 §6）+ 复跑 T010（`repro:100` + `test:race`）+ 全量 + typecheck。

---

## 2. 逐文件覆盖表（100%）

行数为冻结候选树实测。SHA-256 全文见 `05_reviews/REVIEW_INDEX.md`。

| # | 文件 | 行 | 结论 | 备注 |
|---|---|---|---|---|
| 1 | `src/core/hash.ts` | 59 | PASS | 原始字节 SHA-256；`sha256Equal` 对定长 hex 用 `===` 并写明理由，可接受；`sha256Bytes` 尊重 `byteOffset`/`byteLength`。 |
| 2 | `src/core/types.ts` | 283 | PASS | 接口与计划 §3.1 / 项目书 §5.1、§7.1、§7.2 逐字一致；退出码表完整；`MAX_FILE_BYTES`/`MAX_DIFF_BYTES` 与项目书 §5.5 一致。状态机表仅声明式（见 P2-06）。 |
| 3 | `src/core/path-policy.ts` | 423 | **P1-01** | 路径策略本身 PASS（`..` 全拒、`\` 作分隔符、逐组件 symlink 检查、hardlink/nlink>1 拒、5 MiB、NUL、UTF-8 fatal 校验、T4b `validateExchangePeers` 双端 regular-file + 同目录检查均到位）。问题在 `validateDiffTargets` 的 `--- `/`+++ ` 全行计数（见 P1-01）。 |
| 4 | `src/core/snapshot.ts` | 203 | PASS | 读后 `stat` 比对 size 防撕裂快照；`workspaceId = sha256(realpath)`；identity 仅诊断；记录深冻结；返回字节私有拷贝。`lineEnding` 只记录不消费（见 P2-07）。 |
| 5 | `src/core/patch.ts` | 522 | **P1-01** | 暂存应用只写 tmpdir、不碰目标；`git apply --check` + `git apply` 双门、无 `--reject`；hunk 计数校验 + T004-FIX01 hunk 末标记处理正确；`proposed` 校验 size/NUL/UTF-8。问题来自 `validateDiffTargets`（P1-01）与上下文行后标记拒绝（P2-01，已记录在案）。 |
| 6 | `src/core/merge.ts` | 378 | PASS | `git merge-file -p --diff3` 调用与项目书 §5.3 逐字一致（顺序与 `-L CURRENT/BASE/AGENT`）；exit 状态与 marker 数量交叉校验；>127 饱和处理正确；clean 只产候选、不提交；conflict 不存 `merged.bin`。 |
| 7 | `src/core/witness.ts` | 257 | PASS | 只接受 diff3 三标签形式；游离 marker 即 `WitnessError`；行号为合并输出行号且模块头 + 报告均明文说明；CRLF 内容行保留 `\r`（已知）。 |
| 8 | `src/core/receipt.ts` | 127 | PASS | `receiptForCheck` recoverableVersions 含 base/current/proposed；`isValidReceipt` 严格校验 schema 与 hash 格式。 |
| 9 | `src/commit/provider.ts` | 290 | PASS | `StagedOnlyProvider` 永不碰目标；`commit()` 预期失败一律返回 outcome 而非抛错；收据形状与项目书 §7.1 一致。 |
| 10 | `src/commit/capability.ts` | 188 | PASS | 功能性探测（真实交换 + 回滚 + 哈希核验，同文件系统内 tmp 目录）；失败即 `supported:false`；`createCommitProvider` 只在探测通过时给 live provider。探测文件为固定合成常量、无秘密、finally 清理（残留见 P2-09）。 |
| 11 | `src/commit/linux.ts` | 727 | PASS | 项目书 §5.4 八步逐实现：暂存候选 `wx`+0600+fsync+读回重哈希；step-2 预检 stale 即拒；T4b 守卫每次交换前都跑（含回滚）；displaced 先落 recovery 再谈回滚；displaced≠base 则回滚并核验恢复哈希；回滚失败即 `RECOVERY_REQUIRED` 且不重试；step-8 后写才报 `RECOVERY_REQUIRED`（不回滚新版本）；成功后才删暂存。两处 `fs.writeFile` 已核为合规（见 §5 T006 项）。未发现目标直写路径。 |
| 12 | `src/commit/windows.ts` | 94 | PASS | 纯门禁：`probe` 永不支持、`commit` 永 `STAGED_ONLY`/`WINDOWS_NOT_VERIFIED`；不调任何 native API；与“Windows NOT_TESTED”标注一致。 |
| 13 | `src/cli/index.ts` | 1029 | **P1-02** | 命令/退出码与项目书 §4.4、§7.2 一致；无 `--force/--ours/--theirs`（传入即 exit 20）；`apply` 前即时重检；`--confirm` 门禁；stdout 单 JSON、诊断走 stderr；T012-FIX01 realpath 入口 + fail-loud 守卫正确。问题：陈旧 `witness.json` 使 `inspect` 在 READY 后确定性失败（见 P1-02）。 |
| 14 | `src/adapters/claude-code.ts` | 1378 | **P1-03** | Hook 语义与官方文档一致；未知工具 `protected:false`；无 baseline 即 block；Write/Edit 永不直写目标、经 staging 重定向；PostToolUse 重派生提案并比对 `proposedSha256 == stagedSha256`；直写旁路明确上报不发收据；新文件创建标 `new-file-create` 不冒充事务。问题：`isEntryPoint()` 仍用旧式比对（见 P1-03）。 |
| 15 | `src/adapters/opencode-v2.ts` | 1909 | PASS（P2-08 接受为限制） | `***` patch 严格解析（单文件 update only，Add/Delete/Move/多文件皆拒）；精确行匹配、零模糊匹配；patch 路径残留窗口已在模块头 + README + KNOWN_LIMITATIONS §2 三处明说，收据刻意用 `TOOL_APPLIED_VERIFIED` 而非 `OK`；after 关联防御性解析、无法识别即 `protected:false` 不提交；`registerPatchRaceHooks` 无 workspace 即拒。 |
| 16 | `src/report/html.ts` | 494 | PASS | 五字符全转义、无原始插值路径；fail-closed 校验（receipt/witness/decision/patchId/三文本哈希任一不符即 `ReportError`）；`countExternalReferences` 覆盖 script/link/img/iframe/media/a + `@import`/`url(`；三栏行号为各版本自有行号；冲突块旁明文“合并输出行号，非逐文件行号”；无写回按钮。 |
| 17 | `src/storage/store.ts` | 468 | PASS（P2-05） | 目录 0700 / 文件 0600 且 `chmod` 强制（实测见 §5）；写 tmp+fsync+rename+读回重哈希；`snapshot.json` 额外文件有合理解释（§3.3 用“包含”而非“仅包含”）；`deletePatch`/`clearWorkspace` 须显式确认，`clearWorkspace` 拒 `/` 与 `$HOME`；recovery 永不自动删。`readSnapshot` 不校验记录字段（见 P2-05）。 |
| 18 | `scripts/repro_100.ts` | 173 | PASS | 确定性夹具 + 字节稳定性校验（变了即 FAIL）；oracle 交叉核对；证据落盘。`INDEX.json` 的 `generatedAt` 重写为已知行为（已恢复提交态，见 §6）。 |
| 19 | `scripts/verify-docs.mjs` | 244 | PASS | 真实门禁：TBD 扫描、LICENSE/版本一致性、T010/T001 数字对证据、脚本/子命令/路径存在性、54 包许可证全量比对、诚实锚点 14 项；已由 T012 植入 TBD 反向验证生效。 |
| 20 | `scripts/verify-release.mjs` | 56 | PASS（新建） | 本任务新建的门禁脚本：依次跑 typecheck + 全量测试 + repro:100 + test:race + verify:docs + build，任一失败即非零退出并点名失败步骤。已用它验收（§6）。脚本本身在审查范围内：只调 `npm` 子命令、无网络、无文件写（除子命令自身证据）。 |
| 21 | `scripts/make-cli-entry.mjs` | 25 | PASS | 生成 `dist/cli.js` launcher（import 真入口），chmod 0755；与 `isEntryPoint` 的 launcher 分支一致。 |
| 22 | `scripts/repro-commit-race.ts` | 411 | PASS | T006 竞态复现脚本；抽查：只调 provider 公共 API + hooks 注入，未绕过守卫。 |
| 23 | `scripts/race-worker.ts` | 64 | PASS | 多进程 worker；抽查：只跑 runner 指定的 case，无生产算法复用。 |
| 24 | `native/linux/exchange.c` | 56 | PASS | 只做一件事：`renameat2(RENAME_EXCHANGE)` 两个参数；argc!=3 即 exit 2；无内容拷贝、无回退写；`SYS_renameat2` 仅 x86_64/aarch64 有定义，其余编译失败（fail closed）。 |
| 25 | `package.json` | 32 | PASS | 零运行时依赖；`verify:release` 接入为本次唯一改动（见 §7）。 |

覆盖率：生产源码 + 脚本 25/25 文件，100%。测试文件未逐行重读，但全量 339/339 通过且关键断言（oracle 导入限定、state-machine 表、entry-point 子进程用例）已抽查。

---

## 3. 门禁逐条锚定冻结规格

每个安全承诺 → 项目书章节 → 实现位置 → 验证结果。

| 承诺 | 项目书章节 | 实现 | 验证 |
|---|---|---|---|
| 绝不无条件覆盖：stale 即拒、目标逐字节不变 | §3.3、§4.2、§9.2（标准 stale-base 拒绝 100%） | `cli.performCheck` → `merge.stageMerge`；`linux.ts` step-2 预检；`check` 决策非 READY 时 `apply` 直接返回对应退出码 | PASS：repro:100 stale 20/20；本审查探针 P6 中 conflict 后目标字节未变（见 §4 P1-02 复现前半段） |
| 三方见证：冲突区段 + 行号 + 三栏 | §4.3、§5.3、§10 | `merge.ts` + `witness.ts` + `report/html.ts` | PASS：P6 探针冲突块与 git 一致（1 块，行 1–10）；witness 行号坐标系在报告中明文说明 |
| 原子交换：不用 `hash → fs.writeFile` | §5.4（8 步）、§13.1 | `linux.ts` 全事务经 `renameat2` 守卫交换；全仓 grep：`src/commit/` 内 `writeFile` 仅 2 处（见 §5 T006 项），无目标直写 | PASS |
| 恢复：被置换版本留存、回滚、失败进 `RECOVERY_REQUIRED` | §3.3、§5.4 步骤 4–8、§7.1 收据 | `linux.ts` step-4 先落 recovery 再回滚；回滚后核验哈希；回滚失败不重试、不清理 | PASS：repro:100 exchange-window 15/15、concurrent 10/10，LOST 0 |
| 能力探测须在真实目标文件系统上做，未知即 fail closed | §5.4 末段、§13.2 | `capability.ts` 功能性探测；`createCommitProvider` 失败即 `StagedOnlyProvider`；Windows 门禁 | PASS：probe 8/8（T001 证据）；本机每次 `apply` 前都重跑探测 |
| 单文件 / UTF-8 / 5 MiB / diff 1 MiB / 拒 binary/symlink/hardlink/rename/delete | §3.2、§5.2、§5.5 | `path-policy.ts` + `patch.ts` + `snapshot.ts` | PASS（`validateDiffTargets` 的 `--- ` 误判除外，见 P1-01——该缺陷是把合法输入多拒了，不是把非法输入放行了；安全方向仍是 fail closed） |
| 无 `--force/--ours/--theirs` 自动覆盖 | §4.4 | `cli.parseArgs` 的 `FORBIDDEN_FLAGS`（exit 20） | PASS |
| 无 LLM/GPU/收费 API/账号/云/遥测 | §3.1、§12 | 全仓 grep 零网络调用（见 §5）；`unshare -n` 离线冒烟（T012 证据） | PASS |
| state 目录 0700 / 文件 0600 | §12 | `store.ts` + 适配器 staging 写 | PASS：本审查实测 state 目录 0700、`base.bin` 0600（见 §5） |
| 适配器不宣称未覆盖通道 | §0.3、§2.4、§3 | 两适配器 `protected:false` + `UNPROTECTED_CHANNELS` 明文 | PASS |
| 报告静态离线、无外链、无 XSS | §4.3、§10 | `report/html.ts` 转义 + fail-closed 校验 + 0 外链计数 | PASS：T011 证据 4 份 HTML 均 0 外链、0 原始 `<script` |
| 退出码与决策一致 | §7.2 | `types.exitCodeForDecision` + `cli` 各命令映射 | PASS（`STAGED_ONLY` → 12 的映射在书中无明文，属合理裁量；`CLEAN_REBASE` → 10 同理） |

---

## 4. 问题清单

### P1-01 — diff 头计数把 hunk 体内的 `--- `/`+++ ` 行误算为文件头，合法单文件 diff 被判多文件（已复现）

- **级别：** P1（核心校验器确定性拒收一类合法输入；fail-closed 方向，无数据丢失，但破坏项目书 §5.2“单文件 unified diff”验收）
- **文件：** `src/core/path-policy.ts` `validateDiffTargets`（`--- `/`+++ ` 全行 `filter` 计数）；经 `src/core/patch.ts` `parseUnifiedDiff` 继承
- **复现：**
  ```bash
  node /tmp/t013-probes.mjs   # 本审查探针（dist 构建后）
  ```
  输入（删除以 `-- ` 开头的行）：
  ```diff
  --- a/src/x.ts
  +++ b/src/x.ts
  @@ -1,3 +1,2 @@
   line1
  --- comment line
   line3
  ```
  实际输出：`validateDiffTargets` → `{ok:false, code:"MULTI_FILE_DIFF", reason:"patch declares 2 source and 1 target files"}`；`parseUnifiedDiff` 抛 `MULTI_FILE_DIFF`。同理，新增以 `++ ` 开头的行（hunk 体内 `+++ added line`）→ `1 source and 2 target files`。
  对照：`git apply --check` 对同一补丁 exit 0（探针 P1-git）。根因：hunk 体内删除行 `-` + 内容 `-- ...` 恰好拼出 `--- ` 前缀，新增行 `+` + `++ ...` 拼出 `+++ ` 前缀；计数器不分头/体。
  影响面：CLI `prepare` 与两适配器（`buildFullFileDiff` 全文件 diff 同样会产生此类行）都会拒收，例如删除 SQL 注释 `-- ...`、文本 `-- flag` 行。`diff --git` 计数不受影响（体行首字符恒为 ` `/`-`/`+`，拼不出行首 `diff --git `）；`rename from` 等禁令检查亦不受影响（同理）。
- **建议处置：** 修复任务 `fixes/T013-FIX01-diff-header-false-positive.md`：只在首个 `@@` 之前统计 `--- `/`+++ `（或只取首次出现），体行不再参与计数；补回归测试（删 `-- ` 行、增 `++ ` 行、真多文件仍拒）。
- **状态：** 未修复，待总控派发。

### P1-02 — 陈旧 `witness.json` 使 `inspect` 在 READY 后确定性失败（已复现）

- **级别：** P1（项目书 §4.4 七命令之一、`§4.3` 报告的唯一生产路径，在最常见的冲突解决流程后确定性不可用；fail-closed 方向，无数据丢失）
- **文件：** `src/cli/index.ts` `cmdInspect` + `performCheck`（READY/UNSUPPORTED 路径不清理旧 `witness.json`/`merged.bin`）；`src/report/html.ts` `validateReportInput`（witness decision 与当前 decision 不符即拒，本身正确）
- **复现：**（探针 `/tmp/t013-probe6.sh`，隔离 `XDG_STATE_HOME`，CLI 全流程）
  ```bash
  patchrace read src/total.ts --json                    # 快照 pr_1937...
  patchrace prepare --snapshot <snap> --patch p.diff    # patch pp_aabace80...（改 line1）
  # 人工改 line2 后：
  patchrace check <patch>    # → STALE_BASE_CONFLICT, exit 11，witness.json 已写
  patchrace inspect <patch> --html r1.html  # → exit 11，报告正常
  # 人工把文件恢复为 base 后：
  patchrace check <patch>    # → READY, exit 0
  patchrace inspect <patch> --html r2.html  # → exit 20：
  # patchrace: REPORT_MISMATCH: ... DECISION_MISMATCH: witness decision "STALE_BASE_CONFLICT"
  #   does not match report decision "READY"; the JSON receipt is kept, the report is refused
  ```
  根因：`performCheck` 的 READY 分支不写也不删 `witness.json`，`cmdInspect` 仍读到上一次冲突检查的旧 witness；`validateReportInput` 的 decision 校验（正确且应保留）随即拒收。`check` 命令本身不受影响（不读 witness）。同理，stale 检查后的 UNSUPPORTED 也会触发。`merged.bin` 陈旧同理（仅 CLEAN_REBASE 时读取，影响面小）。
- **建议处置：** 修复任务 `fixes/T013-FIX02-stale-witness-inspect.md`：`performCheck` 在 READY/UNSUPPORTED 时删除（或覆写为与当前决策一致的）陈旧 `witness.json`/`merged.bin`，或 `cmdInspect` 只在当前决策为 stale 系时读取 witness；补回归测试（conflict → 恢复 base → inspect 通过；且伪造 witness 篡改仍被拒）。
- **状态：** 未修复，待总控派发。

### P1-03 — `claude-code.ts` 的 `isEntryPoint()` 仍用旧式比对，符号链接调用时静默退出 0，hook 全程不跑（已复现）

- **级别：** P1（与 T012-FIX01 的 CLI 缺陷同类，但后果更重：PreToolUse hook 静默不执行，工具调用在**无任何保护、无任何信号**的情况下直写目标——fail-open；TASK_INDEX 已点名由 T013 裁决是否跟进）
- **文件：** `src/adapters/claude-code.ts` 末尾 `isEntryPoint()`：`resolve(invoked) === self`，不解析符号链接
- **复现：**
  ```bash
  ln -s dist/src/adapters/claude-code.js /tmp/t013-claude-hook-link.js
  echo '{"hook_event_name":"PreToolUse","tool_name":"Read","tool_input":{"file_path":"/tmp/does-not-matter.txt"},"cwd":"/tmp"}' \
    | node /tmp/t013-claude-hook-link.js --hook-event PreToolUse
  # 实际：exit 0，stdout 0 字节，stderr 0 字节
  # 对照（直接调用 dist/src/adapters/claude-code.js）：exit 0，stdout 690 字节 hook JSON
  ```
  机理：Claude Code 收到空 stdout + exit 0，视为 hook 成功且无决策，工具调用继续且不受 PatchRace 保护；用户无从察觉。触发条件：hook 命令经符号链接调用（如全局安装、共享 hooks 目录、`/path/to/...` 被链接）。`examples/claude-code-settings.json` 用的是直写路径，故示例本身不受影响，但任何链接化部署都会静默失效。
- **建议处置：** 修复任务 `fixes/T013-FIX03-claude-adapter-entrypoint.md`：照 T012-FIX01 的做法（realpath 后比对 + 同文件 dev/ino 比对 + fail-loud 守卫，未识别的 CLI 调用即 stderr + exit 2）；补子进程回归测试（直接/相对/绝对/符号链接/硬链接调用，仿 `tests/integration/cli-entry.test.ts` 8 用例）。
- **状态：** 未修复，待总控派发。

### P2 清单

| 编号 | 级别 | 内容 | 处置 |
|---|---|---|---|
| P2-01 | P2 | 上下文行后的 `\ No newline at end of file` 标记仍被拒，但 git 接受且字节精确应用。复现：`parseUnifiedDiff` 抛 `INVALID_HUNK: stray "\" marker`；同一补丁 `git apply --check` exit 0，应用后得 `"LINE1\nline2"`（无尾换行保留）。`src/core/patch.ts` hunk 循环。 | **接受为已知限制**：已记入 `KNOWN_LIMITATIONS.md` §5（T004-FIX01 scope edge），无需新任务。 |
| P2-02 | P2 | CRLF 基线 + LF 补丁无法应用。复现：`git apply --check` exit 1（`patch does not apply`），git 自身行为；快照虽记 `lineEnding: CRLF`，补丁路径无从应用。 | **接受为已知限制**：已记入 `KNOWN_LIMITATIONS.md` §4；归一化行尾会破坏字节精确契约，T013 裁决：接受，不修。 |
| P2-03 | P2 | 两适配器 `toWorkspaceRelative` 用 `rel.startsWith("..")`，把合法文件名 `..foo`（及 `..foo/bar.ts`）误判为越界。复现：`claudeRel(ws, ws+"/..foo")` → `null`，opencode 同。CLI 路径策略本身允许（`..` 段才拒）。 | **修复任务** `fixes/T013-FIX04-adapter-dotdot-filename.md`：改为 `rel === ".." \|\| rel.startsWith("../")`；两适配器同修 + 回归测试。 |
| P2-04 | P2 | `KNOWN_LIMITATIONS.md` §9 已过期：称 npm-link 缺陷“not fixed here…For T013 to adjudicate”，但 T012-FIX01（`69ff2ff`）已修复且总控亲自复现核过；该提交未改任何文档。README 的 `npm link` 表述经核仍合规（仅卸载处提及）。 | **修复任务（纯文档）** `fixes/T013-FIX05-docs-known-limitations.md`：更新 §9 为已修复（含验证结果），并把本审查接受为限制的 P2 项（P2-06/07/09）补记进去。 |
| P2-05 | P2 | `store.ts` `readSnapshot` 不校验 `snapshot.json` 的 schema 字面量 / `workspaceId` / `relativePath`，只校验 `base.bin` 哈希与 size。篡改记录可使一次 `check` 指向另一文件（须先有 state 目录写权限，即同用户；state 目录 0700）。复现尝试：未构造完整利用链（同用户威胁模型外），故定 P2。 | **修复任务** `fixes/T013-FIX06-readsnapshot-validation.md`：`readSnapshot` 内校验 schema + `workspaceId == store.workspaceId` + `relativePath` 过 `resolveWorkspacePath`，不符即 `StoreError`；补测试。 |
| P2-06 | P2 | 状态机转移表（`types.ts` `STATE_TRANSITIONS`/`isValidTransition`）只在测试中断言，未被生产流程在运行时查表；不变量靠控制流保证（`apply` 前即时重检 READY、无 stale→commit 路径）。 | **接受为设计**：转移表 + 测试 + 100 组回归共同覆盖不变量；不派运行时查表任务。 |
| P2-07 | P2 | `lineEnding` 只记录、从未被消费；混合行尾文件只要含任一 CRLF 即记 `CRLF`。 | **接受为已知限制**：诊断字段；由 FIX05 在 KNOWN_LIMITATIONS 补记一行。 |
| P2-08 | P2 | OpenCode after-hook 在无任何关联字段时回落到“唯一 pending 记录”（`state.pending.size === 1`），可能把收据挂到错误的调用上。提交本身仍受 provider 新鲜度重验保护，不会错写目标。 | **接受为已知限制**：防御性解析顺序已记入模块头与 `KNOWN_LIMITATIONS.md` §2；不派任务。 |
| P2-09 | P2 | 崩溃残留：能力探测 tmp 目录（工作区内）与 store 的 `.<name>.tmp-*` 写文件在进程崩溃时可能残留；正常路径均 finally/重命名清理。 | **接受为已知限制**：瞬态小文件；由 FIX05 补记一行。不派任务。 |
| P2-10 | P2 | OpenCode `patch`/`apply_patch` 残留窗口（before 检查与工具写之间的外部写无法从最终字节区分）。 | **接受为已知限制**：已记入模块头、插件 README、`KNOWN_LIMITATIONS.md` §2，收据刻意不用 `OK`；建议优先用 edit/write。 |
| P2-11 | P2 | T009 未在真实 OpenCode 服务器实跑；T010 `INDEX.json` 的 `generatedAt` 每次重跑被重写。 | **接受为已知限制**：均已记入 `KNOWN_LIMITATIONS.md` §2/§8；重跑后须 `git checkout` 恢复 INDEX（本审查已执行）。 |
| P2-12 | P2 | `snapshot.json` 为 §3.3 列表外新增文件。 | **接受**：§3.3 用“包含”而非“仅包含”；`base.bin` 无元数据，不存它无法重读；已记入 `KNOWN_LIMITATIONS.md` §8。 |
| P2-13 | P2 | 项目书 §8.2 简写 `@@`（无行号范围）被拒。 | **接受**：git 本身亦拒；已记入 `KNOWN_LIMITATIONS.md` §5；放宽须另开任务。 |
| P2-14 | P2 | 相邻行编辑是冲突（项目书 §8.2+§8.3 例对）。 | **接受**：跟 git 语义；已记入 `KNOWN_LIMITATIONS.md` §5；T010 的 15 组非重叠样本均用分隔行；本审查 P6 探针复核冲突块与 git 一致。 |
| P2-15 | P2 | T006 交接曾称“`src/commit/` 内无 `fs.writeFile`”不准确。 | **已核实合规，关闭**：`linux.ts:433` 写 `.patchrace-candidate-*` 暂存（`wx`、0600、fsync、读回重哈希），目标只经守卫交换改动；`capability.ts:73-74` 写探测文件。无行动。 |
| P2-16 | P2 | T004-FIX01 上下文行后标记拒绝。 | 同 P2-01，已记录，无行动。 |
| P2-17 | P2 | S7/T010 APPLIED 数时序相关（0/1，从不为 2）。 | **接受**：已记入 `KNOWN_LIMITATIONS.md` §6；验收口径为“0 丢失 + 终态合法”，本审查重跑复核一致。 |

---

## 5. TASK_INDEX 已记录项逐项裁决

| TASK_INDEX 项 | 裁决 |
|---|---|
| CRLF 基线 + LF 补丁无法应用 | 接受为已知限制（P2-02；git 自身行为，归一化会破字节精确契约） |
| OpenCode patch 残留窗口 | 接受为已知限制（P2-10；已三处明说，收据措辞已区分） |
| S7 APPLIED 数时序相关 | 验收口径正确（P2-17；0 丢失 + 终态合法；本审查重跑 100/100 复核） |
| `snapshot.json` 为 §3.3 列表外新增 | 接受（P2-12；§3.3“包含”非“仅包含”） |
| 项目书 §8.2 简写 `@@` 被拒绝 | 接受（P2-13；git 同） |
| 相邻行编辑是冲突 | 接受（P2-14；跟 git；P6 探针复核） |
| T006 两处 `fs.writeFile` 是否合规 | 合规，关闭（P2-15） |
| T004-FIX01 上下文行后标记拒绝 | 接受为已知限制（P2-01/P2-16；git 接受但范围外，已记录） |
| T011 见证行号为合并输出行号 | 接受（报告每块旁明文；P6 探针复核坐标系一致） |
| `claude-code.ts` 同名 `isEntryPoint()` 仍用旧式比对 | **须跟进修**（P1-03；已复现静默 fail-open） |
| T009 未在真实 OpenCode 服务器实跑 | 接受为已知限制（P2-11；已记录；终审须知） |
| T010 的 `INDEX.json` 时间戳重写 | 接受为已知限制（P2-11；重跑后已恢复提交态） |
| T012-FIX01 修复本身 | 复核通过：realpath + dev/ino 同文件比对 + fail-loud 守卫正确；8 子进程测试在全量中通过；CLI 经链接调用实测有输出（T012 总控复现 + 本审查全量通过佐证） |
| T004-FIX01 修复本身 | 复核通过：hunk 末标记两位置均消费；`diffNeedsHunkFinalMarker` 保留作诊断；`git apply --check` 仍为第二道门；patch 35/35 在全量中通过 |

---

## 6. 隐私与安全审计（实测）

- **网络/遥测：** `grep -rn -E 'fetch\(|http\.|https\.|WebSocket|telemetry|analytics' src scripts` —— 除注释/文档字符串外零命中；无 `eval`/`Function`；`spawn` 仅调 `git`、`cc`（构建 helper）、`node`（verify-docs 自检）与已构建的 `exchange` helper。结论与 `SECURITY.md`“No telemetry”一致。
- **权限：** 本审查 CLI 实测 state 目录 0700、文件（`base.bin`）0600；`store.ts` 的 `mkdir`+`chmod` 强制与之一致；适配器 staging 文件 0600、staging 目录 0700（代码审阅）。
- **路径穿越 / symlink / TOCTOU / 竞态：** 路径策略逐组件 lstat；交换双端守卫每次调用（含回滚）；`renameat2` 交换前后均有哈希核验（displaced 先落 recovery、step-8 复核目标与 recovery）；`validateTargetFile` 与后续 `readFile` 之间存在固有 TOCTOU 窗口，但所有决策都以实读字节的哈希为准、且 provider 在交换前重验，故窗口内写只会导致拒绝或回滚，不会导致静默覆盖。未发现可复现的穿越/竞态旁路。
- **HTML 转义：** 五字符全转义；`countExternalReferences` 覆盖全部取资源元素；fail-closed 校验在 receipt/witness/文本哈希任一不符时拒渲（P1-02 正是该校验在起作用——校验本身正确，错在陈旧 witness 未被清理）。
- **CLI 退出码与收据：** 逐命令核对与项目书 §7.2 一致；`apply` 的 `STAGED_ONLY`→12、`CLEAN_REBASE`→10 为书中未明文的合理映射；收据 `targetUnchanged` 与实际行为一致（P6 探针：conflict 后目标未变、收据如实）。

---

## 7. 文档诚实性

- `README.md` / `SECURITY.md` / `KNOWN_LIMITATIONS.md` / `THIRD_PARTY_NOTICES.md`：`npm run verify:docs` PASS（54 包、T010 100/100 LOST 0、冲突 25/25、应用 35/35、T001 8/8 均对证据）；五文档 TBD 0（T012 植入反向测试验证门禁生效）。
- **唯一过期处：** `KNOWN_LIMITATIONS.md` §9（npm-link 缺陷称“未修复”，实际 T012-FIX01 已修）→ P2-04 修复任务。
- 其余 TASK_INDEX 发现均已载入 KNOWN_LIMITATIONS（§2 残留窗口、§4 CRLF、§5 `@@`/相邻行/上下文标记、§6 APPLIED 时序、§7 行号/CRLF 显示、§8 snapshot.json/两处 writeFile/INDEX 时间戳、§9 npm-link 除外已过期、§3 Windows NOT_TESTED）。无隐瞒。
- `docs/ARCHITECTURE.md`、`INTERFACES.md`、`TEST_MATRIX.md`、`examples/`、`.opencode/plugins/patchrace/README.md` 与代码一致（抽查；插件 README 亦载明残留窗口）。

---

## 8. 验收命令与实测结果（数字以实测为准）

| 命令 | 结果 | 备注 |
|---|---|---|
| `npm run typecheck` | exit 0 | `tsc --noEmit` 零错误 |
| `npm test`（全量） | **339/339**，15 文件，exit 0 | 与 TASK_INDEX 一致 |
| `npm run repro:100` | **100/100**，LOST 0，冲突 25/25，正常应用 35/35，exit 0 | 证据 `06_runtime_evidence/t010-race/run-2026-12-02T22-27-10-419Z/repro-100.json`；分类 clean 20/20、stale 20/20、non-overlap 15/15、overlap 15/15、exchange-window 15/15、concurrent 10/10、unsupported 5/5 |
| `npm run test:race` | **2/2**，exit 0 | |
| `npm run verify:docs` | PASS（54 包、T010 100/100、T001 8/8），exit 0 | |
| `npm run build` | exit 0 | `tsc` + launcher |
| `npm run verify:release`（新建） | **PASS**，exit 0 | 依次 typecheck + 全量 339/339 + repro:100 100/100 + test:race 2/2 + verify:docs + build；证据 `06_runtime_evidence/t010-race/run-2026-12-02T22-28-56-844Z/repro-100.json` |
| `npm run probe:commit` | 未重跑（T001 证据 8/8 仍有效；本次每次 `apply` 前 provider 均重跑功能性探测） | — |
| `npm run test:commit` / `test:cli` | 包含在全量 339 内 | — |

`repro:100` 每次重跑重写 `fixtures/schedules/INDEX.json` 的 `generatedAt`（内容不变）；本审查每次跑后均已 `git checkout` 恢复为提交态。

---

## 9. 本次改动（RESULT_COMMIT 内容）

- **新建 `scripts/verify-release.mjs`**（门禁脚本，任务明确允许的唯一例外）+ `package.json` 接入 `"verify:release"` 一行。**生产源码零改动**（`src/`、`scripts/` 生产脚本除新建的 verify-release 外、`package.json` 业务字段一律未动）。
- **新建 `reviews/T013_REVIEW.md`**（本文件）、**`05_reviews/REVIEW_INDEX.md`**（逐文件 SHA-256 覆盖索引）、**`fixes/` 任务包 6 份**（见 §10）。
- **未动：** `01_spec/`、`03_tasks/`、T001–T012 证据、P035 任何文件。
- `git status`：`M package.json`、`?? scripts/verify-release.mjs`、`?? reviews/`、`?? fixes/`、`?? 05_reviews/REVIEW_INDEX.md`，另有 `repro:100` 两次运行产生的新证据目录（`run-2026-12-02T22-27-10-419Z/`、`run-2026-12-02T22-28-56-844Z/`，untracked；其余 `run-*` 目录为 T006/T010 历史遗留）。

---

## 10. 修复任务包（fixes/）

| 任务卡 | 缺陷 | 级别 |
|---|---|---|
| `fixes/T013-FIX01-diff-header-false-positive.md` | `--- `/`+++ ` 全行计数误判合法 diff 为多文件 | P1 |
| `fixes/T013-FIX02-stale-witness-inspect.md` | 陈旧 witness 使 READY 后 `inspect` 失败 | P1 |
| `fixes/T013-FIX03-claude-adapter-entrypoint.md` | Claude 适配器入口旧式比对，链接调用静默 fail-open | P1 |
| `fixes/T013-FIX04-adapter-dotdot-filename.md` | 适配器误拒 `..foo` 文件名 | P2 |
| `fixes/T013-FIX05-docs-known-limitations.md` | KNOWN_LIMITATIONS §9 过期 + 补记 T013 接受项 | P2（纯文档） |
| `fixes/T013-FIX06-readsnapshot-validation.md` | `readSnapshot` 不校验记录字段 | P2 |

每份任务卡含缺陷、复现步骤、改动范围、验收命令。修复须另开新会话、单独派发；审查者未改任何生产源码。

---

## 11. 审查本身的局限（KNOWN_LIMITATIONS of this review）

- 无 Windows 真机：Windows 路径（`ReplaceFileW`、Windows 路径策略）只审了门禁代码，未实跑；与 T001 的 NOT_TESTED 标注一致。
- 未实跑真实 OpenCode 服务器：T009 适配器只审了合成 fixture replay 的代码与测试；插件入口（`.opencode/plugins/patchrace/index.ts`）只做了静态审阅（`@opencode/plugin` 由运行时提供，本机无该包）。
- 未实跑真实 Claude Code hook 环境：P1-03 的复现是子进程级（stdin JSON → 进程），不是接在 Claude Code 里的端到端。
- 测试文件未逐行重读：全量 339/339 通过 + 关键断言抽查；测试本身的正确性以 T010 独立 oracle（仅 import `node:crypto`，已核）与 100 组回归为据。
- 审查期间未接受新合入：审查对象为冻结候选树；`af43f9b` 与之仅差派单行（已核）。

---

## 12. DONE_DEFINITION 对照

| 完成定义 | 状态 |
|---|---|
| P0 清零 | ✅ P0 0 项 |
| P1 清零 | ❌ **未清零**：P1-01、P1-02、P1-03 共 3 项，均已复现并写好修复任务卡，待总控派发修复 + 复审 |
| P2 有明确处置 | ✅ 17 项：修复任务 3 项（P2-03、P2-04、P2-05），接受为已知限制 14 项（其中 P2-07、P2-09 由 FIX05 补记进 KNOWN_LIMITATIONS） |
| 文件覆盖 100% | ✅ 生产源码 + 脚本 25/25 文件逐文件审查 |
| `npm run verify:release` + 复跑 T010 | ✅ verify:release PASS（exit 0）；repro:100 100/100、test:race 2/2 |
| 审查者未改生产源码 | ✅ 唯一改动为门禁脚本新建 + package.json 接入一行 |

**总论：** 核心安全机制（stale 拒绝、原子交换、displaced 核验与回滚、恢复留存、路径策略、零网络/遥测、权限）经逐文件审查与复现探针验证是扎实的，100 组回归与全量测试全部通过；但 3 个 P1 均为已复现的确定性缺陷（合法 diff 误拒、常用流程下 `inspect` 失效、Claude hook 链接调用静默失保），须修复并复审后方可进入 T014 冻结。建议总控先派 FIX01–FIX03（P1），再派 FIX04–FIX06（P2），修复后由新会话复跑 `npm run verify:release` + 本报告 §4 的三条复现命令核验。
