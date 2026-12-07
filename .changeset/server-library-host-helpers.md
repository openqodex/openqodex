---
"openqodex": minor
---

The library's `reviewChange` keeps a server's event loop free. The code graph now runs in a worker thread, from `dist/graph-worker.js` in the package, and the full graph never enters the host's heap. The worker's heap is capped at `graph.max_heap_mb` plus 256 MB, beside the host's own. The snapshot is written and hashed without blocking. When the worker file is missing, as in a bundle that inlines `openqodex`, the graph runs on the main thread and `result.notes` says so. Keep `openqodex` external when you bundle a host.

`reviewChange` takes two new options, both off unless passed. `mode` picks `one-step`, `staged` or `auto`, and the result then carries `reviewMode`. `auto` uses the same limits as `review --stages auto`; check its findings on your own small pull requests before you make it a default. `retry` retries rate limits, overloads and dropped connections that your `classify` function names. Each retry asks `authorize` again with the new `retryOf` field, and is recorded as its own call. Use it or a retry of the whole review job, never both.

Two host helpers are new. `deepenForReview` deepens a shallow clone in fixed steps (200 commits per fetch, one fetch by default; raise `tries` for more) until the merge base is proven or the tries run out, with prompts and hooks off, and takes a `headRef` for pull requests from forks. `finderShare` wraps a budget so the finders stop at a share of the cap and the verifiers keep the rest.

The library docs add a scan-only recipe with `runScanners` and `LineSet`.
