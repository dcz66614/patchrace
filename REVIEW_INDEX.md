# P037 PatchRace — REVIEW_INDEX.md (release, v1.0.0)

- **Release:** patchrace-1.0.0
- **Freeze commit:** `635fcee34c96d3d257e93bb27d488d3d0f65f426`
- **Generated:** 2026-12-03T02:12:51.963Z (P037-T014-FIX-R1, by scripts/build-release.mjs)
- **Baseline:** `05_reviews/REVIEW_INDEX.md` (T013, 25 production files).
- **Scope:** every file in `dist/patchrace-1.0.0.zip`, except this index itself —
  an index cannot list its own SHA-256. This file's own hash is recorded in
  `07_release/SHA256SUMS` and `07_release/manifest.json` (via the working tree).
- **Verification:** `npm run verify:handoff` recomputes every hash below from the
  working tree and from the extracted ZIP members, and fails on any mismatch.

## T013 baseline comparison (25 reviewed files)

CHANGED is expected only for five production files, one per T013 fix:
`path-policy.ts` (FIX01), `cli/index.ts` (FIX02), `claude-code.ts` (FIX03),
`opencode-v2.ts` (FIX04), `store.ts` (FIX06). FIX05 was docs-only
(`KNOWN_LIMITATIONS.md`, not in this 25-file production table), and FIX01
changed `path-policy.ts` only — `patch.ts` itself was unmodified (the fix
lived in `validateDiffTargets`, which `patch.ts` calls).
FIX-R1 (R1 P0-01) changed `opencode-v2.ts` again (patch/apply_patch direct
writes refused; after-hook never issues a receipt) plus its tests and docs;
that second change is expected on top of the T013 FIX04 change.
All other reviewed files must read UNCHANGED.

| Path | T013 SHA-256 (first 12) | Freeze SHA-256 (first 12) | Status |
|---|---|---|---|
| native/linux/exchange.c | cb8778d48a56… | cb8778d48a56… | UNCHANGED |
| scripts/make-cli-entry.mjs | 4950a7136c51… | 4950a7136c51… | UNCHANGED |
| scripts/race-worker.ts | 6b46d05b0d9c… | 6b46d05b0d9c… | UNCHANGED |
| scripts/repro-commit-race.ts | b82c4d4144f5… | b82c4d4144f5… | UNCHANGED |
| scripts/repro_100.ts | 49cdb2a55a05… | 49cdb2a55a05… | UNCHANGED |
| scripts/verify-docs.mjs | 284ae2bbaa59… | ddd529414913… | CHANGED |
| scripts/verify-release.mjs | 566730898c7a… | 566730898c7a… | UNCHANGED |
| src/adapters/claude-code.ts | fe8ae9a4311b… | ac8f35329d7a… | CHANGED |
| src/adapters/opencode-v2.ts | 982655b2092d… | 7cd02e916804… | CHANGED |
| src/cli/index.ts | 35f9cdde6daa… | 79c23ca03153… | CHANGED |
| src/commit/capability.ts | 936b23612f6a… | 936b23612f6a… | UNCHANGED |
| src/commit/linux.ts | dc18ea519f1a… | dc18ea519f1a… | UNCHANGED |
| src/commit/provider.ts | 6aa9b7176e2b… | 6aa9b7176e2b… | UNCHANGED |
| src/commit/windows.ts | 75719be97fd2… | 75719be97fd2… | UNCHANGED |
| src/core/hash.ts | f971adfed595… | f971adfed595… | UNCHANGED |
| src/core/merge.ts | 37528a5c1576… | 37528a5c1576… | UNCHANGED |
| src/core/patch.ts | b0ca39aeeb1c… | b0ca39aeeb1c… | UNCHANGED |
| src/core/path-policy.ts | 2758420cf043… | e203cf76a0e9… | CHANGED |
| src/core/receipt.ts | 79aa9ec5d232… | 79aa9ec5d232… | UNCHANGED |
| src/core/snapshot.ts | 43dc77cd967d… | 43dc77cd967d… | UNCHANGED |
| src/core/types.ts | 875d708d5737… | 875d708d5737… | UNCHANGED |
| src/core/witness.ts | cc3fbd0ad4bb… | cc3fbd0ad4bb… | UNCHANGED |
| src/report/html.ts | c7599c848463… | c7599c848463… | UNCHANGED |
| src/storage/store.ts | 9a77306f9c8c… | ae1c5e03b369… | CHANGED |

## Per-file index (ZIP members)

| Path | Bytes | SHA-256 |
|---|---|---|
| .gitignore | 107 | f0fbbc4e8683465d985f76d31ec7780fe997046d2e23faaabcde0ba6bae36d15 |
| .opencode/plugins/patchrace/README.md | 3959 | d2a0f5a39f5cccab73a75ec1047422591b5013dd567d5d68ccc947470defed04 |
| .opencode/plugins/patchrace/index.ts | 2362 | aba16d265018a32d23973cf8506c156f789bf5a0f6a0a16b71d023bae3ea4e0b |
| 01_spec/IMPLEMENTATION_PLAN.docx | 55369 | 7c2cbc80a65d53d84c6dfbdbb1c675841f51636896d9738de9c9408c6b1461e7 |
| 01_spec/IMPLEMENTATION_PLAN.md | 29726 | 1b8e7036fa2cd57798067e75d511aa3f0f52005d432fcd6eb5a5882b756fc9b9 |
| 01_spec/PROJECT_BOOK.docx | 55944 | ed0dfef01e01285e3b10bc370f23ed0d1a92b80a5ca7aad528d12565aebe6aa4 |
| 01_spec/PROJECT_BOOK.md | 28586 | b8125da867af1dcd903ee507dbda51149a1ef2c9c099209c4eb85ab2e90cd3d9 |
| 01_spec/SPEC_AMENDMENT_A_OPENCODE_PATCH_REFUSAL.md | 6565 | 98da9e55e67b38c25254f55afa435a2f794e9b27b0b4bbdce90241998b28e7c2 |
| 03_tasks/TASK_INDEX.md | 19770 | 818655170594a1bea771c98d7caec621888ed8ae7489c838dda4a96b2e5aed93 |
| 05_reviews/REVIEW_INDEX.md | 8593 | 905db544764ecd41b99f088b50dafc52321d9c87dc16c71a4a6937eafee17971 |
| KNOWN_LIMITATIONS.md | 17057 | f5906458e155ccd5c840d00a9dfdeae86a51cf908cfb5ac70aa52fc84bbb2acb |
| LICENSE | 1079 | 2efd433e4281a897b84980f053bc5aa215320cb2de31597dfd6013b722de7f6e |
| README.md | 14688 | 3121d30f33e9a88caee7bac2961488f3ec2ce040e2d1077214f08d226ed2f4a0 |
| REVIEW_PACK_01.md | 25751 | 0a5815fe2961e64fee8a5afee03209ec66dc659f238eff448610c18c3d7ba66b |
| REVIEW_PACK_02.md | 39521 | ac482d86c6904ca466ef81edc7855bffb923ada89c475c536b646db9e1fe6e8e |
| SECURITY.md | 7587 | 272559ee622c2e262793eccde879cef88002e920e68e39d9fb393d53848c3b4c |
| THIRD_PARTY_NOTICES.md | 4429 | 15e464f4381db1936febda6cd440b7fdeaaea1cbcc29c8ffbc95f144b3d48570 |
| docs/INTERFACES.md | 12484 | e4589c79dd98b73e3a45d8748c84d5994fad2aa4cb3b4a405445e2ed3023793a |
| docs/THREAT_MODEL.md | 11556 | cf5c9f98f70ebca6079e3355efe77b70d9eaadf7878a1640eb9e963a79d5c257 |
| evidence/EVIDENCE_INDEX.md | 3097 | a7bd5439f6767eafcc1a09c36e4346c62a00b72fcba2ddfd11808255515de3ae |
| evidence/t001-probe-result.json | 2441 | 66f3e2eaee971e9277cfb595382dca07e41bdca86a103812a44c99bfd5ab6e42 |
| evidence/t010-repro-100.json | 193212 | 0272a58a359a51c89b7e5bbf43efc13c309fe559c483ffb5d6fc0296b485ac2b |
| examples/claude-code-settings.json | 328 | 3380afb532e050317878af8c3323260beff2eabb174aef439fedf2ecff58d00c |
| examples/interface-example.ts | 3027 | d4b0316c61077b68e90b5259bb665532811493ac27ff7cbb7da8eb22237924a7 |
| fixes/FIX-R1-01-opencode-patch-refusal.md | 7482 | 6d654911c775f1421535a089dfb5ccd804c3b78f0501262e797d4433f54dcdca |
| fixes/FIX-R1-02-adapter-race-regression.md | 4447 | 1d8889d2343166bcff7912a386f498e542e541b8950534025d1314825dbcd516 |
| fixes/T013-FIX01-diff-header-false-positive.md | 2834 | 54059c2e2e6f5f6aa2fd6bbe476e2e0acd1d0f9f8c898b0ea9c45a513c3a0fe2 |
| fixes/T013-FIX02-stale-witness-inspect.md | 3267 | 27a6c92b5026063de7d0d49053006461b93c28a36f5732bc77e7a0f25e6e5b01 |
| fixes/T013-FIX03-claude-adapter-entrypoint.md | 3146 | 619b59e826e260198105ca0eaf492477c057634d3eb74ec6ef810db807935ad7 |
| fixes/T013-FIX04-adapter-dotdot-filename.md | 2035 | ff2137a021de09291c3109d5b598b851c875019828f6949039ea5ab4b56b1f63 |
| fixes/T013-FIX05-docs-known-limitations.md | 2212 | 9e64bd1ecfec033eceba1b86d83284d4df9e75d2d095003757f63fefbe881fce |
| fixes/T013-FIX06-readsnapshot-validation.md | 2276 | 914c8145df86370cfcac48c9f72ca6e3fcbfff6d18d81452ccba5f87522f1a2d |
| fixtures/hooks/claude-code/post-edit.json | 504 | 7acc825d252730fd98ee9cb6f3f15745a9855ccc942e13584ead854b1466ea58 |
| fixtures/hooks/claude-code/post-write.json | 463 | 746b77c7ea12570c1783c7b66611e2a53dcd7d96dfee7ec61090c7dd6b4b1b11 |
| fixtures/hooks/claude-code/pre-bash.json | 333 | 74962b26ed45e459195206575cf32dbde9e57acdb7b72d7611e9dd0e416e9810 |
| fixtures/hooks/claude-code/pre-edit-missing-old.json | 418 | 41081b358250387a9d5daa53b52c2508a10e9b9b1e2ea28b0a3f0c14bdbb123e |
| fixtures/hooks/claude-code/pre-edit.json | 430 | adbab3f61f5f07ce8bfb31d10dab0119b437a1187eaf468869be3fcdd79f178d |
| fixtures/hooks/claude-code/pre-mcp.json | 337 | fc9c2f21cb9b3b6e3b513d8ba3df267bc552b36392421471f62955997dd2aa89 |
| fixtures/hooks/claude-code/pre-read.json | 261 | b44ddec164ef273ff0f8072971f06315382b5ba2873416ecae2dc6a98e86cca1 |
| fixtures/hooks/claude-code/pre-write-identical.json | 386 | cc34e14fccadca3128e22d2c5306b5c80f15223f4738bda92ef01c6ac40db3f7 |
| fixtures/hooks/claude-code/pre-write.json | 389 | 8c369d48501928fa98e5eb7ef33bac1a56706b3716d90b402b09010a0431556d |
| fixtures/hooks/opencode/after-bash.json | 274 | 94ad6e84609e02c9bbacfbeba0b83cc372fa7c4aded87649f2305388899b857a |
| fixtures/hooks/opencode/after-edit.json | 417 | 7aeaf650a7a27349825d0b20071094308eb33c268b154a25c80de287c55425af |
| fixtures/hooks/opencode/after-patch.json | 471 | cd9bd47180111b3d79b8d545276d002b45e48d37618936e3407a5c30ef1854cc |
| fixtures/hooks/opencode/after-write-error.json | 355 | b7e737f0ae79a2181c5100673d76c2b386e8cc8e8a730a2a2de20fd247c2e895 |
| fixtures/hooks/opencode/after-write.json | 392 | dc63b53dd02bd1390babebc9a140ba83cef6a370866fcccbd97b2dd98f186212 |
| fixtures/hooks/opencode/before-bash.json | 169 | 8cee15a3c943bd06095f30f54d859d2084694f54f8a5a7e574967568d053eaeb |
| fixtures/hooks/opencode/before-edit-missing-old.json | 298 | f3a2ffde54d487aeec3d11e5d01dc16413d0e41b2a80b9815107a8282469225e |
| fixtures/hooks/opencode/before-edit.json | 312 | 3056d54fc914ea88e6be2d78ee288f4bf6e2044cd7c2ba1dd946f7dbe322934f |
| fixtures/hooks/opencode/before-glob.json | 166 | 4749899a55bc5298c45f52b3b67e76c839d584d0f96b021e99414569a388fae7 |
| fixtures/hooks/opencode/before-mcp.json | 178 | d170143e575f04cbf22891c758966b385492e033ed50bf55600b7b5cbb386787 |
| fixtures/hooks/opencode/before-patch-add.json | 223 | 8798a57425b5811b50eb91e381aa40ec8671d471ad1a6c147789cf5f332819d6 |
| fixtures/hooks/opencode/before-patch-bad-context.json | 376 | c5588f74f4a5fcf0225f3eec7896700a37e188d92ecae496381b838f4a940dfd |
| fixtures/hooks/opencode/before-patch-malformed.json | 196 | 28eda26c737abf987f180a829b1236ecbac6c80848652efbf55e0fc99ce42f03 |
| fixtures/hooks/opencode/before-patch-multi.json | 421 | 3caebf58b31e3aec8951cf25d62525c684c0288223163675eb43b10739a179d2 |
| fixtures/hooks/opencode/before-patch-v1.json | 378 | a25ad81723071bc6010b95d79450cf2ec7c34d183abdc48afd9e95e738b19f4e |
| fixtures/hooks/opencode/before-patch.json | 366 | e3237c1491dc62a5f7b43aaffa905496f980a5cb719f48efc74d58469955d610 |
| fixtures/hooks/opencode/before-read-v1.json | 163 | 036c8feb570e06212da2cee41b2e3ac3cb9a79d147a5f1005bf204158d3a6b49 |
| fixtures/hooks/opencode/before-read.json | 153 | 0d68f6e566e432dedbbee0dae0a54cc6e80887487baa5ba4f7ea35b9fddc442e |
| fixtures/hooks/opencode/before-shell.json | 172 | e28d9e2ef52410d55a7e3ad0b2e287f1f237d079289f36f7fb0d85364874420d |
| fixtures/hooks/opencode/before-write-identical.json | 286 | ab53b3dc7dbe668dfc34a174f2f0d139543689b3e1da8418c45e49f29212a95c |
| fixtures/hooks/opencode/before-write-v1.json | 297 | 7f9b59237260a92369e984acafdf1b785efe07225c881879738689b55713d177 |
| fixtures/hooks/opencode/before-write.json | 287 | e49ad213e0c73ae7d07f22f5ce38369b8b2fe560825266f724c528ec2949c88c |
| fixtures/schedules/INDEX.json | 73160 | 1e3d58e31a6df5feaacff3be092a36f94540b7bfc4474ef4a5fd94f6e00f6a84 |
| fixtures/schedules/R001.json | 3155 | 693b0a2caf6398c38945b6e2b6dc91117b57088346a63ed9977a85e8ff815efc |
| fixtures/schedules/R002.json | 3100 | 5e2fc5e50750a9965283d64814509fd228d12f264a4fc9b38d973fda25544ec9 |
| fixtures/schedules/R003.json | 3145 | 6379077a53dcdebfedf679d327aff0ca07a4b3719ad105d2c36ee619d4351da9 |
| fixtures/schedules/R004.json | 3155 | b0b4d65cc8ba7524421abd91c77b73158963229206d6986e6108f139d7d62af3 |
| fixtures/schedules/R005.json | 3100 | 66718d989046a24a1acdad917aaa2e2cbf64b1465a8e33449fd88dfd453e606d |
| fixtures/schedules/R006.json | 3214 | 557bc38f26952989092f0387d8aaa58892cf89a21a22df3106b518d773daa594 |
| fixtures/schedules/R007.json | 3155 | 4f40932abcf58c0e7a50d53b42d307238094093a2618bf056eac06be98aef4fb |
| fixtures/schedules/R008.json | 3166 | 23177da2d3002f6761e2d86bbe2b8fa9909df08d929809f4d454c4e95acbe2d1 |
| fixtures/schedules/R009.json | 2870 | 6cc60c58b7a311ce2d2987226c553d664884b60c3667f553a48cf8270700c735 |
| fixtures/schedules/R010.json | 3995 | b55611802fab45789bf48fb12dcbe9c3954561a31a9327bd58f9624b3e908baa |
| fixtures/schedules/R011.json | 4411 | 2f90689f8bcab70274a3496255cdd6a43dd886f76a96e366a7befecbf03f34e9 |
| fixtures/schedules/R012.json | 3421 | 10ff96263faaa888ee413a8d1927654f30903d30ecc019b5a67f2f82c5fe1b35 |
| fixtures/schedules/R013.json | 3460 | 5fdddfd6e90dd23ed4411a880e8cdd063aeaf25d62a6c9e748f29aa8f66789c4 |
| fixtures/schedules/R014.json | 3701 | 9cc690374a3b2824524d4c5265c74b6d5380ba90a5c1056b71a4451f0c22c064 |
| fixtures/schedules/R015.json | 3097 | 8761f065e651945abfaa216f2d9723099ff955dbd52302dc40f91c9a6d83a714 |
| fixtures/schedules/R016.json | 3064 | 47781c4363afc2c6421efcd01fc87d6efdf086c7008893c6a2bb5f0b44a4c23e |
| fixtures/schedules/R017.json | 3063 | 4e231b976ac22ebfe667087094addd75b25bbff875e387a6172ce49ef8567b30 |
| fixtures/schedules/R018.json | 4167 | 5f7be3fdf43a29c1d7367c470315664860e64b60de456f740c8684aa642861d1 |
| fixtures/schedules/R019.json | 4346 | 77843adb75b05b4ca349a35a06de90cc644f440d44d8767463a35b0445a8281b |
| fixtures/schedules/R020.json | 4391 | 5bf9a4fc02b3a9c3a229d5473cb85ccd8b1b5a32a615f9bc795ddba826112834 |
| fixtures/schedules/R021.json | 2610 | 3b44141888484b1db3f952c769ee0d202af6742ca460489f5a8723c13e0c0f29 |
| fixtures/schedules/R022.json | 3714 | 3c0ea4c93ffa4562f83fc5821548de1cebedbecf0dfa483ac1a505b0f000ed47 |
| fixtures/schedules/R023.json | 3533 | ba673e44f41c746148a21fb8c3c58ae0ff8f8328612e91b7cac68083c5a637ff |
| fixtures/schedules/R024.json | 3254 | 8cf5167e3e966281ce9b1e2ecfbde688f9a6695dcb5110b672fa29e5a5ebbf04 |
| fixtures/schedules/R025.json | 2645 | 9c65f7e1904650e45ebf83437e92fe6bae2e6ab560b1ca079ef58d7c8ec570d5 |
| fixtures/schedules/R026.json | 3689 | cecfbef039cac66d77885a0ea1958b1f15fdd71ac0ea04c7f7fecb2f0f877141 |
| fixtures/schedules/R027.json | 3530 | b215213d802dbcc186560c22fb61c38757ceb8a9513a143f408e9b53a15e34d4 |
| fixtures/schedules/R028.json | 3103 | b89e6f154eedb67c3768af080e0d882ed64806b475b395e30369a8fdc3bfe9b8 |
| fixtures/schedules/R029.json | 2657 | d9b57ecf8a559f15c23792050bfca97315cf17538d562c4a3b70f756bea4513e |
| fixtures/schedules/R030.json | 3601 | 860607459fbfad5d4ab1d38f044a6fd3cc53910176a33f10dcc0807cec6a857f |
| fixtures/schedules/R031.json | 4168 | d107f6ed286b4f434ed9b08bd1c570ddfb48c6ac641f19449fadde2145f4be68 |
| fixtures/schedules/R032.json | 3348 | e92395df64aa5bfb4bb3159b52ec7335b29f3fc27767f5cdbf6d0676300e3010 |
| fixtures/schedules/R033.json | 2778 | c47b486b5b596210fb225ed1517e8cb63b17baa8ee4e8b817c5d9eaec6d5aeae |
| fixtures/schedules/R034.json | 3866 | c26031935f1ffd9cebde89f244976a4e36c187dba9a64a2bd98dd96ab04c2ea3 |
| fixtures/schedules/R035.json | 4213 | cacfa2f441ed01328128f2176b2cf158e69bc82802cbcee9a2637b728103f807 |
| fixtures/schedules/R036.json | 3369 | 4c5b37b4949243a5387f82eb0329b25a41f8aa5b93d98d67662e55d025ede20a |
| fixtures/schedules/R037.json | 2778 | 49dd1df1082b38e8123959b59cadca455b80f25c35aee826c478e4d869e810e2 |
| fixtures/schedules/R038.json | 3986 | f4b78e9be2caf8883dd56bfef09f4d49fc8dd6ba90d0dc4474cf61a90d126bc1 |
| fixtures/schedules/R039.json | 4140 | 6a84fd77642ee5f0a152b8b6214454153789fbfacc2d849b64d4e0aa9a65ae4a |
| fixtures/schedules/R040.json | 3384 | fbc390f4692ddd3038ebd6f00a062c1d5de1326cfa3c1c0d38caa5dd9b3d5b22 |
| fixtures/schedules/R041.json | 2860 | b815e1f8b9a5765fa59bd6be4a407c9748717a5ffe9466b69856b03555879a4f |
| fixtures/schedules/R042.json | 3974 | 019dd4866e92de6e761565d47397433cf5e717a9727b19132de9f2e6703df12f |
| fixtures/schedules/R043.json | 4305 | 9aea7c5de494226e53d09a4bf1dc17cbffe8b2c91ee2e9b9fc0f82050664487d |
| fixtures/schedules/R044.json | 3606 | 83496f67f0e9f85ecb3157c9f1c8cbf4fba58b8b6a35241099a98f37ad2cbb7f |
| fixtures/schedules/R045.json | 2848 | 26b52656bbec91815500f22b94df8705ca9252353452d35d012d2f0502ed2aeb |
| fixtures/schedules/R046.json | 3964 | 01d96f92fd125a5442f68c2ae5825b799e09b09099b0e602e2e7a120b57c09d9 |
| fixtures/schedules/R047.json | 4286 | 7510ea1989976ff0b54eb9fe95893759f04c43628f6b03c6dbe2505287fbc253 |
| fixtures/schedules/R048.json | 3633 | ad7dd9f437a07ba016b4dba41343aadd83601eac18d0f870daf4e69ba0271c06 |
| fixtures/schedules/R049.json | 2888 | 335eaaed971ec20e2eb918fa7deb15d7d186e9c5338f22e1caf7dc2f9098e4fe |
| fixtures/schedules/R050.json | 4029 | 51be01997bd639188c7f92d0aed8ffb037a79aee19dd0884dc46a1ea71cb2da8 |
| fixtures/schedules/R051.json | 4346 | feab74d6022957d49f7291ccd6c53c8f1baa4750c172e9621eb1edd4e1ffd29b |
| fixtures/schedules/R052.json | 3639 | f0396ad1b87ce3a9ef7c8495327437b17e472fe0b5a0712b52103c4f2d9f83ed |
| fixtures/schedules/R053.json | 2813 | 1f7e2d058fe4e0b73cb820c802765f81e597b007005ca171fbadd2f0dfcee737 |
| fixtures/schedules/R054.json | 3949 | ffed42dc618ac88bb11ec9b6091a16675ba49565c9b1f94c51e53afd31604af8 |
| fixtures/schedules/R055.json | 4152 | 12ab0935895e82f0c85efc45392ecb38eef348bc94f28e7f3da6dac917cc224e |
| fixtures/schedules/R056.json | 2992 | c6dc219561f2e634f7aee332d4b2f4229cbd325ea3b1307ff3ab400bbb0ba533 |
| fixtures/schedules/R057.json | 2885 | 8c75c63949c841b2a572013d9116b21f2ef7425a91e54bbaeeea17ca51e8612b |
| fixtures/schedules/R058.json | 3428 | 3dac9093aef73ec831a3fefb9257081367637cda315b1ce2e171754ae0f67331 |
| fixtures/schedules/R059.json | 3750 | 515054439115848ef0550d31ec1877ec363c2e91cfceab7e4f471f386ec8fa7d |
| fixtures/schedules/R060.json | 3249 | 0e0599917c76e3993e84c2a509e1e7b450db6e23e50c5c812cf2c82d3d74cb7b |
| fixtures/schedules/R061.json | 2647 | da1611919d3da995bfa3717803f457b26dadcdb580a997de460710cff5aab282 |
| fixtures/schedules/R062.json | 3734 | ba7e84246d9b6510c17b7eeecc9da5c80dbef6691c5003aa93825afca4a7e4b2 |
| fixtures/schedules/R063.json | 3561 | 703fe2de78a3ab2d946bf500112c9382ccebf050bd1be8bee129e0dcd8b7fa50 |
| fixtures/schedules/R064.json | 3020 | 413810ba7ffecb960789486ffa328b92dfaeb5a31a6319b9c7981ddecaf9ad40 |
| fixtures/schedules/R065.json | 2985 | 708ea744c2199a61bfb4003662f788c213a2f1811813758852937ba7fa132eb5 |
| fixtures/schedules/R066.json | 3451 | 92bf47c2ec42f573f7fe5473b030bc377551e37adb454025dcc4a4af74eda4f7 |
| fixtures/schedules/R067.json | 4005 | 241cf2715f18eba8f1aedda1e0ec2d5f543e33f37dcfe8f1bc4c64a313f21b50 |
| fixtures/schedules/R068.json | 2866 | 3b49583b227b3c6ba477ef73c369df7a8aebf40e5fa7ee853246d98e528c4932 |
| fixtures/schedules/R069.json | 2545 | 1bba82f7fc8c81333693a4614d11ccc21dee23b503b55995c852104d94dfdaac |
| fixtures/schedules/R070.json | 3769 | 7ad5be50952be014d93828e34248f98711f565ad74164fae5e3ac7f794766b1b |
| fixtures/schedules/R071.json | 4245 | 20135e10f9bebad10a43f1c3f17abadc06c085287a937bece73972a06aa5b031 |
| fixtures/schedules/R072.json | 3178 | fb8ecd597fcf07d8c923e8f20e3b6217a5c41129ca3c6471108f7e5e8b5d84a7 |
| fixtures/schedules/R073.json | 2824 | 6b65e48b556e11c5b36e3375078e7de3803cdfabc4bb6837a83174c80505b172 |
| fixtures/schedules/R074.json | 3844 | 41be74a9a8cb20aa3bc0441e62f472774404d1f7ae284cf3112e8e6ffa1f6d73 |
| fixtures/schedules/R075.json | 4333 | 9203c7f6e6a08c7ce7ae37b01b696f1d1383ef3f2e2d8d6b91b347d40eb61ebc |
| fixtures/schedules/R076.json | 3147 | 2c153bd26c3bf005464bd36ee2b0360aee95f2335c8eaf623dfe88da324b48ae |
| fixtures/schedules/R077.json | 2876 | 3e7296f84c1d9be523212df65ba30cfeeb5ba1d85491296eba1cf7b4dcb194fe |
| fixtures/schedules/R078.json | 3594 | 96fe5f6f5a959ab4582b7de90961d4ec8e2ef0570e3ef590556de100889f235e |
| fixtures/schedules/R079.json | 4302 | d8463a86f06c6de0d3ed467d8097d8758a4768fe777ad3cac15ce6acce3c2ff9 |
| fixtures/schedules/R080.json | 3094 | ec411c31bbc303e3dd07467321d7f2cc778d1a3a49e3ad052430c2d5a32a9e98 |
| fixtures/schedules/R081.json | 2948 | c2fafeafb303286ea9b5e53c813cfd4c957c0c865dff8bd3f167dd2924da68a4 |
| fixtures/schedules/R082.json | 3556 | 92be669e7371af4595ea9aef9fcca8c156adf4c0c16a4b20fae17a6b3ebc9c1e |
| fixtures/schedules/R083.json | 4314 | 456772ed0667a054ee7588976b3592698b70afc6c56aadc76d40007e36659f90 |
| fixtures/schedules/R084.json | 3181 | bf9d31964751d4c2fd8c0d1cca694d0b62a1b2cdde6862cd4904e1e0998ddcf5 |
| fixtures/schedules/R085.json | 2867 | 9e0856a50396f16e717fd4957dcad04d719ec5056adb05eea7172b5f680529e1 |
| fixtures/schedules/R086.json | 4166 | 6451022b22f49bdbafb019389f1cab0d920f45d19d6b6efae9d6f3b6b096ff9c |
| fixtures/schedules/R087.json | 4156 | d69d7797447f3531335cd684bd0727cc3d56e42b485413e426330e1a328a6544 |
| fixtures/schedules/R088.json | 4158 | f0fcab00693320f0cf5fbd82bb2bd8d7b7bc1cb3a6f81b09e924c51ae1313255 |
| fixtures/schedules/R089.json | 4199 | 3bc9c843a6fd71e90fe2990ef9d7ae7631b48a8f9a0821a49ecec200ec8c112f |
| fixtures/schedules/R090.json | 4196 | 732b606f027b0b597b1cea8131197c69ef9a92ca8739293d6cdba0cd7302f635 |
| fixtures/schedules/R091.json | 4082 | 7c6c12cd1374dedb6c2e43ecb368e35a0cd3b681d73eee97c062343ddc753aff |
| fixtures/schedules/R092.json | 4104 | c98b5a87951a6e66635bb29807bbfe3a9585c7ae776037e52fadb8e5e9263cb9 |
| fixtures/schedules/R093.json | 4218 | c5527ddd8a0b35c31809fb9de45e98617d4e935f2e42e1a016db0edbaf0c761c |
| fixtures/schedules/R094.json | 4187 | 56ff29a9f087c932bbea23fd21f7fa6e5f0ade2c6c0d85cb3a92a26046510d54 |
| fixtures/schedules/R095.json | 4115 | 208f5765e99f83b00a38cc429c5ba6a239f184ee57507bebe8cc92b45bc4c7ae |
| fixtures/schedules/R096.json | 3151 | 7c8405103ff0da91420ca0b209a1e8e889f04a7b6bb15602d1cddc5acaa12fc5 |
| fixtures/schedules/R097.json | 3154 | fb4de58002a0396f880517b49e5de583bb024c8059237e30e346338041213e6a |
| fixtures/schedules/R098.json | 3214 | 98a596895de7319ca4d8f54bce9efb2816d3a8f00d448e87517e78a17c4cda09 |
| fixtures/schedules/R099.json | 3133 | 9c1172b1a25dd0006104212749ac43650b34152f7409c9271e5cf7f2ffd4fc14 |
| fixtures/schedules/R100.json | 3164 | 2658a2919312e910f19c34fdd47dd16249a66e099a73193ccc80c44f7f61ae5c |
| native/linux/README.md | 2051 | b5b2107d7e5f521217ae0ea9ca26f71f8c165ab6227487776117409825ac3f19 |
| native/linux/exchange.c | 1622 | cb8778d48a5692d4c85e13659b912cd029a2ca95dd0efddbc4a20c3b899def44 |
| package-lock.json | 52790 | 0fa5685c4bb01585f4efba10b5ca08aed71868a3cae2fcf88961550f1e64b49c |
| package.json | 1305 | 83929dee07c458629b4f7ec15dde4a72250d27499b5230307c4386d89c36e10a |
| reviews/FIX-R1_REVIEW.md | 29924 | 3bc9d579cb44e91de744a4aca7b00c8d63856408a31e334acabd9794f30dd1bb |
| reviews/T013_REVIEW.md | 33326 | e9d109be9a97354ec2919b4766e5eb7416de047ebe5411ee6efed85b677c3a6d |
| scripts/build-release.mjs | 22543 | c3abcb63febbc0c63cc87f0cec419a2da7e6f0bf933ad336b12397fcdedc1ff7 |
| scripts/make-cli-entry.mjs | 1120 | 4950a7136c51aaa4ad85b1c2b59764f2d451b9fea65a4d10f8ae31d9989d481c |
| scripts/probe-commit/probe.mjs | 13829 | 33db26ff47ef644e7d010be4e1e1ce987bfbecc20092ec7ee83b6e95b6e3c212 |
| scripts/race-worker.ts | 2304 | 6b46d05b0d9c2fff27c7dbcee8c669bd6d45d11d029b81aa13ec91c96bcf5de5 |
| scripts/repro-commit-race.ts | 14816 | b82c4d4144f5f649fe9ef1127685675dddda3f7930ec0df60b7cd67b2f1b8b1c |
| scripts/repro_100.ts | 6626 | 49cdb2a55a056daf88cf3caaa5cc05da770f8e2d5c1552f1aa70a936b43c029d |
| scripts/verify-docs.mjs | 10843 | ddd529414913fb733e9a10fc696373e1a164377678a3fa2bbd15bd94802905da |
| scripts/verify-handoff.mjs | 19817 | a829849fdbca67f64eb840a7c760af3b5807808012b0b114f7922592631d5adb |
| scripts/verify-release.mjs | 2324 | 566730898c7a3e75fbac81f06468057dfebf4c5ebc990794ce7c93334f8b4e67 |
| src/adapters/claude-code.ts | 57517 | ac8f35329d7a54a49452ed43a0b3626e969e18391552c1684c66d59bf632a276 |
| src/adapters/opencode-v2.ts | 85210 | 7cd02e91680462db7f27762f089b6a5160239a6ef1f038fed780a6592eb6c4ad |
| src/cli/index.ts | 37790 | 79c23ca0315311d9f7b90d270a494e97b25ecc7b16b8f0dd2837c9906bf611c9 |
| src/commit/capability.ts | 7322 | 936b23612f6ad97a1338f6d0b0b2069f355f6a7dd2276430325155562c644b40 |
| src/commit/linux.ts | 30670 | dc18ea519f1aae5b6e477201a7f55fad2ec222febe1f2f492f19d6bc3bf82fe4 |
| src/commit/provider.ts | 11511 | 6aa9b7176e2b2f39feb5e2fb465aab0cefcbf2905c09b92f1e455e97eb6a4c9d |
| src/commit/windows.ts | 3615 | 75719be97fd236aeeae52c1eb8b9da0e998f16a52e9a0b0c52a04db7fa24d00f |
| src/core/hash.ts | 2289 | f971adfed5953420d2237e291ae0560f7ee336ea07292a1c689315820a946cff |
| src/core/merge.ts | 15613 | 37528a5c1576e4b00820dbc1551a893b1124313ca7aa1b414003ec0d4a573d1e |
| src/core/patch.ts | 21364 | b0ca39aeeb1c1980a7d9be8fd6adb2572439ccc1fe820cd3d40dc2132eb9ae57 |
| src/core/path-policy.ts | 19205 | e203cf76a0e91f8f009745a46806332617a508a04d3db7ba84ef0e15ddcab5ca |
| src/core/receipt.ts | 5605 | 79aa9ec5d23282a682228488611ff0bab9050f986aaafe25407d3cb12f09327b |
| src/core/snapshot.ts | 8088 | 43dc77cd967d47c518bc5bf3cf55563ed0d48f6a5e7a3a58878c5c27fda3b90b |
| src/core/types.ts | 9515 | 875d708d573767480e6be3de2f3cc6b5edff13e57c2a3d53408383b2d2f7ffd4 |
| src/core/witness.ts | 9444 | cc3fbd0ad4bb13d1565c48496fd9dada2d25cd31ba2130616914fa3c5529b198 |
| src/report/html.ts | 22734 | c7599c848463b1b2f1d7cbe2d31dc06a0eca6077adcb11f7e638d17263160ad1 |
| src/storage/store.ts | 22319 | ae1c5e03b369cd105f68c142937018e2a6b3c5469da6d1db4f1382c0b381b461 |
| tests/fixtures/report/r021/base.bin | 317 | dcdd96c8cbf7942a1a7015cd51d7afb96e0c57a1f5bbe60d48b0742b3247bc65 |
| tests/fixtures/report/r021/current.bin | 330 | 87b16e89725123cfa3bd58411690cf9b04513ba909e32fc74198855de509e0c2 |
| tests/fixtures/report/r021/proposed.bin | 330 | 3fb2314f7901091b45c4caa6dbd7c1ee79864fb3d81af41d1bb90f935a2a752a |
| tests/fixtures/report/r021/receipt.json | 611 | 45c3b4349ca0d590395f2adba97b9d58aeb2891e30c6abcecfae124c03f9e995 |
| tests/fixtures/report/r021/witness.json | 542 | 2ae0c81ab668fa02e29a06583dffdd02ecfacf3e031449a49ca6cd098f9e22d0 |
| tests/integration/claude-entry.test.ts | 8018 | 9c365fad177b95580d2398f1c714b5d9852077c05e93f83ac0ccca011f79ace5 |
| tests/integration/cli-entry.test.ts | 6994 | 25338c109497be2c016fc3ce02d8a32e3e4cc1a87e3175ea79849ba16f7956bc |
| tests/integration/cli.test.ts | 25006 | 889be5a569fa330f0b4efc93d3cf88f799a766f4b4a1ccbcbc061c8dc7c4014f |
| tests/integration/commit.test.ts | 21015 | 20dad5aa582959acd3c0d9d4d268d2a2e002145586b0c3a286424ab998314e46 |
| tests/race/diffgen.ts | 6041 | e5115169e4ba324cd9e5609a6ef29c7171c871e6d51742a37cdd0e60dd8790c3 |
| tests/race/oracle.ts | 11048 | 7e8150aace286b6287577faf18660117fc0c8491a6c86bace6aee3019d6e06b3 |
| tests/race/race.test.ts | 3849 | 36a08c9f3ad42d97dbc4a5258b6dfb6700f5ff45c8a33f586456439fc73f72af |
| tests/race/runner.ts | 34641 | 2643b150aa925b338bb2cc1641ada88c9733d815058f9bba3c4f534152645413 |
| tests/race/scenarios.ts | 29808 | 85495a86bb31c3a1409cb5be7cd799737dd1542fdbfd6da370c2a010b0b6b861 |
| tests/unit/adapters/claude.test.ts | 35855 | 48824f5f917eb8dee47c57d868d099d006fc95b856bf5b8eb936fa35bd7a1689 |
| tests/unit/adapters/opencode.test.ts | 56742 | b115ec3dcf1719beda7433ef269e9c989427e9b7d07102a5671159f151dc7207 |
| tests/unit/cli.test.ts | 13273 | 0e4900e82624370ec31426b3e20a9387e12749007cdd1a3d79a6c8dbfcb950b0 |
| tests/unit/hash.test.ts | 4131 | 12ab9093f17311bb745ee19cea10a06c882b16f9fd42ef050159578485cc0ae4 |
| tests/unit/merge.test.ts | 22243 | 8c12c78e16cc003ae227addd1eb40947abf156f316b7e9148133457a6ff39ef6 |
| tests/unit/patch.test.ts | 24729 | 80b8bc9542579f493c7497aa347758137287e270c626ba56e7fe83270cb93432 |
| tests/unit/path-policy.test.ts | 17529 | 6a1bdeff1259268d557fefc2363b52c79a5eab8c7a2e759bd67b2a59c022778f |
| tests/unit/report.test.ts | 18215 | 4146d843aef79ec07650fcaeee1517b23e753608f03a40bdd5ae6622d91361d3 |
| tests/unit/snapshot.test.ts | 9278 | af4073829b040aedb0db08494af9a048f4b9a80a7bd82715d4d7ac6d89082cbd |
| tests/unit/storage.test.ts | 18985 | c9ab6c59c9ffd2a18f4fd5730d0295af210083e964f97b1e273e5e8696367f73 |
| tests/unit/witness.test.ts | 10683 | 9baf450db3e2dbfe1c9299c528cc4e9fa9f9509929003568ca7afac0404168fb |
| tsconfig.json | 526 | 82eabac5542f56bfeb5fd619aa656c94f45f1909e9a857bd9e6451ee9702f0e9 |
