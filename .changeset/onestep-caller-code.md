---
"openqodex": patch
---

A one-step review's brief now shows the code of the callers of each changed function, as the staged review's second finder already sees it. The block is at most 12 KB. A change whose functions have no caller in another file shows no such block. Callers in code come before callers in tests, and each changed function gets a caller before any gets a second.
