// Bike detail dialog, shared by the home and catalog pages; data from the API.
// Opens from any card's title button (whose hit area covers the whole card).
// The open bike is mirrored in ?bike=<id> so a bike can be linked directly,
// and the back button closes the dialog.
(function () {
  const { loadBikes, el, TYPE_LABELS, priceFormat } = window.SpokeCatalog || {};
  if (!loadBikes || typeof HTMLDialogElement !== 'function') return;

  let bikesById = new Map();
  let currentId = null;
  let pushedEntry = false; // true when the open dialog added its own history entry

  // Build the dialog once.
  const dialog = el('dialog', 'bike-dialog');
  dialog.setAttribute('aria-labelledby', 'bike-dialog-title');
  dialog.innerHTML = `
    <div class="bike-dialog__inner">
      <button class="bike-dialog__close" type="button" aria-label="Close bike details">
        <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M6 6l12 12M18 6 6 18"/></svg>
      </button>
      <figure class="bike-dialog__media">
        <img alt="" width="800" height="600">
        <figcaption></figcaption>
      </figure>
      <div class="bike-dialog__body">
        <p class="bike-dialog__tag"></p>
        <h2 class="bike-dialog__title" id="bike-dialog-title"></h2>
        <div class="bike-dialog__buy">
          <p class="bike-dialog__price"></p>
          <span class="badge"></span>
        </div>
        <p class="bike-dialog__desc"></p>
        <ul class="bike-dialog__highlights" role="list" aria-label="Highlights"></ul>
        <h3 class="bike-dialog__subhead">Specifications</h3>
        <dl class="spec-table"></dl>
        <div class="bike-dialog__actions">
          <a class="btn btn--primary" data-action="book" href="book.html">Book a service</a>
          <a class="btn" href="tel:+493012345678">Call the shop</a>
        </div>
        <p class="bike-dialog__note"></p>
      </div>
    </div>`;
  document.body.append(dialog);

  const q = (s) => dialog.querySelector(s);
  const img = q('.bike-dialog__media img');
  const caption = q('.bike-dialog__media figcaption');

  // "Book a service" opens the booking form with this bike preselected.
  const bookLink = q('[data-action="book"]');

  // GET /api/bikes/:id: a deep link to a bike that is not in the loaded list
  // still opens, with the API's data.
  function loadBike(id) {
    return fetch(`api/bikes/${encodeURIComponent(id)}`).then((res) => (res.ok ? res.json() : null));
  }

  function fill(bike) {
    const typeLabel = TYPE_LABELS[bike.type] || bike.type;
    const typeNoun = typeLabel === 'E-bike' ? 'e-bike' : `${typeLabel.toLowerCase()} bike`;

    img.src = bike.image;
    img.alt = `Example ${typeNoun}`;
    caption.textContent = `Photo shows an example ${typeNoun}; colours and parts vary by model.`;

    q('.bike-dialog__tag').textContent = typeLabel;
    q('.bike-dialog__title').textContent = bike.name;
    q('.bike-dialog__price').textContent = priceFormat.format(bike.price);

    const badge = q('.bike-dialog__buy .badge');
    badge.className = `badge ${bike.inStock ? 'badge--stock' : 'badge--order'}`;
    badge.textContent = bike.inStock ? 'In stock' : 'Order in';

    q('.bike-dialog__desc').textContent = bike.description || '';

    q('.bike-dialog__highlights').replaceChildren(
      ...bike.specs.map((s) => el('li', null, s)),
    );

    const rows = Object.entries(bike.details || {}).map(([label, value]) => {
      const row = el('div', 'spec-table__row');
      row.append(el('dt', null, label), el('dd', null, value));
      return row;
    });
    q('.spec-table').replaceChildren(...rows);

    bookLink.setAttribute('href', `book.html?bike=${encodeURIComponent(bike.id)}`);

    q('.bike-dialog__note').textContent = bike.inStock
      ? 'Ready to ride today. Come in for a test ride and a free fit check.'
      : 'Not in the shop right now. We can usually order it in within 5 to 10 working days.';

    q('.bike-dialog__body').scrollTop = 0;
    dialog.scrollTop = 0;
  }

  function urlWithBike(id) {
    const params = new URLSearchParams(location.search);
    if (id) params.set('bike', id);
    else params.delete('bike');
    const qs = params.toString();
    return `${location.pathname}${qs ? `?${qs}` : ''}${location.hash}`;
  }

  function show(id) {
    const bike = bikesById.get(id);
    if (!bike) return false;
    currentId = id;
    fill(bike);
    if (!dialog.open) dialog.showModal();
    q('.bike-dialog__close').focus();
    return true;
  }

  function hide() {
    if (!dialog.open) return;
    const id = currentId;
    currentId = null;
    pushedEntry = false;
    dialog.close();
    // Cards may have been re-rendered while open, so look the trigger up again.
    const trigger = document.querySelector(`.card__open[data-bike-id="${CSS.escape(id || '')}"]`);
    // Fallback when the card isn't on the page (e.g. filtered out by ?type=).
    const target = trigger || document.getElementById('main');
    if (target) target.focus({ preventScroll: !trigger });
  }

  function open(id) {
    if (!show(id)) return;
    if (new URLSearchParams(location.search).get('bike') !== id) {
      history.pushState({ bike: id }, '', urlWithBike(id));
      pushedEntry = true;
    }
  }

  // Close button, Esc and backdrop all come here.
  function requestClose() {
    if (pushedEntry) {
      history.back(); // popstate hides the dialog
    } else {
      history.replaceState(null, '', urlWithBike(null));
      hide();
    }
  }

  // An entry we pushed carries { bike: id } in history.state; deep links don't.
  function entryIsOurs() {
    const id = new URLSearchParams(location.search).get('bike');
    return Boolean(id && history.state && history.state.bike === id);
  }

  // Sync the dialog to the URL (initial load and back/forward).
  function syncFromUrl() {
    const id = new URLSearchParams(location.search).get('bike');
    if (id && bikesById.has(id)) {
      if (id !== currentId) show(id);
    } else if (id) {
      loadBike(id)
        .then((bike) => {
          if (!bike || new URLSearchParams(location.search).get('bike') !== id) return;
          bikesById.set(bike.id, bike);
          show(bike.id);
        })
        .catch(() => hide());
    } else {
      hide();
    }
  }

  document.addEventListener('click', (e) => {
    const btn = e.target.closest('.card__open[data-bike-id]');
    if (btn) open(btn.dataset.bikeId);
  });

  q('.bike-dialog__close').addEventListener('click', requestClose);

  dialog.addEventListener('cancel', (e) => {
    e.preventDefault(); // handle Esc ourselves so the URL stays in sync
    requestClose();
  });

  // Click on the backdrop (the dialog element itself, outside the inner panel).
  dialog.addEventListener('click', (e) => {
    if (e.target === dialog) requestClose();
  });

  // "Book a service" leaves the page: close first, then let the link navigate.
  bookLink.addEventListener('click', (e) => {
    // Modified clicks open a new tab/window: leave this tab as it is.
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    history.replaceState(null, '', urlWithBike(null));
    hide();
  });

  window.addEventListener('popstate', () => {
    syncFromUrl();
    // Back then Forward onto an entry we pushed: closing should go Back again
    // so Forward can still reopen it.
    pushedEntry = dialog.open && entryIsOurs();
  });

  loadBikes()
    .then((bikes) => {
      bikesById = new Map(bikes.map((b) => [b.id, b]));
      syncFromUrl();
    })
    .catch(() => { /* pages show their own load error */ });
})();
