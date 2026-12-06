---
"openqodex": minor
---

A review can now run on a model you reach with your own key: OpenRouter, DeepSeek, a LiteLLM proxy, or any address that speaks the OpenAI chat format. Set the provider up under `providers` in `~/.openqodex/config.yaml`, with the name of the variable that holds its key. Then name it in a project's `review.reviewers` as `provider: <name>` with a `model`, or run `review --reviewer <name>:<model>`.

Keyed providers stay off until you set one up. A project's config file can never set a provider's address or key: a file that does now stops every command that reads it. Before the first request, the review prints the provider and its address, and `--quiet` does not hide it. A keyed provider takes over from an entry above it only with `fallback: true` on your machine. A rate limit or an overload is retried a few times, and each request is recorded in `usage.json`. The receipt and the report name the provider and its host. Set `min_version` to this release in a project that names a provider.
