// Bike data loading and card rendering, shared by the home and catalog pages.
// Exposed as window.SpokeCatalog; each page init runs only if its container exists.
(function () {
  // Served by api/server.mjs from the bikes table (was data/bikes.json).
  const DATA_URL = 'api/bikes';

  const TYPE_LABELS = {
    road: 'Road',
    mountain: 'Mountain',
    gravel: 'Gravel',
    city: 'City',
    ebike: 'E-bike',
  };

  const priceFormat = new Intl.NumberFormat('en-IE', {
    style: 'currency',
    currency: 'EUR',
    maximumFractionDigits: 0,
  });

  let bikesPromise = null;

  function loadBikes() {
    if (!bikesPromise) {
      bikesPromise = fetch(DATA_URL).then((res) => {
        if (!res.ok) throw new Error(`Failed to load ${DATA_URL}: ${res.status}`);
        return res.json();
      });
      // Allow a retry after a failed load.
      bikesPromise.catch(() => { bikesPromise = null; });
    }
    return bikesPromise;
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function renderCard(bike) {
    const typeLabel = TYPE_LABELS[bike.type] || bike.type;

    const card = el('article', 'card');
    card.setAttribute('aria-labelledby', `bike-${bike.id}`);

    const media = el('div', 'card__media');
    const img = el('img');
    img.src = bike.image;
    // One photo per type, so describe the photo, not the specific model.
    img.alt = `Example ${typeLabel === 'E-bike' ? 'e-bike' : `${typeLabel.toLowerCase()} bike`}`;
    img.width = 800;
    img.height = 600;
    img.loading = 'lazy';
    img.decoding = 'async';
    media.append(img);

    const body = el('div', 'card__body');
    body.append(el('span', 'card__tag', typeLabel));

    // The title button opens the detail dialog (js/detail.js). Its ::after
    // stretches over the whole card, so clicking the photo opens it too.
    const title = el('h3', 'card__title');
    title.id = `bike-${bike.id}`;
    const open = el('button', 'card__open', bike.name);
    open.type = 'button';
    open.dataset.bikeId = bike.id;
    open.setAttribute('aria-haspopup', 'dialog');
    title.append(open);
    body.append(title);

    const specs = el('ul', 'card__specs');
    specs.setAttribute('role', 'list');
    bike.specs.slice(0, 3).forEach((s) => specs.append(el('li', null, s)));
    body.append(specs);

    const footer = el('div', 'card__footer');
    footer.append(el('p', 'card__price', priceFormat.format(bike.price)));
    footer.append(
      el(
        'span',
        `badge ${bike.inStock ? 'badge--stock' : 'badge--order'}`,
        bike.inStock ? 'In stock' : 'Order in',
      ),
    );
    body.append(footer);

    card.append(media, body);
    return card;
  }

  function renderInto(container, bikes) {
    const items = bikes.map((bike) => {
      const li = el('li');
      li.append(renderCard(bike));
      return li;
    });
    container.replaceChildren(...items);
  }

  // Home: featured bikes
  function initFeatured() {
    const grid = document.getElementById('featured-grid');
    if (!grid) return;
    const status = document.getElementById('featured-status');

    loadBikes()
      .then((bikes) => {
        const featured = bikes.filter((b) => b.featured).slice(0, 3);
        renderInto(grid, featured);
        if (status) status.hidden = true;
      })
      .catch(() => {
        if (status) {
          status.textContent = "We couldn't load our featured bikes right now. The full range is in the catalog.";
          status.hidden = false;
        }
      });
  }

  // Catalog: filter by type, sort by price, state mirrored in the URL.
  const SORTS = {
    featured: (a, b) => Number(b.featured) - Number(a.featured),
    'price-asc': (a, b) => a.price - b.price,
    'price-desc': (a, b) => b.price - a.price,
  };
  const DEFAULT_STATE = { type: 'all', sort: 'featured' };

  function readState() {
    const params = new URLSearchParams(location.search);
    const type = params.get('type');
    const sort = params.get('sort');
    return {
      type: type && Object.hasOwn(TYPE_LABELS, type) ? type : DEFAULT_STATE.type,
      sort: sort && Object.hasOwn(SORTS, sort) ? sort : DEFAULT_STATE.sort,
    };
  }

  function stateToSearch(state) {
    const params = new URLSearchParams();
    // Filtering happens with the detail dialog closed, so ?bike= is dropped.
    if (state.type !== DEFAULT_STATE.type) params.set('type', state.type);
    if (state.sort !== DEFAULT_STATE.sort) params.set('sort', state.sort);
    const qs = params.toString();
    return qs ? `?${qs}` : '';
  }

  function applyFilters(bikes, state) {
    const filtered = state.type === 'all' ? bikes.slice() : bikes.filter((b) => b.type === state.type);
    // Array.prototype.sort is stable, so ties keep data order.
    return filtered.sort(SORTS[state.sort]);
  }

  function countText(shown, total, type) {
    const noun = (n) => (n === 1 ? 'bike' : 'bikes');
    if (type === 'all') return `${total} ${noun(total)}`;
    return `${shown} of ${total} ${noun(total)}`;
  }

  function initCatalog() {
    const grid = document.getElementById('catalog-grid');
    if (!grid) return;

    const count = document.getElementById('bike-count');
    const chips = Array.from(document.querySelectorAll('.chip[data-type]'));
    const sortSelect = document.getElementById('sort-select');
    const empty = document.getElementById('empty-state');
    const reset = document.getElementById('reset-filters');
    const error = document.getElementById('catalog-error');

    let bikes = [];
    let state = readState();

    function syncControls() {
      chips.forEach((chip) => {
        chip.setAttribute('aria-pressed', String(chip.dataset.type === state.type));
      });
      sortSelect.value = state.sort;
    }

    function render() {
      syncControls();
      const shown = applyFilters(bikes, state);
      renderInto(grid, shown);
      grid.hidden = shown.length === 0;
      empty.hidden = shown.length !== 0;
      count.textContent = countText(shown.length, bikes.length, state.type);
    }

    function update(next) {
      state = { ...state, ...next };
      const url = `${location.pathname}${stateToSearch(state)}${location.hash}`;
      if (url !== `${location.pathname}${location.search}${location.hash}`) {
        history.pushState(null, '', url);
      }
      render();
    }

    chips.forEach((chip) => {
      chip.addEventListener('click', () => update({ type: chip.dataset.type }));
    });
    sortSelect.addEventListener('change', () => update({ sort: sortSelect.value }));
    reset.addEventListener('click', () => {
      update({ ...DEFAULT_STATE });
      const allChip = chips.find((c) => c.dataset.type === 'all');
      if (allChip) allChip.focus();
    });
    window.addEventListener('popstate', () => {
      state = readState();
      render();
    });

    syncControls();
    // On narrow screens the chip row scrolls; make a URL-selected chip visible.
    const pressed = chips.find((c) => c.getAttribute('aria-pressed') === 'true');
    if (pressed && pressed.dataset.type !== 'all') {
      const row = pressed.parentElement;
      row.scrollLeft = pressed.offsetLeft - row.offsetLeft - 16;
    }
    count.textContent = 'Loading bikes…';
    loadBikes()
      .then((data) => {
        bikes = data;
        render();
      })
      .catch(() => {
        count.textContent = '';
        error.textContent = "We couldn't load the catalog right now. Please refresh, or call us on +49 30 1234 5678.";
        error.hidden = false;
        // Nothing to filter: hide the controls so they can't show a misleading empty state.
        const filterBar = document.getElementById('filter-bar');
        if (filterBar) filterBar.hidden = true;
        grid.hidden = true;
        empty.hidden = true;
      });
  }

  window.SpokeCatalog = { loadBikes, renderCard, renderInto, el, TYPE_LABELS, priceFormat };

  initFeatured();
  initCatalog();
})();
