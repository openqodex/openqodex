---
name: doc-drift
description: A doc file names a flag, default, path, example or API signature that contradicts the code
triggers:
  files:
    - "*.md"
    - "**/*.md"
    - "*.mdx"
    - "**/*.mdx"
    - "*.rst"
    - "**/*.rst"
    - "README*"
    - "**/README*"
    - "docs/**"
    - "**/docs/**"
confidence_floor: 0.7
---

A documentation line can name a command, flag, default, path, example or signature that the code does not have.
Readers copy these values as written.
A wrong value breaks setup or use, and no test fails.

Check each concrete claim in the changed docs against the code in this snapshot:

- Each CLI flag, subcommand, environment variable and config key exists with the same spelling.
- Each documented default, limit and exit code matches the constant in the code.
- Each file path, import and URL route names a file or route that exists.
- Each code example uses real function names, parameters and return shapes.
- Each behavior claim matches what the code does.

Also read the "Docs and surfaces this change touches" block when the brief has one.
It lists doc lines that name a symbol, flag or key the change edits.
A code change can leave such a line stale without touching the doc file.

Flag when a doc line states a concrete fact that the snapshot code contradicts.
Cite the doc line.
Quote the code line that proves the mismatch.

Suppress when:

- the file is a changelog, release note, plan or work log that records history,
- the value is a marked placeholder, such as `<your-key>` or `example.com`,
- the difference is phrasing, formatting or style, with no contradicted fact.

Severity: `major` when a documented command, flag, default or example fails when run; `minor` when a path, limit or signature misleads a reader.
