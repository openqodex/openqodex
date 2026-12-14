---
"openqodex": minor
---

Push checks now run once through Git, with a global hook on Git 2.54.0 or newer.

- On Git 2.54.0 or newer, `init` and `hook install` write a global Git config hook (`hook.openqodex`). It checks pushes in repositories with an OpenQodex settings file without editing repository files.
- `hook uninstall` turns the check off for the current repository only. `init --uninstall` and `update --rollback` remove the global config hook.
- On Git older than 2.54.0, `init` and `hook install` can add a marked block to plain-text POSIX shell hooks (including husky) and leave hooks in other languages untouched. The block runs first and replays standard input to the rest of the hook. When temporary file creation fails, it skips the check with one stderr line and leaves standard input untouched.
- The agent hook stays silent only when Git runs an OpenQodex pre-push hook, including wired husky and lefthook. The agent hook now checks committed push ranges instead of unrelated working tree edits.
- The next review refreshes unmodified user-scope agent hooks after an update.
- Codex hooks no longer print status text on every shell command.
- Anonymous telemetry now records `push.checked` events for checked pushes in opted-in repositories.
- Push-check messages print the launcher path when installed. Unblocked pushes state that the push continues, and blocked pushes state plainly that the push stopped.
- When the launcher is missing, the global pre-push hook prints one stderr line in opted-in repositories. It names the install command and stays silent in other repositories.
