---
"openqodex": patch
---

A changed doc line that the code contradicts is now a finding, and it counts toward the verdict. Examples are a wrong command, a wrong default, or a behaviour the code does not have. The verifier is told to rate it `minor` or higher, so the default threshold shows it. A repo that blocks on `minor` or `major` can now be blocked by such a doc line. Wording, naming and style notes on docs stay observations.
