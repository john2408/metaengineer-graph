---
title: Files
description: Read plans, code and evidence inside the product workspace.
---

The **Files** tab in the right sheet provides a lazy file tree, filter and
read-only viewer. It includes the product folder and registered repositories
through `repos/<name>`. Evidence links and resolvable file paths in notes open
here; external URLs open in another tab.

Markdown supports headings, lists, tables, code blocks and task lists, with
**Rendered / Source** modes. Other text files show monospaced source with line
numbers. The header shows the path, size and modified time. The open file
reloads as it changes. Binary files and files over 1 MiB show a notice.

Drag the sheet’s left edge to resize it; double-click toggles narrow and wide.
Opening a file widens it once to at least 55% of the window. Width persists
locally, and the graph fits into the remaining visible canvas.

Paths are resolved after symlinks and must stay inside the product or a
registered repository. Escaping links are hidden or rejected. `.git` and
`node_modules` are hidden. Rendered Markdown is sanitised and does not render
images or scripts. This protects the viewer; the terminal still runs commands
with your local permissions.

See the [demo’s plan in Files](../bike-shop-demo/#6-read-the-plan-beside-the-graph)
and [storage and security](../../reference/storage-and-security/).
