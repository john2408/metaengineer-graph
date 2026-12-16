# Spoke & Chain Cycles — demo site

Static demo website for a fictional bicycle shop. Plain HTML, CSS and
JavaScript: no build step, no dependencies.

## Run locally

The catalog loads `data/bikes.json` with `fetch`, which browsers block on
`file://` URLs. Serve the folder instead:

```sh
python3 -m http.server 8000
```

Then open <http://localhost:8000>.

## Layout

```
index.html        Home: hero, value props, featured bikes, visit
catalog.html      Filterable bike catalog
css/tokens.css    Colors, type, spacing, radii (light + dark)
css/base.css      Reset, typography, header/footer, buttons
css/home.css      Home page styles
css/catalog.css   Catalog page styles
css/detail.css    Bike detail dialog styles
js/nav.js         Mobile menu toggle, active nav link
js/catalog.js     Bike data loading, card rendering, filter + sort
js/detail.js      Bike detail dialog, ?bike=<id> deep links
data/bikes.json   Bike inventory (demo data)
img/photos/       Bike photos (AI-generated with Codex), one per type + hero
docs/PLAN.md      Design plan
```
