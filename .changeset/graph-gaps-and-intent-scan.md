---
"openqodex": patch
---

The review brief no longer calls a working call broken in two cases. A call to a name a module exports as a value, such as `export const run = wrap(fn)`, is now listed as a call through a value, not as a call to a definition that does not exist. A bare Ruby call inside a class whose helper may sit in a file the graph did not read is now listed as a read gap. A declaration file whose parse was cut by the time limit now counts as not read, so the graph no longer says it read every declaration. When gitleaks scans none of the author's stated intent, the text is left out and the report says so, instead of being passed on unchecked.
