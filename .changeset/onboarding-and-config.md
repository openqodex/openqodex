---
"openqodex": minor
---

Streamline repository onboarding, first review edge cases and configuration clarity.

- `openqodex init` now asks one confirmation question with a compact plan (`--dry-run` keeps the full file list). It writes both reviewer families at medium effort without a wizard and prints a one-line convention hint instead of a picker.
- Fresh user-scope installs write nothing into global agent files (`~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md` or `~/.config/goose/.goosehints`). Existing global sections stay untouched on upgrade and are still removed by `init --uninstall`.
- The repository section updates existing `CLAUDE.md` or `AGENTS.md` files, or creates only the file for your installed agent when neither exists.
- The first review after `init` runs without a second menu, skips an unborn `HEAD` before starting, hints `--base` when no upstream is set, and does not run on a second `init` that wrote nothing.
- The review scope line now names untracked files and tracked files matched by `.gitignore`. `openqodex review --tracked-only` leaves untracked files out for one run.
- Project config keys placed in `~/.openqodex/config.yaml` now warn with the project config path and keep automatic updates on.
- `openqodex config` prints both the project config and the machine config with each value's source. `openqodex doctor` now lists `providers` and `openqodex_telemetry` under Your settings.
