---
title: Contributing
description: Local checks, documentation changes, licensing and the Developer Certificate of Origin.
---

Issues and pull requests are welcome. Start with the
[specification](https://github.com/john2408/metaengineer-graph/blob/main/SPEC.md)
and keep changes consistent with graph-first planning, files as the source of
truth, evidence and human gate decisions.

Run the local gates before opening a pull request:

```sh
npm run typecheck && npm run lint && npm run format && npm test && npm run build
```

For documentation changes, also run `npm ci && npm run build` from `website/`.
Keep commits focused and describe why the change is needed. The repository
[contribution guide](https://github.com/john2408/metaengineer-graph/blob/main/CONTRIBUTING.md)
is the full reference.

## Licensing and DCO

Contributions are accepted under [Apache-2.0](../license/). Per section 5,
contributions intentionally submitted for inclusion are licensed under the same
terms, without additional conditions.

By submitting a contribution you certify the
[Developer Certificate of Origin 1.1](https://developercertificate.org/).
Sign off commits with `git commit -s`.
