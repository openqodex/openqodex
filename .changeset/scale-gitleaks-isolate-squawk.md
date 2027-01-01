---
"openqodex": patch
---

Scale the gitleaks timeout budget with file count and report the full budget on timeout, and isolate squawk exit 101 panics per file so other SQL files keep their findings. Each failed file is named with its own reason, and after four files crash the scan stops instead of restarting the scanner for every file.
