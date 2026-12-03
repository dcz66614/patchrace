# P037 PatchRace — 接口契约文档

- **任务：** P037-T002（冻结）
- **规格依据：** `01_spec/IMPLEMENTATION_PLAN.md` §3（核心接口契约）、§5 T002；
  `01_spec/PROJECT_BOOK.md` §5（核心机制）、§6（架构与模块）、§7（数据结构与接口）
- **实现：** `src/core/types.ts`（类型与状态机）、`src/core/path-policy.ts`（路径策略）
- **示例：** `examples/interface-example.ts`（可运行，见 §6）

> 本文档是 §3.1/§3.2 的冻结抄录 + 落地说明。计划书与项目书原文为准；
> 本文档与代码不一致时，以计划书/项目书原文为准并开修复任务，不得擅自改代码迎合文档。

---

## 1. 统一请求（计划 §3.1 全文）

```ts
interface PrepareRequest {
  snapshotId: string;
  patchText: string;
  sourceTool: "cli" | "claude-code" | "opencode-v2";
}

interface CheckResult {
  decision:
    | "READY"
    | "STALE_BASE"
    | "STALE_BASE_CLEAN_REBASE"
    | "STALE_BASE_CONFLICT"
    | "UNSUPPORTED";
  baseSha256: string;
  currentSha256?: string;
  proposedSha256?: string;
  targetUnchanged: boolean;
  conflicts: ConflictBlock[];
}

interface CommitRequest {
  patchId: string;
  expectedBaseSha256: string;
  explicitApproval: boolean;
}

interface ConflictBlock {
  id: string;
  startLine: number;
  endLine: number;
  base: string[];
  current: string[];
  agent: string[];
}
```

补充说明（不改动上述字段）：

- `PrepareRequest.patchText` 必须是单文件 unified diff。多文件、binary、
  rename/delete/new-file/mode-change 的 diff 由路径策略（`validateDiffTargets`）
  先行拒绝，hunk 内容由 T004（`patch.ts`）再校验。任何失败都不触碰原目标文件。
- `CheckResult.targetUnchanged` 为真当且仅当本次 check 没有写目标文件。
  check 永远不写目标文件，所以正常 check 下它恒为真；它存在是为了让收据
  可以独立断言“拒绝时目标逐字节不变”。
- `CommitRequest.explicitApproval` 必须为 `true` 才能 live apply。clean-rebase
  候选还要求用户先显式接受合并候选、并以当前文件的新哈希重建基础快照，
  再走一次独立的 check（见 §2）。

## 2. 状态机（计划 §3.2 全文）

```text
CAPTURED
   |
   v
PREPARED
   |
   v
CHECK
   |-------------------------------|
   | base matches                  | base differs
   v                               v
READY                       STALE_BASE_ANALYSIS
   |                               |
   v                         |-----------|
COMMIT                       | clean     | conflict
   |                         v           v
   v                    CLEAN_REBASE   CONFLICT
VERIFY                         |
   |                           v
   v                     USER_ACCEPT
APPLIED                         |
                               v
                         NEW_BASE_CAPTURE
                               |
                               v
                             CHECK
```

**任何内部异常、能力不支持或回滚失败均不得进入 `APPLIED`。**

### 2.1 转移表（`src/core/types.ts` 中的 `STATE_TRANSITIONS`，代码即契约）

| 当前状态 | 允许的下一状态 |
|---|---|
| `CAPTURED` | `PREPARED`, `UNSUPPORTED` |
| `PREPARED` | `CHECK`, `UNSUPPORTED` |
| `CHECK` | `READY`, `STALE_BASE_ANALYSIS`, `UNSUPPORTED` |
| `READY` | `COMMIT`, `UNSUPPORTED` |
| `COMMIT` | `VERIFY`, `RECOVERY_REQUIRED`, `UNSUPPORTED` |
| `VERIFY` | `APPLIED`, `RECOVERY_REQUIRED`, `UNSUPPORTED` |
| `APPLIED` | —（终态） |
| `STALE_BASE_ANALYSIS` | `CLEAN_REBASE`, `CONFLICT`, `UNSUPPORTED` |
| `CLEAN_REBASE` | `USER_ACCEPT`, `UNSUPPORTED` |
| `CONFLICT` | —（终态，需人工在机器外决策） |
| `USER_ACCEPT` | `NEW_BASE_CAPTURE`, `UNSUPPORTED` |
| `NEW_BASE_CAPTURE` | `CHECK`, `UNSUPPORTED` |
| `RECOVERY_REQUIRED` | —（终态，需人工恢复；不得自动重进 `COMMIT`/`VERIFY`） |
| `STAGED_ONLY` | —（终态） |
| `UNSUPPORTED` | —（终态） |

Fail-closed 不变量（`tests/unit/path-policy.test.ts` 中有对应断言）：

1. `APPLIED` 只能从 `VERIFY` 到达，`VERIFY` 只能从 `COMMIT` 到达。
2. 任何错误/不支持/恢复状态都不能转移到 `APPLIED`，`RECOVERY_REQUIRED`
   不能转移回 `COMMIT` 或 `VERIFY`。
3. stale base 不能直达 `COMMIT`；必须经 `USER_ACCEPT` → `NEW_BASE_CAPTURE`
   → 新的 `CHECK` 得到 `READY` 后才能提交。
4. `CONFLICT` 不自动推进；只有人工在机器外重新捕获快照才能开始新一轮。

### 2.2 持久化状态

`PatchRecord.status`（项目书 §7.1）只保存转移的**结果**，不保存瞬时态
`CAPTURED / PREPARED / CHECK / COMMIT / VERIFY`：

```ts
interface PatchRecord {
  schema: "patchrace.patch/1";
  patchId: string;
  snapshotId: string;
  relativePath: string;
  baseSha256: string;
  patchSha256: string;
  proposedSha256: string;
  status:
    | "PREPARED"
    | "READY"
    | "STALE_BASE"
    | "STALE_BASE_CLEAN_REBASE"
    | "STALE_BASE_CONFLICT"
    | "APPLIED"
    | "RECOVERY_REQUIRED"
    | "STAGED_ONLY"
    | "UNSUPPORTED";
  createdAt: string;
}
```

快照记录（项目书 §5.1）与提交收据（项目书 §7.1）：

```ts
interface SnapshotRecord {
  schema: "patchrace.snapshot/1";
  snapshotId: string;
  workspaceId: string; // sha256(realpath(workspace))
  relativePath: string;
  baseSha256: string;
  sizeBytes: number;
  fileIdentity: {
    device: string;
    inodeOrFileId: string;
    mtimeNs: string; // 仅诊断，绝不能替代内容哈希
    ctimeNs: string; // 仅诊断，绝不能替代内容哈希
  };
  encoding: "utf-8";
  lineEnding: "LF" | "CRLF";
  capturedAt: string;
}

interface ApplyReceipt {
  schema: "patchrace.receipt/1";
  patchId: string;
  decision: string;
  baseSha256: string;
  observedSha256: string;
  appliedSha256?: string;
  displacedSha256?: string;
  targetUnchanged: boolean;
  recoverableVersions: string[];
  provider: string;
  createdAt: string;
}
```

## 3. 退出码表（项目书 §7.2 全文）

| 退出码 | 状态 | 含义 |
|---:|---|---|
| 0 | APPLIED | 提交成功并通过核验 |
| 10 | STALE_BASE | 基础版本已过期，目标未被直接覆盖 |
| 11 | CONFLICT | 三方冲突，等待人工审阅 |
| 12 | UNSUPPORTED | 文件/文件系统/补丁超出支持范围 |
| 13 | PATH_REJECTED | 路径越界或不安全 |
| 14 | RECOVERY_REQUIRED | 事务发生竞态，版本已保留但需要恢复 |
| 20 | INTERNAL_ERROR | 未分类内部错误 |

映射规则（`exitCodeForDecision`）：

- `READY` → 0（仅表示 check 认为可提交；真正提交成功后 CLI 才以 0 退出）。
- `STALE_BASE` / `STALE_BASE_CLEAN_REBASE` → 10（clean rebase 只是生成了
  候选，什么都没提交，所以仍是 stale-base 的退出码）。
- `STALE_BASE_CONFLICT` → 11。
- `UNSUPPORTED` → 12。
- 路径策略拒绝（`PathRejectionCode`）→ 13；其中属于“超出支持范围”
  而非“路径不安全”的个别情形（如超大文件、非 UTF-8）由调用方按
  `docs/THREAT_MODEL.md` 的分类映射为 12 或 13，默认 13。
- 回滚失败 → 14；未分类内部异常 → 20。

CLI 标准输出使用稳定 JSON schema；诊断信息写 stderr。退出码不得因 UI 格式改变。

## 4. 路径策略接口（`src/core/path-policy.ts`）

| 函数 | 输入 | 输出 | 拒绝情形 |
|---|---|---|---|
| `resolveWorkspacePath(workspaceRoot, input)` | 工作区根 + 用户提供的相对路径 | `{ ok, relativePath, absolutePath }` 或 `PathRejection` | 空路径、NUL、绝对路径（POSIX/Windows 盘符/UNC）、任何 `..` 段、解析后逃出工作区、解析到工作区根目录本身 |
| `validateTargetFile(workspaceRoot, input)` | 同上 | `{ ok, absolutePath, relativePath, sizeBytes, hardlinkCount }` 或 `PathRejection` | 上述全部 + 缺失文件、symlink（文件本身或任一父目录组件）、目录、非普通文件（FIFO/socket/device）、hardlink（nlink > 1）、> 5 MiB、二进制（NUL）、非 UTF-8 |
| `validateDiffTargets(workspaceRoot, patchText)` | 工作区根 + diff 文本 | `{ ok, relativePath }` 或 `PathRejection` | 空/无头 diff、多文件 diff、binary patch、rename/delete/new-file/mode-change、diff 内目标路径越界或绝对路径、> 1 MiB |
| `validateExchangePeers(absoluteA, absoluteB)` | 两个绝对路径 | `{ ok, absoluteA, absoluteB }` 或 `PathRejection` | 任一端缺失、symlink、目录、非普通文件、hardlink、两端不在同一目录 |
| `isBinaryBuffer(buf)` | 字节 | `boolean` | 含 NUL 字节即 binary |

`PathRejection` 形状：`{ ok: false, code: PathRejectionCode, reason: string, input: string }`。
`PathRejectionCode` 枚举：`EMPTY_PATH | ABSOLUTE_PATH | PATH_TRAVERSAL |
NUL_BYTE | DIRECTORY_TARGET | NOT_REGULAR_FILE | SYMLINK | HARDLINK |
MISSING_FILE | PATH_TOO_LARGE | BINARY_INPUT | MULTI_FILE_DIFF | INVALID_DIFF |
NOT_UTF8_TEXT`。

### 4.1 T4b 强制要求（写给 T006）

T001 探测（`evidence/T001_COMMIT_PROVIDER.md`）发现：本内核上裸
`renameat2(RENAME_EXCHANGE)` **可以成功交换一个普通文件与一个空目录**。
因此：

- 路径策略与提交提供器必须要求交换双端均为普通文件，目录目标一律拒绝。
- `validateExchangePeers` 是 T006 调用 syscall 前必须执行的前置检查；
  任何拒绝都意味着**不调用 syscall**。
- 该检查不能只做一次就假设不变：T006 在交换后仍须核验被置换版本哈希
  （项目书 §5.4 步骤 4–5）。

## 5. JSON Schema 稳定性说明

- 每个持久化/输出的 JSON 对象都有 `schema` 字面量字段：
  `patchrace.snapshot/1`、`patchrace.patch/1`、`patchrace.receipt/1`、
  `patchrace.check/1`（check 输出）、`patchrace.witness/1`（T005）。
- 同一 `schema` 版本内：只允许**新增可选字段**；不得重命名、删除或改变
  已有字段的类型与含义；不得改变枚举值的拼写。
- 版本升级时：新 `schema` 必须用新的 `/N` 后缀；旧版本读取器遇到未知
  `schema` 必须拒绝（fail closed），不得猜测字段含义。
- 所有哈希字段均为小写 64 位十六进制 SHA-256；时间字段为 ISO-8601；
  行号为 1-based（含 `ConflictBlock.startLine/endLine`）。
- v1.0 硬限制（项目书 §5.5）：目标文件 ≤ 5 MiB；diff ≤ 1 MiB；
  单补丁只允许一个普通 UTF-8 文本文件。

## 6. 接口示例（可跑）

`examples/interface-example.ts`：在临时目录中用合成文件演示解析、
目标校验、diff 目标校验、`CheckResult` 构造与退出码映射，全程不碰
真实用户文件。运行方法：

```bash
npm run typecheck
npx tsc -p tsconfig.json --outDir /tmp/patchrace-example-out
node /tmp/patchrace-example-out/examples/interface-example.js
```

（必须走项目 `tsconfig.json` 的 strict 配置单文件无 `--strict` 编译会失败：
`PathCheck` 是以 `ok: true/false` 字面量区分的联合类型，非 strict 模式下
TypeScript 不做该收窄——已实测确认，这是编译器行为，不是代码错误。）

预期输出（路径为临时目录，每次运行不同）：

```text
resolve ok: {"ok":true,"relativePath":"total.ts","absolutePath":"/tmp/patchrace-example-XXXX/total.ts"}
resolve ../ : {"ok":false,"code":"PATH_TRAVERSAL","reason":"`..` segments are not allowed in any position","input":"../secret.txt"}
target ok: true size=... nlink=1
diff ok: {"ok":true,"relativePath":"src/total.ts"}
check: {"schema":"patchrace.check/1","decision":"READY","baseSha256":"aaaa...","targetUnchanged":true,"conflicts":[],"exitCode":0}
exit codes: {"APPLIED":0,"STALE_BASE":10,"CONFLICT":11,"UNSUPPORTED":12,"PATH_REJECTED":13,"RECOVERY_REQUIRED":14,"INTERNAL_ERROR":20}
transition CHECK->READY valid: true
transition CHECK->APPLIED valid (must be false): false
```

实测日志见 `evidence/T002_VERIFICATION.md`。

## 7. 未覆盖 / 明确不在本契约内

- 多文件补丁、目录重命名、文件删除/创建：v1.0 不支持，见 §4 拒绝表。
- 二进制文件、symlink/hardlink 目标：v1.0 不支持，一律拒绝。
- Windows `ReplaceFileW` 路径：本环境未实测（T001 结论 NOT_TESTED），
  本契约的路径策略本身是平台无关的，但提交提供器在 Windows 上须另行探测。
- 网络文件系统、云盘同步目录、FUSE/虚拟文件系统：不承诺条件提交安全性。
