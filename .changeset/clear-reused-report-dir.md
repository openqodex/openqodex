---
"openqodex": patch
---

A review into a reused --report-dir clears earlier OpenQodex files before writing new outputs. It clears OpenQodex files inside briefs, digests and seats, then removes empty subfolders. This also runs when the new run ends unavailable or has nothing to review. Clearing runs only outside the repository when an OpenQodex reviewer.json is present. Unrelated files stay at every depth.
