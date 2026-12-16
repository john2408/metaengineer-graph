---
title: The bike-shop demo
description: A real website build with independent reviews, two human rejections and a completed graph.
---

Open the finished demo with `mg example` (or `bin/mg example` from the checkout),
then select **Bike shop demo** in the app. Or click **Open the bike-shop example**
on the home screen. The installer copies the site into
`$METAENGINEER_HOME/_repos/bike-shop-site` and loads the completed graph.
Use `--id <id> --repo <dir>` for another copy; existing paths are never overwritten.

This run used product `website-demo`, pattern **monorepo**, and one repository,
`website-demo-repo`. A human asked for a bicycle-shop website in a Claude terminal
linked to a new graph. The screenshots and saved artifacts come from that run;
they show the completed state rather than a staged pending approval.

## 1. Plan the website and graph

Claude wrote `repos/website-demo-repo/docs/PLAN.md`: two pages, shared styles,
a bike data model and accessibility checks. The saved plan also includes the
later photo and detail-view changes.

The graph `bike-shop-site` has ten steps in this order:

```text
plan → approve-plan (human)
  → scaffold → review-scaffold
  → build-home → review-home
  → build-catalog → review-catalog
  → approve-merge (human) → merge
```

Claude owns implementation and the final merge. Codex owns the three build
reviews. Each review has a `changes` edge back to its build step and a `pass`
edge forward. Plan rejection returns to `plan`; merge rejection returns to
`build-home`. The human approved the plan before scaffolding began.

<div class="dark:sl-hidden">

![The completed ten-step graph with Claude builds, Codex reviews and human gates](../../../assets/light-graph.png)

</div>

<div class="light:sl-hidden">

![The completed ten-step graph with Claude builds, Codex reviews and human gates, dark theme](../../../assets/dark-graph.png)

</div>

## 2. Scaffold and review

Claude created static HTML, CSS and JavaScript on branch `site`: shared
header/footer, design tokens, navigation and page stubs. Codex failed the
scaffold review because the light accent colour missed the contrast target.
Claude adjusted the accent and amber tokens, updated the plan, and Codex passed
the second review. The `changes` edge represented actual rework.

## 3. Build the home and catalog

The home page gained a hero, value propositions, featured bikes and visit
information, then passed Codex review. Claude built catalog filters, price
sorting, URL state and an empty state.

The first catalog review failed: the empty state had not been exercised with
the shipped data, and controls stayed active after a fetch failure. Claude hid
controls on load failure and verified empty-state/reset behaviour using a
zero-match fixture. Codex passed the review after that fix and verification.

## 4. Reject the merge to request photos

At `approve-merge`, the human requested realistic bicycle images generated
with Codex and rejected the merge. The `rejected` edge led back to `build-home`.
Codex generated five bicycle-type photos and a hero photo to replace the SVG
illustrations. Claude integrated them; the home and catalog reviews ran again.
The catalog check recorded twelve loaded card images with none broken.

## 5. Reject again to request bike details

The human liked the photos and asked for a product detail view with specs when
clicking each bike image. A second rejection followed the same return edge.
Claude added a shared detail dialog to home and catalog, including descriptions,
specification tables and `?bike=` links.

Codex found a home-page visit link that reloaded the page, missing focus
fallback and forward-navigation issues. Claude fixed them, reran the checks,
and obtained passing home and catalog reviews. Minor review findings were
also corrected. The merge gate was reopened for the human.

<div class="dark:sl-hidden">

![The merge gate history showing both rejections followed by final approval](../../../assets/light-gate.png)

</div>

<div class="light:sl-hidden">

![The merge gate history showing both rejections followed by final approval, dark theme](../../../assets/dark-gate.png)

</div>

The history keeps earlier rejections even though the latest decision is
approved. These comments are feedback in the graph, not a separate task list.

## 6. Read the plan beside the graph

The **Files** tab opens the plan from its evidence link. Rendered Markdown and
source are available without leaving the workspace. This screenshot shows the
plan after the requested photo and detail-view changes.

<div class="dark:sl-hidden">

![The Files tab displaying the bike-shop plan next to the graph](../../../assets/light-files.png)

</div>

<div class="light:sl-hidden">

![The Files tab displaying the bike-shop plan next to the graph, dark theme](../../../assets/dark-files.png)

</div>

## 7. Approve and merge

The human approved the final merge. Claude moved the local `site` branch into
`main`, ending at `c574d1b` with eleven commits and **10 of 10 steps done**.
There was no remote and nothing was pushed.

The resulting site has a home page and filterable catalog, generated bicycle
photos, and a clickable bike detail dialog with specifications. Photos are
examples shared by bicycle type, not photographs of real inventory.

![The resulting bicycle-shop home page](../../../assets/demo-site-home.png)

![The resulting bicycle-shop catalog](../../../assets/demo-site-catalog.png)

## Inspect the saved artifacts

The repository includes the [Mermaid graph, final JSON state and 53-event history](https://github.com/john2408/metaengineer-graph/tree/main/examples/bike-shop/graphs/)
and the [saved plan](https://github.com/john2408/metaengineer-graph/blob/main/examples/bike-shop/PLAN.md).
The event log records failed reviews, both rejection comments, repeated gate
opens and the final local merge. It is the source for this walkthrough.

To try the workflow yourself, [install MetaEngineer Graph](../../getting-started/install/),
create a product with a repository, open a terminal linked to a new graph,
and ask your agent to plan a bicycle-shop website with separate implementation,
review and human approval steps. The installed example is a record of a finished
run; it does not replay the agents.
