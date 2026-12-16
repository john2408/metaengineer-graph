# Bike shop demo site — plan & design

Static HTML/CSS/JS, no build step, no dependencies. Opens from `index.html`
or any static server. Fictional shop: **Spoke & Chain Cycles**.

## Scope

Two pages, shared header/footer:

| Page | File | Purpose |
|------|------|---------|
| Home | `index.html` | Hero, value props, featured bikes, visit/contact strip |
| Catalog | `catalog.html` | Filterable grid of bikes rendered from JSON |

Out of scope: cart, checkout, accounts, backend, real inventory.

## File layout

```
index.html
catalog.html
css/
  tokens.css      # colors, type scale, spacing, radii (CSS custom props)
  base.css        # reset, typography, layout primitives, header/footer
  home.css
  catalog.css
  detail.css      # bike detail dialog
js/
  nav.js          # mobile menu toggle, active link
  catalog.js      # load data, render cards, filter + sort
  detail.js       # bike detail dialog + ?bike= deep link
data/
  bikes.json      # ~12 bikes
img/
  photos/*.jpg    # AI-generated product photos, one per bike type + hero (codex)
docs/PLAN.md
README.md
```

## Page structure

### Shared
- **Header**: logo wordmark left; nav `Home · Catalog · Visit`; on <720px
  nav collapses to a menu button (`aria-expanded`).
- **Footer**: address, hours, phone, small print. Dark band.

### Home (`index.html`)
1. **Hero** — full-width, ~80vh desktop / auto mobile. Headline
   "Ride further. Fix less.", subline, primary CTA "Browse bikes" →
   catalog, secondary CTA "Book a service" → `#visit`. Large workshop photo of a
   gravel bike on right (stacks below text on mobile).
2. **Value props** — 3 columns (stack on mobile): Expert fitting, Same-week
   service, Test rides any day. Icon + title + one sentence.
3. **Featured bikes** — 3 cards from `bikes.json` where `featured: true`,
   same card component as catalog; "See all bikes" link.
4. **Visit / service** (`#visit`) — address, hours table, phone, simple
   static map placeholder block.

### Catalog (`catalog.html`)
1. **Page header** — title "Our bikes" + count ("12 bikes").
2. **Filter bar** — category chips (All, Road, Mountain, Gravel, City,
   E-bike), price sort select (Featured / Low→High / High→Low). Sticky
   under header on scroll.
3. **Grid** — responsive `auto-fill, minmax(260px, 1fr)`.
4. **Empty state** — "No bikes match" + reset button.

Filter state is reflected in the URL (`?type=gravel&sort=price-asc`) so
links are shareable and back button works.

## Data model (`data/bikes.json`)

```json
{
  "id": "trail-runner-29",
  "name": "Trail Runner 29",
  "type": "mountain",
  "price": 1899,
  "image": "img/photos/mountain.jpg",
  "specs": ["29\" wheels", "120mm travel", "12-speed"],
  "inStock": true,
  "featured": true,
  "description": "A playful full-suspension trail bike…",
  "details": { "Frame": "Aluminium, 120 mm rear travel", "Fork": "…", "Weight": "14.6 kg (size M)" }
}
```

## Card component
Image area (4:3 product photo, one per type, `object-fit: cover`) · type tag · name · 3 spec
bullets · price (formatted `€1,899` via `Intl.NumberFormat`) · stock badge
("In stock" green / "Order in" amber). The title is a `button` whose hit area
covers the whole card; clicking anywhere (photo included) opens the detail view.

## Bike detail view
Added after merge-gate feedback. A modal `<dialog>` shared by home and catalog
(`js/detail.js`, `css/detail.css`): photo with "example photo" caption, type,
name, price, stock badge, description, highlight chips, full spec table
(`details` from `bikes.json`), "Book a test ride" (→ `#visit`) and "Call the
shop" actions, and a stock note. Open bike mirrored in `?bike=<id>` so it can
be linked; back button, Esc, close button and backdrop click all close it and
focus returns to the card. Desktop: photo beside specs, specs column scrolls.
Mobile (<720px): full-screen sheet.

## Visual design

**Tone**: workshop-honest, warm, outdoorsy. Not neon sport.

**Color tokens**

| Token | Light | Dark | Use |
|-------|-------|------|-----|
| `--bg` | `#FAF7F2` | `#16181A` | page |
| `--surface` | `#FFFFFF` | `#202326` | cards |
| `--text` | `#1C1E20` | `#ECE9E4` | body |
| `--muted` | `#5E636A` | `#A3A8AE` | secondary |
| `--accent` | `#C2410C` | `#FF7A3D` | CTAs, links, active chip |
| `--accent-ink` | `#FFFFFF` | `#16181A` | text on accent |
| `--forest` | `#2F5D50` | `#6FB39E` | in-stock, value-prop icons |
| `--amber` | `#8A5A12` | `#E0A84A` | order-in badge |
| `--line` | `#E6E0D6` | `#33373B` | borders |

Dark mode via `prefers-color-scheme`. All text pairs ≥ 4.5:1 contrast.

**Type**: system stack (`ui-sans-serif, system-ui, …`) for body;
headings same family, weight 800, tight tracking (-0.02em). Fluid scale with
`clamp()`: h1 2.25→3.75rem, h2 1.5→2.25rem, body 1rem/1.6.

**Spacing**: 4px base; tokens `--s-1`..`--s-8` (4, 8, 12, 16, 24, 32, 48, 64).
Content max width 1180px, 16px side gutter on mobile, 24px ≥720px.

**Shape**: radius 12px cards, 999px chips/buttons. Shadow only on card
hover (`translateY(-2px)`), disabled under `prefers-reduced-motion`.

**Breakpoints**: 720px (nav, hero stack), 1024px (3-col value props).

## Accessibility & quality bar
- Semantic landmarks (`header`, `nav`, `main`, `footer`), one `h1` per page.
- Skip link; visible `:focus-visible` ring in `--accent`.
- Filter chips are `button`s with `aria-pressed`; result count in
  `aria-live="polite"`.
- Photos have descriptive `alt` text and explicit `width`/`height`.
- No horizontal scroll at 320px. Works with JS disabled on home; catalog
  shows a `<noscript>` message.
- Catalog fetch of `bikes.json` needs a static server; README documents
  `python3 -m http.server`.

## Build order (matches graph)
1. **scaffold** — file layout, tokens.css, base.css, header/footer on both
   pages, nav.js, README. Empty sections.
2. **build-home** — hero, value props, visit block, featured cards
   (shares card render with catalog via small module in `catalog.js`).
3. **build-catalog** — bikes.json, photos, filter/sort, URL state, empty state.
4. Each step reviewed by codex before next; merge to `main` after human gate.
