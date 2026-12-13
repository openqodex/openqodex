---
"openqodex": patch
---

A review into a reused --report-dir now clears earlier OpenQodex run files and subfolders (briefs, digests and seats) before writing the new run's outputs, including when the new run ends unavailable or has nothing to review. Clearing runs only when the folder is outside the repository and already holds an OpenQodex reviewer.json; unrelated files always stay.
