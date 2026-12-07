# fetch-sync

Synchronises remote records to a local snapshot.

## Usage

```sh
fetch-sync --endpoint https://api.example.com/v1 --max-retries 5
```

## Options

- `--endpoint <url>`: API base URL. Defaults to `https://api.example.com/v1`.
- `--max-retries <n>`: Maximum retry attempts on transient errors. Defaults to `3`.
- `--verbose`: Print each request attempt.
