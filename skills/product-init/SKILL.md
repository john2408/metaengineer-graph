---
name: product-init
description: Set up a MetaEngineer Graph product for new or existing repositories.
---

# Set up a product

1. Check that the CLI works: `mg --help`. If `mg` is missing, ask the user
   how they installed MetaEngineer Graph; do not install anything unasked.
2. Ask: **a new product or existing code?** Agree on a product id in
   lowercase kebab-case, for example `bike-shop`.
3. **Existing code.** Ask which repositories to focus on and their paths.
   Each path must be a git repository root. One repository is a `monorepo`;
   several are a `multirepo`. Give each a short kebab-case name:

```sh
mg product init bike-shop --pattern multirepo \
  --repo web=/path/to/web --repo api=/path/to/api --rules RULES.md
```

4. **New product.** Ask for the name, then create an empty repository and
   the product:

```sh
mkdir -p "$HOME/code/bike-shop" && git -C "$HOME/code/bike-shop" init
mg product init bike-shop --pattern monorepo --repo app="$HOME/code/bike-shop"
```

5. `--rules <file>` becomes the top of the product's `AGENTS.md`; ask the
   user for their engineering rules or leave it out. If the product already
   exists, `mg product init` refuses; add a repository to a multirepo
   product with `mg product init bike-shop --add-repo docs=/path/to/docs`.
6. Report the product folder that `mg product init` printed. Next, the user
   opens the app (`npm start` today; `mg serve` / `mg open` once available)
   and selects the product.
7. Write a first graph with the user: work from the product folder and
   follow `skills/graph-create/SKILL.md`. Creating a product does not
   authorise running any work.

After updating MetaEngineer Graph, run `mg product sync-skills` in the
product folder to refresh its copied skills.
