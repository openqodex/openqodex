---
name: config-default-drift
description: A config or schema file defines a key, default or required field that contradicts code readers or docs
triggers:
  files:
    - "*.yaml"
    - "**/*.yaml"
    - "*.yml"
    - "**/*.yml"
    - "*.toml"
    - "**/*.toml"
    - "config*.json"
    - "**/config*.json"
    - "settings*.json"
    - "**/settings*.json"
    - "*schema*.json"
    - "**/*schema*.json"
    - ".env.example"
    - "**/.env.example"
    - "openapi*"
    - "**/openapi*"
    - "schema*"
    - "**/schema*"
confidence_floor: 0.7
---

A config file, environment template or schema can drift from the code that reads it.
It can also drift from the docs that describe it.
When a key, default or required field changes on one side only, a deploy fails or silently uses the wrong value.

Check each changed key, default, type and required field against the code and docs in this snapshot:

- Each renamed or removed key in YAML, JSON, TOML, `.env.example` or a schema matches the key the parser or env reader looks up.
- Each default in a config template, schema or OpenAPI spec matches the fallback value in the code.
- Each required field, enum value and type matches the validation and handler code.
- Each changed key or default matches the doc tables and examples that name it.

Flag when a changed config or schema line contradicts the code that reads it or a doc line in this snapshot.
Cite the changed line.
Quote the code or doc line that conflicts.

Suppress when:

- the file is a lockfile, generated output, or test data that tests invalid input on purpose,
- the change updates the code readers and the docs to the same key and default,
- the extra field is a standard metadata key that the parser ignores.

Severity: `major` when a mismatched key, type or required field breaks parsing or changes runtime behavior; `minor` when only a template example or a doc default drifts.
