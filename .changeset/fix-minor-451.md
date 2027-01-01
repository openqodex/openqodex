---
"openqodex": patch
---

Fix duplicate observation folding when shifted into the top twelve, keep observations whose target finding is hidden below the severity threshold, let below-floor possible issues win over same-key observations, avoid synthetic key collisions on merged possible issues, tighten Express CommonJS/global mount resolution, and skip Claude session cleanup when start-up isolation checks have not passed.
