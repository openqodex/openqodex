# report-gen

Formats item counts as plain text or JSON.

## Options

- `--format <text|json>`: Output format. Defaults to `text`.
- `--output <path>`: Write output to a file instead of stdout.
- `--quiet`: Suppress all output, including JSON.

## Example

```sh
report-gen --format json --output summary.json
report-gen --quiet
```
