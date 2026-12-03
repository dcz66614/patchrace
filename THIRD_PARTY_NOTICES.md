# Third-Party Notices — PatchRace (P037) v1.0.0

Third-party dependency notices for PatchRace. This file is generated from
the actually installed dependency tree — not copied from a template.

How this list was produced (2026-12-02, T012):

```text
npm ci            # clean install from package-lock.json (54 packages)
npm ls --all      # exit 0; no extraneous, no missing
```

Every installed package's `name`, `version` and `license` field were read
from its own `node_modules/<pkg>/package.json`. The raw per-package list is
kept at `06_runtime_evidence/t012-docs/licenses-installed.txt`.
`npm run verify:docs` re-walks `node_modules/` and fails if any installed
package is missing from this file.

## Summary

- Installed packages: **54** (all development dependencies; PatchRace ships
  zero runtime dependencies — see below).
- Apache-2.0: 2
- BSD-3-Clause: 1
- ISC: 2
- MIT: 49

## Runtime dependencies

None. PatchRace's runtime needs only Node.js ≥ 24 and the Git CLI, both
supplied by the host system — not bundled, not vendored. The packages below
are all `devDependencies` used to build and test the project (`typescript`,
`vitest`, `@types/node` and their transitive dependencies). They are not
shipped in the release package and none of their code runs at PatchRace
runtime.

## All installed packages

| Package | Version | License |
|---|---|---|
| @esbuild/linux-x64 | 0.28.2 | MIT |
| @jridgewell/sourcemap-codec | 1.6.0 | MIT |
| @rollup/rollup-linux-x64-gnu | 4.69.3 | MIT |
| @rollup/rollup-linux-x64-musl | 4.69.3 | MIT |
| @types/chai | 5.2.3 | MIT |
| @types/deep-eql | 4.0.2 | MIT |
| @types/estree | 1.0.11 | MIT |
| @types/node | 24.19.4 | MIT |
| @vitest/expect | 3.2.7 | MIT |
| @vitest/mocker | 3.2.7 | MIT |
| @vitest/pretty-format | 3.2.7 | MIT |
| @vitest/runner | 3.2.7 | MIT |
| @vitest/snapshot | 3.2.7 | MIT |
| @vitest/spy | 3.2.7 | MIT |
| @vitest/utils | 3.2.7 | MIT |
| assertion-error | 2.0.1 | MIT |
| cac | 6.7.14 | MIT |
| chai | 5.3.3 | MIT |
| check-error | 2.1.3 | MIT |
| debug | 4.4.3 | MIT |
| deep-eql | 5.0.2 | MIT |
| es-module-lexer | 1.7.0 | MIT |
| esbuild | 0.28.2 | MIT |
| estree-walker | 3.0.3 | MIT |
| expect-type | 1.4.0 | Apache-2.0 |
| fdir | 6.5.0 | MIT |
| js-tokens | 9.0.1 | MIT |
| loupe | 3.2.1 | MIT |
| magic-string | 0.30.21 | MIT |
| ms | 2.1.3 | MIT |
| nanoid | 3.3.20 | MIT |
| pathe | 2.0.3 | MIT |
| pathval | 2.0.1 | MIT |
| picocolors | 1.1.1 | ISC |
| picomatch | 4.0.7 | MIT |
| postcss | 8.5.34 | MIT |
| rollup | 4.69.3 | MIT |
| siginfo | 2.0.0 | ISC |
| source-map-js | 1.3.0 | BSD-3-Clause |
| stackback | 0.0.2 | MIT |
| std-env | 3.10.0 | MIT |
| strip-literal | 3.1.0 | MIT |
| tinybench | 2.9.0 | MIT |
| tinyexec | 0.3.2 | MIT |
| tinyglobby | 0.2.17 | MIT |
| tinypool | 1.1.1 | MIT |
| tinyrainbow | 2.0.0 | MIT |
| tinyspy | 4.0.6 | MIT |
| typescript | 5.9.3 | Apache-2.0 |
| undici-types | 7.24.6 | MIT |
| vite | 7.3.8 | MIT |
| vite-node | 3.2.4 | MIT |
| vitest | 3.2.7 | MIT |
| why-is-node-running | 2.3.0 | MIT |

## License texts of non-MIT dependencies

The following packages are not MIT-licensed. Their full license texts ship
in their own `node_modules/<pkg>/LICENSE*` files; the SPDX identifiers above
are taken from each package's own `package.json`.

- **Apache-2.0** — `expect-type`, `typescript`.
- **BSD-3-Clause** — `source-map-js`.
- **ISC** — `picocolors`, `siginfo`.

No package in the installed tree declares an unknown or missing license
(verified: `UNKNOWN_LICENSE_COUNT: 0`).

## System dependencies (not npm packages)

| Component | Version measured (T001, 2026-12-02) | License |
|---|---|---|
| Node.js | v24.22.1 | MIT (Node.js license) |
| Git CLI | 2.43.0 | GPLv2 |
| npm | 10.9.4 | Artistic License 2.0 |

Git is an external runtime dependency: PatchRace calls the system `git`
binary (`git apply`, `git merge-file`) and does not bundle Git source or
binaries. Node.js and npm are likewise supplied by the host, not bundled.

License sources for this table: Git — `GPL-2`, read from
`/usr/share/doc/git/copyright` on this machine; npm — `Artistic-2.0`,
read from npm's own `package.json` (`/opt/hatch-image/bin/npm-package/package.json`,
npm 10.9.4); Node.js — `MIT`, the license published with the Node.js
project (no local license file ships with the nodesource binary package
on this image, so this entry is the project's published license, not a
locally verified file).
