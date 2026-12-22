---
"openqodex": patch
---

Fix scanner, review, CLI and code-graph bugs across the next release:

- Place newly added whole-resource Kubernetes and CloudFormation findings from trivy and Checkov onto changed lines by comparing against the base manifest, and merge duplicate Kubernetes host-access and privilege findings across trivy, Checkov and kube-linter (#74).
- Scale Semgrep's timeout budget with file count and keep findings from finished chunks when a later chunk fails (#403).
- Hide checkout paths and redact secrets from scanner failure reasons before clipping them to 300 characters (#351).
- Never credit unreadable store digest files as reviewed (#488), capture commit messages and uncommitted state at snapshot time (#523), and keep valid findings when a required finder pass falls back on an unsupported analysis entry (#528).
- Disable custom scanners and avoid reading `trust.json` in server reviews (#99).
- Allow concurrent non-exclusive replacement in guarded state writes (#641), retry transient `git worktree add` commondir races (#134), keep the shared project skill when one agent fails during `init` (#440), and preserve both user-scope team sections and project-scope sections in `AGENTS.md` and `CLAUDE.md` (#497).
- Scrub key-shaped strings from graph facts of files with unread syntax regions and key-shaped Ruby symbols (#453), resolve Express imported path constants (#438) and Go sibling package path constants (#395), handle package-typed TypeScript receivers (#376), scope local JS/TS classes and types (#261), preserve `this` inside computed-name class methods (#360), resolve Go type-assertion receivers (#406), and avoid caching a retained graph index or stale digest when files change mid-build (#375).
