---
"openqodex": minor
---

A staged review now leaves out true remarks that need no action, and reports a repeated mistake once:

- For each problem it confirms, the verifier says what happens if you ignore it. When nothing breaks, the report leaves the problem out. Examples are a passing test that checks less than its name says, a stale TODO and an unused variable. `verdicts.json` and `ledger.json` still record it, as `no_action`.
- This never hides a scanner's finding, a security problem, a critical or major problem, a broken rule from your instruction files, or behaviour your code or docs declare as intended.
- A mistake repeated at several places, such as an argument forgotten in four calls, is now one finding, even when each place needs its own edit. It lists every place and has the severity of the worst one. In SARIF the other places are in the result's text, and in the library they are at the end of `problem`.
- To find repeats, a review with two or more findings opens one more reviewer session, unless only scanners raised them.
- A review interrupted before this update starts again instead of resuming.
