---
"openqodex": patch
---

Eleven scanners no longer fail on a large repository because their report passes the output limit. They now check the files in smaller groups. They are oxlint, ruff, bandit, rubocop, hadolint, squawk, sqlfluff, shellcheck, actionlint, zizmor and kube-linter. Brakeman and golangci-lint check a whole app or module at once, so they still fail there, and now name the limit as the cause.
