---
title: Gates and evidence
description: Attach checks and artifacts, then let the human approve or reject in the UI.
---

## Attach evidence as work proceeds

Evidence is an append-only list on a node: timestamp, optional terminal session,
summary, optional link and optional pass/fail result. It also appears in graph
history. Record checks accurately; a failed check stays visible as failed.

```sh
mg evidence review-home "Home checks passed" --ok --link reports/home-review.md
mg evidence review-catalog "Catalog load-error check failed" --fail --link reports/catalog-review.md
```

Before completing a review, attach its findings and check results. Before opening
a human gate, attach a summary with links to detailed results. A gate shows its
own evidence and evidence from directly incoming steps, so the human can inspect
what supports the decision. Local file links open **Files**; external URLs open
a new tab.

## Open and wait

```sh
mg node set approve --owner human
mg evidence approve "Review and required checks passed" --ok --link reports/review.md
mg gate open approve --note "Ready for your decision"
mg gate wait approve --json --timeout 540
```

The shipped execution skill uses a 540-second wait. On timeout the agent should
stop and report that the gate remains open. A later UI decision can notify a live
agent terminal; the agent reads the stored decision before continuing.

## Decide in the workspace

Select the waiting gate in **Overview**, inspect the note and evidence, add an
optional comment, then **Approve** or **Reject**. Waiting gates also appear in
the **Needs you** bar above their graph’s active terminal. **Details** expands
evidence and the comment field; Previous/Next navigates multiple waiting gates.

Rejecting without a comment first opens Details and focuses the field with a
prompt to explain what should change. A second explicit Reject accepts an empty
comment. Approval follows the `approved` edge; rejection follows `rejected` back
to the revision step. The [bike-shop demo](../bike-shop-demo/) shows two such
rejections before a final merge approval.

`mg gate wait` blocks indefinitely unless `--timeout <seconds>` is supplied
(decimal seconds are allowed). It returns the decision, optional comment and
`decidedAt`; exit codes are **0 approved**, **3 rejected**, **4 timeout**.
Bad input exits 1. Approval marks the gate done; rejection marks it failed.
Reopening clears the previous decision. Human gates cannot be completed or
skipped with `mg mark`; there is no CLI command to decide a gate.

Only humans decide gates in the UI. Agents must not edit decisions into files
or call the decision API. Files and authenticated API clients remain trusted
local access; this workflow rule is not an agent sandbox. See
[storage and security](../../reference/storage-and-security/).
