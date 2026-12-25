---
"openqodex": patch
---

A Trivy or Checkov finding in a file with Windows line ends is put on the changed line that causes it. Before, it could land on another changed line of the same resource.
