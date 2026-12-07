# syncer CLI

Copies files from a source directory to a destination directory.

## Flags

- `--source <dir>`: Source directory to read (required).
- `--dest <dir>`: Destination directory to write (required).
- `--workers <n>`: Number of copy workers (default `4`).
- `--dry-run`: Print planned file operations without modifying `--dest`.

## Example

```sh
syncer --source ./data --dest ./backup --workers 8 --dry-run
```
