---
"openqodex": patch
---

Windows updates now pass bare archive names to `tar` so Git for Windows unpacks releases. Skipped releases now show in `openqodex update --status` and `openqodex doctor`. On Windows, versions up to 0.29.3 cannot update themselves. Run `npx openqodex@latest init` once.
