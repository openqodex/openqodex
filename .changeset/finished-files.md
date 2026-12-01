---
"openqodex": minor
---

A library review now names the changed files it finished and the ones it did not, as `finishedFiles` and `unfinishedFiles` on the result. In a staged review, a file is finished when both finder passes answered every unit holding its changed ranges, none of its ranges was left unread and every candidate on it got a verdict. A file split across two units stays unfinished while either unit does. A review whose snapshot or boundary was broken, or that found a secret in the change, finishes no file. So does any other incomplete review that names no unfinished file. A host whose budget stopped a large review can keep that work and read only the unfinished files next time. The library docs also say how a host keeps part of its budget for verification: refuse calls whose `reviewer` starts with `finder:` past a threshold.
