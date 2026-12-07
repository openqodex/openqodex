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

A documentation change can state a command, flag, default value, file path, example or API signature that does not match the code in this snapshot. Developers copy these values directly, so a wrong statement breaks setup or usage.

Check every concrete claim in the changed documentation against the code in this snapshot:

- CLI flags, subcommands, environment variables and config keys exist with the exact spelling shown.
- Documented default values, limits and exit codes match the constants in code.
- File paths, module imports and URL routes point to files or routes that exist.
- Code examples use real function names, parameter lists and return shapes.
- Behavior claims match what the implementation actually does.

Flag when a changed doc line states a concrete fact that the snapshot code contradicts. Cite the changed doc line and quote the code line that proves the mismatch.

Suppress when:

- The file is a changelog, release note, plan or work log that records history.
- The text is a placeholder example clearly marked as sample data, such as `<your-key>` or `example.com`.
- The difference is only phrasing, formatting or style with no factual contradiction.

Severity: `major` when a wrong command, flag, default or example fails at run time; `minor` for a wrong path, limit or signature that misleads a reader.
