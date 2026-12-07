# service-config

Loads runtime settings from environment variables.

## Environment variables

- `API_URL`: Upstream API origin. Defaults to `https://api.example.com`.
- `API_TIMEOUT_MS`: Outbound request timeout in milliseconds. Defaults to `5000`.
- `LOG_LEVEL`: Logging verbosity (`debug`, `info`, `warn`, `error`). Defaults to `info`.
