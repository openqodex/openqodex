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

A configuration file, environment template or schema change can drift from the code that reads it or the docs that describe it. When a key is renamed, a default changes or a required field moves on only one side, deployments fail or fall back silently to the wrong value.

Check every changed key, default, type and required field against the code and docs in this snapshot:

- Renamed or removed keys in YAML, JSON, TOML, `.env.example` or schema files match what code parsers and env readers look up.
- Default values in config templates, schemas or OpenAPI specs match the fallback values in code.
- Required fields, enum values and value types match the validation and handler code.
- Changed config keys or defaults match any documentation tables or examples that name them.

Flag when a changed config or schema line contradicts the code that consumes it or a doc line in this snapshot. Cite the changed line and quote the conflicting code or doc line.

Suppress when:

- The file is a lockfile, generated fixture or test data intentionally testing invalid input.
- Code readers and docs are updated to the same key and default in this change.
- An extra field is a standard metadata key ignored by the parser.

Severity: `major` when a mismatched key, type or required field breaks parsing or changes runtime behavior; `minor` when only an example template or doc default drifts.
