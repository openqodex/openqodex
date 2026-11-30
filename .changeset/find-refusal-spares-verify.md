---
"openqodex": patch
---

In a staged library review, a refused finder call now stops only the finders. The units finders did not reach stay listed as not examined. Verifiers still check candidates already found, and ask `authorize` before each call. Verification runs only if the host refuses finder calls before its cap. A host that refuses all calls at its cap behaves as before.
