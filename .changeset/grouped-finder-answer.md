---
"openqodex": patch
---

A staged finder now writes one note per change that alters behaviour, not one per changed range. Each note says whether the finder raised the change or ruled it out. A note that says raised needs a candidate on its ranges. The finder brief shows one example note, so a large unit's brief is smaller. A finder is also told to check the siblings of a piece the change fixes. The example lists one hunk id, so the finder writes its own examined list. Listing a hunk states that the finder read it.
