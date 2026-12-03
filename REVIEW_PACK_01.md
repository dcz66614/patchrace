# P037 PatchRace — REVIEW_PACK_01（独立终审包，v1.0.0）

- **Release:** `patchrace-1.0.0`
- **Freeze commit (BASE_COMMIT):** `7faeb287c6cb0ddcf9edfb56bea82d5d87428ae5`
  （`7faeb28`，“P037-T014-FIX02: correct SECURITY.md stale sentence (T013/T014 'not yet happened') and re-freeze inputs”；其父提交 `c57b7a1` 为 T014-FIX01 核验提交）
- **Freeze date:** 2026-12-02 (UTC)
- **Package in this release:** `dist/patchrace-1.0.0.zip`
- **Manifest:** `07_release/manifest.json`（含逐文件 SHA-256、ZIP 自身哈希、测试数字）
- **Checksum file:** `07_release/SHA256SUMS`
- **Release file index:** `07_release/REVIEW_INDEX.md`
- **Review pack number:** 01（首个发布级终审包；T013 的审查包为 REVIEW_PACK_T013，见
  `reviews/T013_REVIEW.md` 与 `05_reviews/REVIEW_INDEX.md`）
- **License:** MIT. **Data:** synthetic fixtures only; no real user code, no telemetry,
  no network use at runtime.

本包的目标：**一个没读过本项目的人，仅凭本包 + 发布 ZIP + manifest，就能独立复核
v1.0.0 的全部验收结论。** 所有数字均为 2026-12-02 冻结当日在本机实测（T014-FIX02 重冻，见 §7），
不是计划数字。复核命令见 §8；哈希校验见 §1。

---

## 1. 如何校验本包（先做这一步）

```bash
# 1) 解包（ZIP 内以 patchrace-1.0.0/ 为前缀）
unzip dist/patchrace-1.0.0.zip
cd patchrace-1.0.0

# 2) 逐文件 SHA-256 全量校验（SHA256SUMS 在仓库 07_release/ 内；其路径为包内相对
#    路径，须在解包目录内执行；ZIP 内 REVIEW_PACK_01.md 本节即校验说明）
cd patchrace-1.0.0
sha256sum -c <仓库绝对路径>/07_release/SHA256SUMS   # 218 行全部 OK

# 3) ZIP 自身哈希（与 manifest.json 的 zip.sha256 对照）
sha256sum ../dist/patchrace-1.0.0.zip

# 4) 一键交接门禁（在仓库根执行；重算全部哈希、核对 ZIP 成员、核对冻结提交）
npm run verify:handoff    # 须 exit 0；任一失败即非零退出并点名失败项

# 5) 完整发布门禁（重跑 typecheck + 全量测试 + repro:100 + test:race + verify:docs + build）
npm run verify:release    # 须 exit 0
```

`verify:handoff` 的检查清单（见 `scripts/verify-handoff.mjs` 文件头）：
manifest 字段与版本号、冻结提交存在性、全部文件的工作树哈希与字节数、
被追踪文件相对冻结提交零修改、ZIP 尺寸与哈希、ZIP 成员集合与 manifest
完全一致（无 `node_modules/`、`dist/`、`.git/`、`06_runtime_evidence/*/work/`
成员）、每个 ZIP 成员解包后哈希、SHA256SUMS 与 manifest 一致、
REVIEW_INDEX.md 表格与 manifest 一致、无占位标记、REVIEW_PACK 必备章节、
manifest 测试数字与冻结门禁一致（376/376、100/100、LOST 0、25/25、35/35、2/2）。

---

## 2. 项目书要点（PROJECT_BOOK.md 1.0.0，SPEC_FROZEN）

PatchRace 是一个**本地优先、跨 AI 编程工具的补丁写入一致性保护器**。
AI Coding Agent 依据旧文件生成补丁时，PatchRace 在写入前证明补丁对应的文件版本
是否仍然有效；文件已被用户、IDE 或另一代理修改时，拒绝盲目覆盖，给出三方冲突见证，
并保留可恢复的各方版本。

v1.0 正式范围（项目书 §0.3）：
- 单个 UTF-8 文本文件的一次补丁事务；
- `patchrace read` 或受支持适配器捕获的不可变基础快照；
- Git unified diff；SHA-256 基线核验；
- Git `apply` / `merge-file` 作为补丁应用和三方合并内核；
- 单文件原子替换/交换、被替换版本留存和提交后核验；
- Claude Code 与 OpenCode V2 两个明确适配器；
- 本地 CLI、JSON 结果和静态 HTML 冲突见证报告。

v1.0 不声称（项目书 §2.4、§3.2）：拦截任意 shell 命令、所有 MCP 插件、任意编辑器
扩展或任意文件系统写入；多文件原子事务；二进制文件；自动解决语义冲突；
自动选择“用户版”或“代理版”；自动 git commit/push；远程云同步。
适配器未覆盖的写入通道必须被使用者关闭、限制，或明确标为不受保护。

安全承诺的精确定义（项目书 §3.3）：“0 次人工修改被覆盖”在验收中定义为：
操作后，任何已写入的人工版本内容都必须仍在目标文件或 PatchRace 恢复区中可找回，
不得静默销毁。对正常 stale-base 拒绝，目标文件必须保持逐字节不变。
提交窗口内发生特殊竞态、若不能安全回滚，必须进入 `RECOVERY_REQUIRED`，
保留所有版本并明确告警，不得报告成功。

退出码（项目书 §7.2）：0 APPLIED；10 STALE_BASE；11 CONFLICT；
12 UNSUPPORTED；13 PATH_REJECTED；14 RECOVERY_REQUIRED；20 INTERNAL_ERROR。
禁止提供 `--force`、`--ours`、`--theirs` 自动覆盖快捷方式。

---

## 3. 冻结规格锚点（承诺 → 项目书章节 → 实现 → 验证）

| 承诺 | 项目书章节 | 实现位置 | 验证（冻结当日实测） |
|---|---|---|---|
| 绝不无条件覆盖：stale 即拒、目标逐字节不变 | §3.3、§4.2、§9.2 | `src/cli/index.ts` performCheck；`src/commit/linux.ts` step-2 预检 | repro:100 stale 20/20；全量 376/376 |
| 三方见证：冲突区段 + 行号 + 三栏 | §4.3、§5.3、§10 | `src/core/merge.ts`、`src/core/witness.ts`、`src/report/html.ts` | 冲突识别 25/25；报告 19/19，0 外链 |
| 原子交换：不用 `hash → fs.writeFile` | §5.4（8 步）、§13.1 | `src/commit/linux.ts` 全事务经 renameat2 守卫交换；`native/linux/exchange.c` | T001 probe 8/8；T006 14/14；repro:commit-race 7/7 |
| 恢复：被置换版本留存、回滚、失败进 RECOVERY_REQUIRED | §3.3、§5.4 步骤 4–8、§7.1 | `src/commit/linux.ts` step-4 先落 recovery 再回滚 | repro:100 exchange-window 15/15、concurrent 10/10，LOST 0 |
| 能力探测须在真实目标文件系统上做，未知即 fail closed | §5.4 末段、§13.2 | `src/commit/capability.ts` 功能性探测 | probe 8/8；每次 apply 前重跑探测 |
| 单文件 / UTF-8 / 5 MiB / diff 1 MiB / 拒 binary/symlink/hardlink/rename/delete | §3.2、§5.2、§5.5 | `src/core/path-policy.ts`、`src/core/patch.ts`、`src/core/snapshot.ts` | path-policy 35/35（T002）；patch 35/35（含 T004-FIX01 新增 10） |
| 无 `--force/--ours/--theirs` | §4.4 | `src/cli/index.ts` FORBIDDEN_FLAGS（exit 20） | CLI 44/44（T007；后增至 48/48，FIX02） |
| 无 LLM/GPU/收费 API/账号/云/遥测 | §3.1、§12 | 全仓 grep 零网络调用；零运行时依赖 | T012 离线冒烟（`unshare -n`）通过；`npm ls --all` 干净 |
| state 目录 0700 / 文件 0600 | §12 | `src/storage/store.ts` | T013 实测 state 目录 0700、`base.bin` 0600 |
| 适配器不宣称未覆盖通道 | §0.3、§2.4、§3 | 两适配器 `protected:false` + `UNPROTECTED_CHANNELS` 明文 | claude 48/48；opencode 57/57 |
| 报告静态离线、无外链、无 XSS | §4.3、§10 | `src/report/html.ts` 转义 + fail-closed 校验 | T011 4 份 HTML 均 0 外链、0 原始 `<script` |
| 退出码与决策一致 | §7.2 | `src/core/types.ts` exitCodeForDecision + CLI 映射 | CLI 全流程 48/48 |

（此表以 T013 审查报告 §3 门禁锚定表为基线，数字更新到冻结当日实测。）

---

## 4. 每任务验收证据索引

结果提交为 `03_tasks/TASK_INDEX.md` 记录值；全部任务 DONE 且经总控核验。
证据目录 `06_runtime_evidence/` 已在 git 中，不随 ZIP 附带大体积过程证据；
ZIP 内 `evidence/` 只收录索引与关键 JSON（见 §5）。

| 任务 | 名称 | 结果提交 | 验收（冻结前最后核验值） | 关键证据 |
|---|---|---|---|---|
| T001 | 环境发现与条件提交能力探测 | `67ed7e0` | `probe:commit` 8/8 PASS；Linux renameat2 真实可用；Windows NOT_TESTED | `06_runtime_evidence/t001-probe/result.json` |
| T002 | 接口、状态机和路径威胁模型 | `3d26dc1` | typecheck 0；path-policy 35/35；全量 35/35 | `03_tasks/TASK_INDEX.md` T002 行 |
| T003 | 快照、SHA-256 与本地存储 | `f87cf32` | snapshot/hash/storage 39/39；全量 74/74 | 同上 |
| T004 | Unified diff 验证与暂存应用 | `9cbdfd4` | patch 25/25；全量 99/99 | 同上 |
| T005 | 三方合并与冲突见证 | `5c5c48e` | merge/witness 45/45；全量 144/144 | 同上 |
| T006 | 原子提交、回滚与恢复提供器 | `609241e` | test:commit 14/14；repro:commit-race 7/7；全量 158/158 | `06_runtime_evidence/t006-commit/` |
| T007 | CLI、JSON 输出和退出码 | `c7d8a27` | test:cli 44/44；全量 202/202；build 0 | 同上 |
| T008 | Claude Code 适配器 | `8ae6f56` | adapters/claude 38/38；全量 240/240 | 同上 |
| T009 | OpenCode V2 适配器 | `2cf4fed` | adapters/opencode 57/57；全量 310/310 | 同上 |
| T004-FIX01 | hunk 解析器接受 `\ No newline` 末行标记 | `876c511` | patch 35/35；claude 41/41 | `03_tasks/TASK_INDEX.md` |
| T010 | 100 组确定性竞态回归与独立 Oracle | `b11c94a` | repro:100 100/100；test:race 2/2；全量 312/312 | `06_runtime_evidence/t010-race/` |
| T011 | 静态 HTML 冲突见证 | `4cc0a91` | report 19/19；全量 331/331；4 份 HTML 0 外链 | `06_runtime_evidence/t011-report/` |
| T012 | 隐私、许可证、运行文档 | `0a19417` | verify:docs PASS；`npm ls --all` 干净；五文档零占位标记；全量 331/331 | `06_runtime_evidence/t012-docs/` |
| T012-FIX01 | npm link 后二进制静默无输出 | `69ff2ff` | 链接调用 `--version`/`--help` 有输出；新测试 8/8；全量 339/339 | 同上 |
| T013 | 独立源码审查与修复 | `5433ff9` | 25/25 文件审查；P0 0、P1 3、P2 17；verify:release PASS；全量 339/339；repro:100 100/100 | `reviews/T013_REVIEW.md`；`05_reviews/REVIEW_INDEX.md` |
| T013-FIX01 | P1-01：diff 头计数误判合法 diff 为多文件 | `3320ffa` | 复现探针重跑通过；patch + path-policy 77/77；全量 364/364；repro:100 100/100 | `fixes/T013-FIX01-diff-header-false-positive.md` |
| T013-FIX02 | P1-02：陈旧 witness 使 READY 后 inspect 失败 | `58d8f35` | 复现全流程重跑：inspect2 exit 0、decision READY；test:cli 48/48 | `fixes/T013-FIX02-stale-witness-inspect.md`；`06_runtime_evidence/t013-fix02/manual-repro.log` |
| T013-FIX03 | P1-03：Claude 适配器入口链接调用静默 fail-open | `8cf2d2d` | 复现探针重跑：链接调用 690 字节 = 直接调用；新测试 7/7；claude 合计 48/48；全量 364/364 | `fixes/T013-FIX03-claude-adapter-entrypoint.md` |
| T013-FIX04 | P2-03：适配器误拒 `..foo` 文件名 | `088b443` | 复现探针重跑：两适配器 `..foo` → `"..foo"`、越界仍 null；adapters 110/110；全量 376/376 | `fixes/T013-FIX04-adapter-dotdot-filename.md` |
| T013-FIX05 | P2-04：KNOWN_LIMITATIONS §9 过期 + 补记接受项 | `7e946e9` | verify:docs PASS；五文档零占位标记 | `fixes/T013-FIX05-docs-known-limitations.md` |
| T013-FIX06 | P2-05：readSnapshot 不校验记录字段 | `296f536` | storage 24/24；全量 364/364；三类篡改均被拒 | `fixes/T013-FIX06-readsnapshot-validation.md` |
| T013-REVERIFY | 独立复审：P1/P2 修复落地核验 | —（复审，无新提交） | **VERDICT：可进 T014**；verify:release 全绿；全量 376/376；repro:100 100/100；三条 P1 复现命令全过；祖先链无夹带 | `03_tasks/TASK_INDEX.md` T013-REVERIFY 行 |
| T014 | 集成、冻结和发布证据 | （见 manifest.json，`ea065fe`） | 见 §7：全部验收命令 exit 0 | `06_runtime_evidence/t014-freeze/` |
| T014-FIX01 | 版本对齐 0.1.0 → 1.0.0 并重冻发布包 | （见 manifest.json，`21c9f60`） | 见 §7：全部验收命令 exit 0（重测） | `06_runtime_evidence/t014-fix01/` |
| T014-FIX02 | 修正 SECURITY.md 过时句（T013/T014“尚未发生”）并重冻发布包 | （本任务；见 manifest.json） | 见 §7：全部验收命令 exit 0（重测） | `06_runtime_evidence/t014-fix02/` |

祖先链：冻结提交 `7faeb28` 的祖先包含上述全部结果提交（T013-REVERIFY 已核
“祖先链无夹带”；T014 本身除新建 `scripts/verify-handoff.mjs` 与
`package.json` 接入一行外，未改任何生产源码——见 §9）。

---

## 5. 冻结树与发布包内容

- **冻结提交：** `7faeb287c6cb0ddcf9edfb56bea82d5d87428ae5`（完整 SHA，见 manifest.json）。
- **发布 ZIP：** `dist/patchrace-1.0.0.zip`（哈希与字节数见 manifest.json 的 `zip` 字段；
  `verify:handoff` 独立重算核对，不只信生成脚本输出）。
- **ZIP 内容：** 源码 `src/` + 适配器插件（`.opencode/plugins/patchrace/`、
  `src/adapters/`、`examples/claude-code-settings.json`）+ 文档
  （`README.md`、`SECURITY.md`、`KNOWN_LIMITATIONS.md`、`THIRD_PARTY_NOTICES.md`、
  `LICENSE`、`docs/`）+ `package.json` + `package-lock.json` + `tsconfig.json` +
  `scripts/`（构建与门禁脚本，含新建的 `verify-handoff.mjs`）+
  `tests/` + `fixtures/`（测试与回归夹具）+ `native/linux/exchange.c`（Linux
  提交 helper 源码；二进制由 `ensureExchangeBinary` 在运行时用 `cc` 现场编译，
  不进包）+ 冻结规格 `01_spec/` + 任务索引 `03_tasks/TASK_INDEX.md` +
  T013 审查基线 `05_reviews/REVIEW_INDEX.md` + `reviews/T013_REVIEW.md` +
  6 份修复任务卡 `fixes/` + 发布文件（`manifest.json`、`SHA256SUMS`、
  `REVIEW_INDEX.md`、`REVIEW_PACK_01.md`）+ `evidence/`（索引与关键 JSON，见下）。
- **ZIP 排除：** `node_modules/`、`dist/` 构建产物（接收方 `npm ci` + `npm run build`
  可重建）、`.git/`、`06_runtime_evidence/` 的 `work/` 复现目录等大体积过程证据。
- **ZIP 内 `evidence/` 收录（仅索引与关键 JSON）：**
  `evidence/EVIDENCE_INDEX.md`（全部关键证据的仓库内路径索引）、
  `evidence/t001-probe-result.json`（T001 能力探测 8/8）、
  `evidence/t010-repro-100.json`（冻结当日 repro:100 全量结果，100/100）。
  全部过程证据仍在 git 的 `06_runtime_evidence/` 中（约 49 MB，2083 个文件），
  不必进 ZIP；manifest.json 的 `evidence` 字段列出仓库内路径。
- **SHA256SUMS 校验说明：** 见 §1；文件内每行格式为 `<sha256>  <包内相对路径>`，
  覆盖 ZIP 全部成员（含 manifest.json 自身）。

---

## 6. T013 审查结论与全部 P1/P2 处置

审查报告：`reviews/T013_REVIEW.md`（审查者：独立审查会话，与 T001–T012 施工者
不同会话；审查对象冻结候选 `1a5d3b8`，25/25 文件完整读取，100% 覆盖）。
审查结论原文：**P0 0 项；P1 3 项（均已复现，须修复后复审）；P2 17 项（均已明确处置：
修复任务 3 项 + 接受为已知限制 14 项）。P0/P1 未清零前不得发布。**

### P1（3/3 已关闭，总控复现核验 + 独立复审确认）

| 编号 | 缺陷 | 修复任务 / 提交 | 处置结果 |
|---|---|---|---|
| P1-01 | diff 头计数把 hunk 体内 `--- `/`+++ ` 行误算为文件头，合法单文件 diff 被判多文件（fail-closed 方向，无数据丢失） | FIX01 / `3320ffa` | 只在首个 `@@` 之前统计 `--- `/`+++ `；patch + path-policy 77/77；复现探针通过 |
| P1-02 | 陈旧 `witness.json` 使 `inspect` 在 READY 后确定性失败 | FIX02 / `58d8f35` | READY/UNSUPPORTED 时删除陈旧 witness/merged；复现全流程：inspect2 exit 0、READY |
| P1-03 | `claude-code.ts` 的 `isEntryPoint()` 仍用旧式比对，符号链接调用时静默退出 0，hook 全程不跑（fail-open） | FIX03 / `8cf2d2d` | realpath 后比对 + 同文件 dev/ino 比对 + fail-loud 守卫；链接调用 690 字节 = 直接调用 |

### P2（17/17 已处置：修复 6 项中的 3 项为 P2 修复，其余接受为已知限制/设计）

| 编号 | 内容 | 处置 |
|---|---|---|
| P2-01 | 上下文行后的 `\ No newline` 标记仍被拒（git 接受） | 接受为已知限制，记入 KNOWN_LIMITATIONS §5 |
| P2-02 | CRLF 基线 + LF 补丁无法应用（git 自身行为） | 接受为已知限制，记入 KNOWN_LIMITATIONS §4 |
| P2-03 | 两适配器误拒 `..foo` 文件名 | 修复 FIX04 / `088b443` |
| P2-04 | KNOWN_LIMITATIONS §9 过期（npm-link 缺陷称“未修复”，实际已修） | 修复 FIX05 / `7e946e9`（纯文档） |
| P2-05 | `readSnapshot` 不校验记录字段 | 修复 FIX06 / `296f536` |
| P2-06 | 状态机转移表只在测试中断言，未被生产流程运行时查表 | 接受为设计：转移表 + 测试 + 100 组回归共同覆盖 |
| P2-07 | `lineEnding` 只记录、从未被消费 | 接受为已知限制，由 FIX05 补记 |
| P2-08 | OpenCode after-hook 无关联字段时回落到“唯一 pending 记录” | 接受为已知限制；提交仍受 provider 新鲜度重验保护 |
| P2-09 | 崩溃残留：能力探测 tmp 目录与 store `.<name>.tmp-*` 可能残留 | 接受为已知限制，由 FIX05 补记 |
| P2-10 | OpenCode `patch`/`apply_patch` 残留窗口 | 接受为已知限制；已三处明说，收据刻意不用 `OK` |
| P2-11 | T009 未在真实 OpenCode 服务器实跑；`INDEX.json` 的 `generatedAt` 每次重跑被重写 | 接受为已知限制；重跑后须 `git checkout` 恢复 INDEX |
| P2-12 | `snapshot.json` 为计划 §3.3 列表外新增文件 | 接受：§3.3 用“包含”而非“仅包含” |
| P2-13 | 项目书 §8.2 简写 `@@`（无行号范围）被拒 | 接受：git 本身亦拒 |
| P2-14 | 相邻行编辑是冲突（项目书 §8.2+§8.3 例对） | 接受：跟 git 语义；T010 15 组非重叠样本均用分隔行 |
| P2-15 | T006 交接曾称“`src/commit/` 内无 `fs.writeFile`”不准确 | 已核实合规，关闭：两处写均为暂存/探测文件，目标只经守卫交换改动 |
| P2-16 | T004-FIX01 上下文行后标记拒绝 | 同 P2-01，已记录，无行动 |
| P2-17 | S7/T010 APPLIED 数时序相关（0/1，从不为 2） | 接受：验收口径为“0 丢失 + 终态合法” |

T013-REVERIFY（独立复审，新会话）结论：**可进 T014**——verify:release 全绿、
全量 376/376、repro:100 100/100、三条 P1 复现命令全过、祖先链无夹带。
（首次 verify:release 曾被 VM 重启打断 22:54–22:55，完整重跑后 exit 0。）

---

## 7. 冻结当日实测数字（T014-FIX02 重冻，2026-12-02，全部 exit 0）

完整日志：`06_runtime_evidence/t014-fix02/`（每条命令独立日志 + 退出码文件；T014-FIX01 日志仍在 `06_runtime_evidence/t014-fix01/`，T014 原始日志仍在 `06_runtime_evidence/t014-freeze/`）。

| 验收命令 | 结果 | 证据日志 |
|---|---|---|
| `npm ci` | exit 0 | `01-npm-ci.log` |
| `npm run typecheck` | exit 0（`tsc --noEmit` 零错误） | `02-typecheck.log` |
| `npm test`（全量） | **376/376**，16 个文件，exit 0 | `03-test.log` |
| `npm run repro:100` | **100/100**，LOST_HUMAN_CONTENT 0，冲突 25/25，正常应用 35/35；分类 clean 20/20、stale 20/20、non-overlap 15/15、overlap 15/15、exchange-window 15/15、concurrent 10/10、unsupported 5/5 | `04-repro-100.log`；`06_runtime_evidence/t010-race/run-2026-12-02T23-27-36-623Z/repro-100.json` |
| `npm run test:race` | **2/2**，exit 0 | `05-test-race.log` |
| `npm run verify:docs` | PASS（4 文档 + LICENSE，54 包，T010 100/100 LOST 0 冲突 25/25 应用 35/35，T001 probe 8/8） | `06-verify-docs.log` |
| `npm run build` | exit 0（`tsc` + launcher `dist/cli.js`） | `07-build.log` |
| `npm run verify:release` | PASS（依次 typecheck + 全量 376/376 + repro:100 100/100 + test:race 2/2 + verify:docs + build） | `08-verify-release.log`；其内部 repro 运行 `run-2026-12-02T23-30-02-932Z/repro-100.json` |
| `npm run verify:handoff` | PASS（新建门禁，见 §1 清单） | `09-verify-handoff.log` |

环境：Node v24.22.1、npm 10.9.4、git 2.43.0、Linux（VM）。`repro:100` 每次重跑
重写 `fixtures/schedules/INDEX.json` 的 `generatedAt` 时间戳（内容不变，已知行为，
见 KNOWN_LIMITATIONS §8）；每次跑后均已 `git checkout` 恢复为提交态，冻结树干净。

---

## 8. 复现命令清单（接收方 / 终审复核用）

```bash
git rev-parse HEAD                       # 应为冻结提交（或其后仅含 T014-FIX02 发布文件的提交）
npm ci                                   # 零运行时依赖；仅安装 54 个开发包（见 THIRD_PARTY_NOTICES.md）
npm run typecheck                        # 0 错误
npm test                                 # 376/376
npm run repro:100                        # 100/100，LOST 0（约 30 秒；产生新 run 目录）
npm run test:race                        # 2/2
npm run verify:docs                      # PASS
npm run build                            # 生成 dist/cli.js
node dist/cli.js --version               # patchrace 1.0.0
node dist/cli.js --help                  # exit 0
npm run verify:release                   # PASS（全套门禁）
npm run verify:handoff                  # PASS（发布交接门禁）

# 最小端到端冒烟（合成文件，不碰真实代码）：
mkdir -p /tmp/pr-smoke && cd /tmp/pr-smoke && git init -q .
printf 'export function total(items: number[]) {\n  return items.reduce((sum, item) => sum + item, 0);\n}\n' > total.ts
node <repo>/dist/cli.js read total.ts --json
# 按 CLI 输出的快照 ID 准备/检查/应用补丁；完整流程见 README.md 与项目书 §4.4
```

---

## 9. 已知限制全文索引

全文见 `KNOWN_LIMITATIONS.md`（冻结树内，ZIP 内亦有）。以下为条目索引，
含 T013 接受的 P2 项；终审须知悉，任何一项都不构成发布阻断（P0/P1 已清零）：

- §1 范围：单文件、UTF-8、5 MiB、diff 1 MiB；不拦截任意 shell/MCP/编辑器写入。
- §2 适配器边界：OpenCode `patch`/`apply_patch` 残留窗口（P2-10）；after-hook
  唯一 pending 回落（P2-08）；T009 未在真实 OpenCode 服务器实跑（P2-11）。
- §3 平台：Linux renameat2 已实测；**Windows NOT_TESTED**（ReplaceFileW 只审了
  门禁代码，未实跑；`windows.ts` 恒返回 STAGED_ONLY）。
- §4 行尾：CRLF 基线 + LF 补丁无法应用（P2-02，git 自身行为）；`lineEnding`
  只记录不消费（P2-07）。
- §5 diff 语义：简写 `@@` 被拒（P2-13）；相邻行编辑是冲突（P2-14）；上下文行后
  `\ No newline` 标记被拒（P2-01/P2-16）；`snapshot.json` 为 §3.3 列表外新增文件（P2-12）。
- §6 并发：S7/T010 APPLIED 数时序相关（P2-17），验收口径为“0 丢失 + 终态合法”。
- §7 报告：见证行号为合并输出行号（非逐文件行号，报告内明文）；CRLF 内容行保留 `\r`。
- §8 过程证据：`INDEX.json` 的 `generatedAt` 每次重跑被重写（P2-11）；能力探测
  tmp 目录与 store 临时文件崩溃时可能残留（P2-09）；`src/commit/` 两处 `writeFile`
  均为合规暂存/探测写（P2-15）。
- §9 历史缺陷：npm-link 静默缺陷已由 T012-FIX01（`69ff2ff`）修复并复现核过（P2-04 已更新）。

---

## 10. 冻结说明、版本注记与回退

- **冻结范围：** 本任务只做集成、打包、哈希、证据。生产源码零改动；唯一新增文件为
  冻结基础设施 `scripts/verify-handoff.mjs`（任务卡明确允许新建）与发布文件
  （`07_release/` 四件 + `06_runtime_evidence/t014-freeze/` 证据）；
  `package.json` 仅接入 `"verify:handoff"` 一行脚本。
- **版本注记（T014-FIX01 已对齐，总控裁决已执行）：** 发布包按计划 §5 T014
  命名为 `patchrace-1.0.0`，manifest `version` 为 `1.0.0`；T014 冻结时仓库内
  `package.json` 的 `version` 仍为 `0.1.0`（T001–T013 全程审查过的状态，
  四份文档均以 v0.1.0 行文），总控裁决对齐到 1.0.0、不接受“manifest 为准、
  包内 0.1.0”的不一致状态进终审。T014-FIX01（冻结提交 `600056e`）已改：
  `package.json` / `package-lock.json` / `src/cli/index.ts` 的 `CLI_VERSION` /
  `README.md` / `SECURITY.md` / `KNOWN_LIMITATIONS.md` / `THIRD_PARTY_NOTICES.md`
  及 CLI 入口测试的版本字面量全部改为 `1.0.0`；`verify:docs` 仍强制要求
  package.json 版本与 README 及 `--version` 输出一致，现三者一致，
  `node dist/cli.js --version` 打印 `patchrace 1.0.0`。唯一保留的 `0.1.0`
  是 `KNOWN_LIMITATIONS.md` §9 的两处历史叙述（T012-FIX01 当时打印的版本，
  历史事实，不改写）。重冻后全部验收重测全绿（见 §7），发布包已重新生成。
- **SECURITY.md 过时句修正（T014-FIX02，冻结提交 `7faeb28`）：** `SECURITY.md`
  “Supported versions”节曾称独立审查（T013）与发布冻结（T014）“尚未发生”，
  与事实不符——T013 已完成（P0 0；P1 3 项已修复、独立复审通过），T014 冻结已
  完成。已改写为如实表述；仍未发出 `FINAL_VERDICT: PASS`（R1 终审尚未进行），
  故 v1.0.0 仍不是终审通过的生产加固版本。除该段文字与冻结脚本的证据目录
  指向外，无代码、无测试、无其他文档改动；重冻后全部验收重测全绿（见 §7）。
- **截图说明：** 本机无任何无头浏览器，未安装浏览器、未绘制 mock 图，不伪造截图。
  证据即 HTML 报告文件本身（T011 的 4 份报告在 `06_runtime_evidence/t011-report/`，
  离线任意浏览器打开即看；窄屏为同一响应式文档）。本包的复核不依赖截图。
- **回退：** 失败回退提交 = BASE_COMMIT `c57b7a15621c7bfc359fd89f79daa1f728870cb9`。
  本次冻结全部验收通过，无回退。任何后续改动都须另开任务，不得直接改冻结树。
- **发布状态：** 只有在独立终审 `FINAL_VERDICT: PASS` 后才能标记为完成
  （项目书 §14）。本包为终审材料，不代表已发布。
