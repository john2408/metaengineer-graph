// Booking form: times from GET /api/slots, bikes from GET /api/bikes,
// submitted to POST /api/bookings. A 409 means someone else took the time.
(function () {
  const form = document.getElementById('booking-form');
  if (!form) return;
  const slotSelect = document.getElementById('slot');
  const bikeSelect = document.getElementById('bike');
  const status = document.getElementById('booking-status');

  const timeFormat = new Intl.DateTimeFormat('en-IE', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });

  function getJson(url) {
    return fetch(url).then((res) => {
      if (!res.ok) throw new Error(`${url}: ${res.status}`);
      return res.json();
    });
  }

  function option(value, text, disabled) {
    const node = document.createElement('option');
    node.value = value;
    node.textContent = text;
    node.disabled = Boolean(disabled);
    return node;
  }

  function loadSlots() {
    return getJson('api/slots').then((slots) => {
      const free = slots.filter((s) => !s.taken);
      slotSelect.replaceChildren(
        option('', free.length ? 'Choose a time' : 'No free times right now'),
        ...slots.map((s) =>
          option(
            String(s.id),
            `${timeFormat.format(new Date(s.startsAt))}${s.taken ? ' (taken)' : ''}`,
            s.taken,
          ),
        ),
      );
    });
  }

  const preselected = new URLSearchParams(location.search).get('bike');
  getJson('api/bikes')
    .then((bikes) => {
      bikeSelect.append(...bikes.map((b) => option(b.id, b.name)));
      if (preselected) bikeSelect.value = preselected;
    })
    .catch(() => {
      /* the bike is optional */
    });
  loadSlots().catch(() => {
    status.textContent =
      "We couldn't load the workshop times. Please call us on +49 30 1234 5678.";
  });

  const submit = form.querySelector('button[type="submit"]');
  let pending = false;

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    // One request at a time: a second click would book twice or race.
    if (pending || !form.reportValidity()) return;
    pending = true;
    submit.disabled = true;
    status.textContent = 'Booking…';
    fetch('api/bookings', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        slotId: Number(slotSelect.value),
        bikeId: bikeSelect.value || null,
        name: form.elements.name.value,
        email: form.elements.email.value,
      }),
    })
      .then((res) => {
        if (res.status === 201) {
          status.textContent = 'Booked. See you in the workshop!';
          form.reset();
        } else if (res.status === 409) {
          status.textContent =
            'Sorry, someone just booked that time. Please choose another.';
        } else {
          status.textContent = 'Please check the form and try again.';
        }
        // A failed refresh keeps the booking result; the server re-checks
        // the slot on the next submit anyway.
        loadSlots().catch(() => {});
      })
      .catch(() => {
        status.textContent =
          "We couldn't book right now. Please try again or call us.";
      })
      .finally(() => {
        pending = false;
        submit.disabled = false;
      });
  });
})();
