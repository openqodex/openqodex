---
"openqodex": patch
---

Speed up Semgrep on large repositories and prevent 900s timeouts by reusing the runtime-fetched rule packs across chunks in the same scan (including halved sub-chunks after output-limit splits), excluding minified files before scanning, lowering the per-rule timeout from 30s to 10s, capping Semgrep worker jobs (-j) from hardware concurrency, and capping chunks at 1,000 files to preserve partial findings.
