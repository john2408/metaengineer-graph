# Contributing to MetaEngineer Graph

Thanks for your interest in improving MetaEngineer Graph. Issues and pull requests
are welcome.

## Before you open a PR

1. Run the gates locally: `npm run typecheck && npm run lint && npm run format && npm test && npm run build`.
2. Keep changes consistent with [SPEC.md](SPEC.md): graph-first planning,
   files as the source of truth, evidence and human gate decisions.
3. For documentation changes, also run `npm ci && npm run build` in `website/`.
4. Keep commits focused; describe the _why_, not just the _what_.

## Licensing of contributions

MetaEngineer Graph is licensed under the [Apache License 2.0](LICENSE). Contributions
are accepted under the same license: per Apache-2.0 section 5, any contribution
you intentionally submit for inclusion is licensed to the project under
Apache-2.0, without any additional terms.

### Developer Certificate of Origin

By submitting a contribution you certify the
[Developer Certificate of Origin 1.1](https://developercertificate.org/) — that
you wrote it or otherwise have the right to submit it under Apache-2.0. Sign off
each commit:

```bash
git commit -s        # adds: Signed-off-by: Your Name <you@example.com>
```
