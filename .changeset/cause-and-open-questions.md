---
"openqodex": minor
---

A staged review now asks whether your change caused each defect, and its output has three parts:

- A defect the old code already had never blocks a push. `report.json` lists it under `pre_existing`. The verifier must quote the old version of that code, and a script checks the quote. When the verifier cannot tell the cause, the defect is a possible issue.
- A defect stays open as a possible issue when the verifier checked only one implementation. The same holds when it says no caller triggers the defect and the code graph cannot list every caller.
- Two defects in different files, or more than 5 lines apart, become one only when the verifier names the one edit that fixes both.
- The receipt and `report.md` print the findings, then each possible issue with its open question, then one count of style notes and one of older issues. `report.json` and `report.html` keep every note and older issue in full.
- `openqodex findings <n>` prints older issues too.
