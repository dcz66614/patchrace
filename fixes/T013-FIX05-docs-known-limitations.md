# T013-FIX05 — 文档修复：KNOWN_LIMITATIONS §9 已过期 + 补记 T013 接受项

- **TASK_ID:** P037-T013-FIX05
- **级别：** P2（纯文档；审查 `reviews/T013_REVIEW.md` §4 P2-04、P2-07、P2-09）
- **BASE_COMMIT:** `1a5d3b889f56c02fc0979f5f6fbcede6a33bd8dc`（冻结候选；以总控派发时的实际 base 为准）
- **输入：** 本任务卡、`reviews/T013_REVIEW.md` §4、`KNOWN_LIMITATIONS.md`、
  T012-FIX01 提交 `69ff2ff`（已修复 npm-link 缺陷但未改文档）

## 缺陷

1. `KNOWN_LIMITATIONS.md` §9 称 npm-link 缺陷“not fixed here…For T013 to
   adjudicate”，但 T012-FIX01（`69ff2ff`）已修复（realpath 比对 + fail-loud
   守卫，总控亲自复现核过），且该提交未改任何文档。文档现与产品实际不符。
2. T013 接受为已知限制的两项未记入文档：
   - `lineEnding` 只记录、从未被消费；混合行尾文件只要含任一 CRLF 即记 `CRLF`（P2-07）；
   - 崩溃残留：能力探测 tmp 目录（工作区内）与 store 的 `.<name>.tmp-*` 写文件
     在进程崩溃时可能残留；正常路径均清理（P2-09）。

## 改动范围

- 仅 `KNOWN_LIMITATIONS.md`：
  - §9 改写为“已修复（T012-FIX01，`69ff2ff`）”：写明修复做法与验证结果
    （链接调用 `--version`/`--help` 有输出、exit 0；未识别调用大声失败 exit 20），
    并保留 `~/.npm-global/bin` 不在默认 PATH 中的提醒；
  - 补记 P2-07 与 P2-09 各一行（置于 §8 或新增小节，措辞与本卡一致）。
- **禁止修改：** 任何 `src/`、`scripts/`、`package.json`、计划/项目书、
  T001–T012 证据。`verify:docs` 的锚点检查（`npm link` 须在
  KNOWN_LIMITATIONS 中出现、README 提及 `npm link` 须带已知限制警告）改动
  后须仍通过——§9 改写时保留 `npm link` 字样。

## 验收命令

```bash
npm run verify:docs        # PASS
npm run typecheck          # exit 0（文档任务亦跑，以防误触）
```

## 完成定义

- §9 与产品实际一致（已修复 + 验证结果）；
- P2-07、P2-09 已记入文档；
- `verify:docs` PASS；交接含改动行号。

## 失败回退

回退到 BASE_COMMIT。
