# T013-FIX06 — 修复：`readSnapshot` 不校验已存 snapshot.json 的记录字段

- **TASK_ID:** P037-T013-FIX06
- **级别：** P2（审查 `reviews/T013_REVIEW.md` §4 P2-05；防御纵深，同用户威胁模型外，故定 P2）
- **BASE_COMMIT:** `1a5d3b889f56c02fc0979f5f6fbcede6a33bd8dc`（冻结候选；以总控派发时的实际 base 为准）
- **输入：** 本任务卡、`reviews/T013_REVIEW.md` §4 P2-05、
  `src/storage/store.ts`（`readSnapshot`、`saveSnapshot` 的对照校验）

## 缺陷

`readSnapshot` 解析 `snapshot.json` 后只校验 `base.bin` 的哈希与 size，
不校验记录的 schema 字面量（应为 `patchrace.snapshot/1`）、`workspaceId`
（应等于本 store 的 `workspaceId`）、`relativePath`（应过
`resolveWorkspacePath`）。一份被篡改（或损坏后恰好仍是合法 JSON）的记录
可使一次 `check` 指向另一文件。利用须先有 state 目录（0700）写权限，
即同用户，故定 P2；但 `saveSnapshot` 写时三项全校验，读时不校验是不对称的。

## 改动范围

- 仅 `src/storage/store.ts` 的 `readSnapshot`：在 `verifySnapshotBytes`
  校验之外，增加——
  1. `record.schema === SCHEMA_SNAPSHOT`（`src/core/types.ts` 已有常量）；
  2. `record.workspaceId === this.workspaceId`；
  3. `record.relativePath` 通过 `resolveWorkspacePath(this.workspaceRoot, …)`
     （store 已有 `validateSnapshotPath` 可复用）；
  任一不符即抛 `StoreError`（`HASH_MISMATCH` 或新增明确的 code，交接中写明；
  不得静默接受、不得猜测修正）。
- 测试：`tests/unit/storage.test.ts` 新增——篡改 `snapshot.json` 的
  schema / workspaceId / relativePath 后 `readSnapshot` 均抛错；正常记录
  仍可读。
- **禁止修改：** 其余生产源码、计划/项目书、T001–T012 证据。

## 验收命令

```bash
npm run typecheck          # exit 0
npm test -- --run storage  # 全部通过，含新增回归
npm test                   # 全量通过（冻结时 339；以验收时实测为准）
npm run repro:100          # 100/100，LOST 0
```

## 完成定义

- 三类篡改记录均被拒，正常记录可读；
- 交接含复测日志与新增测试编号。

## 失败回退

回退到 BASE_COMMIT。
