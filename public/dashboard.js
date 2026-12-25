/* PXCUTZZ owner booking dashboard — vanilla JS, no build step. */
const $ = (id) => document.getElementById(id);
const TOKEN_KEY = 'pxcutzz_admin_token';
const CLOSED_WEEKDAY = 2; // Tuesday (0=Sunday)
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

const state = {
  adminToken: localStorage.getItem(TOKEN_KEY) || '',
  services: [],
  bookings: [],
  manualEntries: [],
  members: [],
  blocked: new Set(),
  dayPaymentAdjustments: {}, // date -> adjustmentUnits (ten-thousandths)
  viewYear: 0,
  viewMonth: 0,
  selectedDate: null, // YYYY-MM-DD
  addSelectedTime: null, // time string picked in the Add slot grid
  blockSelectedTime: null, // time string picked in the Block time grid
  editSelectedTime: null, // time string picked in the Edit slot grid
  addAddons: [], // ticked D Tan/Scrub/Men's Facial extras in the Add form
  editAddons: [], // ticked D Tan/Scrub/Men's Facial extras in the Edit form
};

function vancouverToday() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Vancouver', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

function weekdayOf(dateStr) {
  const [y, mo, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, mo - 1, d)).getUTCDay();
}

// Advance a YYYY-MM-DD date until it is not a Tuesday (closed day),
// so a default selection never lands on a closed Tuesday.
function nextOpenDate(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  while (dt.getUTCDay() === CLOSED_WEEKDAY) dt.setUTCDate(dt.getUTCDate() + 1);
  return dt.toISOString().slice(0, 10);
}

function dateStrOf(y, m, d) {
  return `${y}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

// Minutes since midnight "now" in the salon timezone.
function nowMinutesVancouver() {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Vancouver', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date());
  const [h, m] = parts.split(':').map(Number);
  return h * 60 + m;
}

function addDaysStr(dateStr, n) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + n);
  return dt.toISOString().slice(0, 10);
}

// The date the dashboard opens on: today, or tomorrow (next open
// day) after 9:30 PM salon time when the day is over — the same
// rule as the public booking form. Clicking any calendar day still
// shows that day's appointments, past ones included.
function defaultDashboardDate() {
  const base = nowMinutesVancouver() >= 21 * 60 + 30 ? addDaysStr(vancouverToday(), 1) : vancouverToday();
  return nextOpenDate(base);
}

// "9:00 AM" -> minutes since midnight (null when unparsable).
function timeStrToMinutes(t) {
  const m = /^(\d{1,2}):(\d{2})\s*(AM|PM)$/i.exec((t || '').trim());
  if (!m) return null;
  let h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 1 || h > 12 || min > 59) return null;
  if (/pm/i.test(m[3]) && h !== 12) h += 12;
  if (/am/i.test(m[3]) && h === 12) h = 0;
  return h * 60 + min;
}

// True when a date+time is a past slot (past date, or today at/before
// now, salon timezone). Past slots are never shown in the slot grids.
function isPastSlot(dateStr, timeStr) {
  const today = vancouverToday();
  if (dateStr < today) return true;
  if (dateStr > today) return false;
  const mins = timeStrToMinutes(timeStr);
  return mins === null ? true : mins <= nowMinutesVancouver();
}

function showError(msg) {
  const el = $('dashError');
  if (!msg) { el.classList.add('hidden'); el.textContent = ''; return; }
  el.textContent = msg; el.classList.remove('hidden');
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json', ...(state.adminToken ? { 'x-admin-token': state.adminToken } : {}) },
    ...opts,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function needToken() {
  $('dashTokenRow').classList.remove('hidden');
  $('dashContent').classList.add('hidden');
  $('dashTokenInput').focus();
}

function unlockDashboard() {
  const token = $('dashTokenInput').value.trim();
  if (!token) return;
  state.adminToken = token;
  localStorage.setItem(TOKEN_KEY, token);
  $('dashTokenRow').classList.add('hidden');
  $('dashTokenInput').value = '';
  loadAll();
}

async function loadAll() {
  showError('');
  try {
    const [services, bookings, blocked, members, adjustments, manualEntries] = await Promise.all([
      api('/api/services'),
      api('/api/bookings'),
      api('/api/blocked-days'),
      api('/api/members'),
      // Mixed-deploy tolerance: an older server without this endpoint
      // must not break the whole dashboard. Null keeps whatever
      // adjustments are already loaded (empty on first load).
      api('/api/day-payment-adjustments').catch(() => null),
      api('/api/manual-entries').catch(() => null),
    ]);
    state.services = services;
    state.bookings = bookings;
    if (Array.isArray(manualEntries)) state.manualEntries = manualEntries;
    state.members = members;
    state.blocked = new Set(blocked.dates || []);
    if (adjustments && adjustments.adjustments && typeof adjustments.adjustments === 'object') {
      const clean = {};
      for (const [date, units] of Object.entries(adjustments.adjustments)) {
        if (Number.isInteger(units) && units !== 0) clean[date] = units;
      }
      state.dayPaymentAdjustments = clean;
    }
    $('dashContent').classList.remove('hidden');
    $('dashTokenRow').classList.add('hidden');
    fillServiceSelect();
    renderCalendar();
    renderDayDetail();
    renderMembers();
  } catch (e) {
    if (e.message.includes('Admin token') || e.message.includes('401')) needToken();
    else showError(e.message);
  }
}

// Auto-refresh: the dashboard updates itself every 30 seconds, so the
// owner never has to refresh the page to see a new online booking.
// Skipped while the Add or Edit booking form is open (a reload would
// reset the service picker and its slot grid mid-edit), while a
// payment amount, type dropdown, Interac name, or Day-total edit is focused, dirty,
// invalid, queued, or saving (a reload must never wipe money being typed), before unlock, and while a refresh
// is already in flight.
const AUTO_REFRESH_MS = 30000;
let refreshInFlight = false;
async function autoRefreshTick() {
  if (refreshInFlight || !state.adminToken) return;
  if (!$('addBookingForm').classList.contains('hidden')) return;
  if (!$('blockPanel').classList.contains('hidden')) return;
  if (!$('editBookingForm').classList.contains('hidden')) return;
  if (paymentInputBusy()) return;
  refreshInFlight = true;
  try { await loadAll(); } finally { refreshInFlight = false; }
}

// Optional D Tan / Scrub / Men's Facial Treatments extras (owner's
// 2026-12-11 decisions), the
// same tick boxes as the public site. The main serviceId stays the
// booking's serviceId, so a Haircut & Beard + D Tan row still counts
// as one membership haircut. The owner sees the total price and the
// actual total minutes here; clients never see durations.
const ADDON_SERVICE_IDS = ['d-tan', 'scrub', 'mens-facial', 'hair-perms'];
function addonKey(prefix) { return prefix === 'add' ? 'addAddons' : 'editAddons'; }
function dashboardCombo(prefix) {
  const main = state.services.find((s) => s.id === $(`${prefix}Service`).value);
  if (!main) return null;
  const extras = state[addonKey(prefix)]
    .map((id) => state.services.find((s) => s.id === id)).filter(Boolean);
  const price = main.price + extras.reduce((sum, s) => sum + s.price, 0);
  return {
    main,
    name: [main.name, ...extras.map((s) => s.name)].join(' + '),
    priceLabel: [main, ...extras].some((s) => String(s.priceLabel || '').startsWith('from ')) ? `from $${price}` : `$${price}`,
    duration: main.duration + extras.reduce((sum, s) => sum + s.duration, 0),
  };
}
function addonPriceLabel(extra) {
  return String(extra.priceLabel || '').startsWith('from ') ? `from +$${extra.price}` : `+${extra.priceLabel}`;
}
function updateAddonTotal(prefix) {
  const combo = dashboardCombo(prefix);
  $(`${prefix}AddonTotal`).textContent = combo
    ? `${combo.name} — Total ${combo.priceLabel} (${combo.duration} min)` : '';
}
function renderAddonOptions(prefix) {
  const main = state.services.find((s) => s.id === $(`${prefix}Service`).value);
  const box = $(`${prefix}AddonOptions`);
  if (!main || !box) return;
  const key = addonKey(prefix);
  state[key] = ADDON_SERVICE_IDS.filter((id) => state[key].includes(id) && id !== main.id);
  box.innerHTML = '';
  ADDON_SERVICE_IDS.filter((id) => id !== main.id).forEach((id) => {
    const extra = state.services.find((s) => s.id === id);
    if (!extra) return;
    const label = document.createElement('label');
    label.className = 'addon-check';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.value = id;
    input.checked = state[key].includes(id);
    input.addEventListener('change', () => {
      state[key] = ADDON_SERVICE_IDS.filter((x) =>
        x !== main.id && (x === id ? input.checked : state[key].includes(x)));
      updateAddonTotal(prefix);
      if (prefix === 'add') loadAddSlots(); else loadEditSlots();
    });
    label.appendChild(input);
    label.appendChild(document.createTextNode(`Add ${extra.name} — ${addonPriceLabel(extra)} (${extra.duration} min)`));
    box.appendChild(label);
  });
  updateAddonTotal(prefix);
}
function addonQuery(ids) {
  return ids.length ? `&addons=${encodeURIComponent(ids.join(','))}` : '';
}

function fillServiceSelect() {
  [$('addService'), $('editService')].forEach((sel) => {
    sel.innerHTML = '';
    state.services.forEach((s) => {
      const opt = document.createElement('option');
      opt.value = s.id;
      opt.textContent = `${s.name} — ${s.priceLabel} (${s.duration} min)`;
      sel.appendChild(opt);
    });
  });
  renderAddonOptions('add');
  renderAddonOptions('edit');
}

// ---------------------------------------------------------------------------
// Calendar
// ---------------------------------------------------------------------------
// Calendar badges show total appointments for the day, manual
// entries included (owner, 2026-12-14). Cancelled and blocked slots
// are excluded; completed appointments still count.
function countsByDate() {
  const counts = {};
  state.bookings.forEach((b) => {
    if (b.status === 'cancelled' || b.blocked) return;
    counts[b.date] = (counts[b.date] || 0) + 1;
  });
  state.manualEntries.forEach((b) => {
    counts[b.date] = (counts[b.date] || 0) + 1;
  });
  return counts;
}

function renderCalendar() {
  const y = state.viewYear;
  const m = state.viewMonth;
  $('calMonthLabel').textContent = `${MONTHS[m]} ${y}`;
  const counts = countsByDate();
  const today = vancouverToday();
  const grid = $('calGrid');
  grid.innerHTML = '';

  const firstWeekday = new Date(Date.UTC(y, m, 1)).getUTCDay();
  const daysInMonth = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  const daysInPrevMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();

  for (let i = 0; i < firstWeekday; i++) {
    const cell = document.createElement('div');
    cell.className = 'cal-cell other-month';
    cell.textContent = daysInPrevMonth - firstWeekday + 1 + i;
    grid.appendChild(cell);
  }

  for (let d = 1; d <= daysInMonth; d++) {
    const ds = dateStrOf(y, m, d);
    const cell = document.createElement('button');
    cell.type = 'button';
    cell.className = 'cal-cell';
    const wd = weekdayOf(ds);
    // Tuesdays are closed: the cell is disabled (not clickable at
    // all), not just labelled — the owner asked for the Tuesday
    // option itself to be off.
    const isClosedDay = wd === CLOSED_WEEKDAY;
    if (isClosedDay) { cell.classList.add('closed'); cell.disabled = true; }
    if (state.blocked.has(ds)) cell.classList.add('blocked');
    if (ds === today) cell.classList.add('today');
    if (ds === state.selectedDate) cell.classList.add('selected');

    const num = document.createElement('span');
    num.className = 'cal-num';
    num.textContent = d;
    cell.appendChild(num);

    if (counts[ds]) {
      const badge = document.createElement('span');
      badge.className = 'cal-badge';
      badge.textContent = counts[ds];
      cell.appendChild(badge);
    }
    if (isClosedDay) {
      const lbl = document.createElement('span');
      lbl.className = 'cal-closed';
      lbl.textContent = 'Tue closed';
      cell.appendChild(lbl);
    } else if (state.blocked.has(ds)) {
      const lbl = document.createElement('span');
      lbl.className = 'cal-closed';
      lbl.textContent = 'blocked';
      cell.appendChild(lbl);
    }

    if (!isClosedDay) cell.onclick = () => { state.selectedDate = ds; hideAddForm(); renderCalendar(); renderDayDetail(); };
    grid.appendChild(cell);
  }
}

function changeMonth(delta) {
  let y = state.viewYear;
  let m = state.viewMonth + delta;
  if (m < 0) { m = 11; y -= 1; }
  if (m > 11) { m = 0; y += 1; }
  state.viewYear = y;
  state.viewMonth = m;
  const def = defaultDashboardDate();
  const [dy, dm] = def.split('-').map(Number);
  state.selectedDate = (y === dy && m === dm - 1) ? def : nextOpenDate(dateStrOf(y, m, 1));
  hideAddForm();
  renderCalendar();
  renderDayDetail();
}

// ---------------------------------------------------------------------------
// Day detail
// ---------------------------------------------------------------------------
function formatDay(dateStr) {
  const [y, mo, d] = dateStr.split('-').map(Number);
  return new Intl.DateTimeFormat('en-US', { weekday: 'long', month: 'short', day: 'numeric', timeZone: 'UTC' })
    .format(new Date(Date.UTC(y, mo - 1, d)));
}

function smsBody(b) {
  return `Hi ${b.name}! Your PXCUTZZ appointment is booked: ${b.serviceName} on ${b.date} at ${b.time}. Please arrive 5 minutes early. Need to change it? Just reply to this text. — PXCUTZZ`;
}

// Services that count as one of a member's 3 haircuts (mirrors the server).
const HAIRCUT_SERVICE_IDS = ['skin-fade-haircut', 'haircut-beard', 'membership'];
// Compare phone numbers by their last 10 digits (mirrors the server).
function normalizePhone(p) {
  const digits = String(p || '').replace(/\D/g, '');
  return digits.length > 10 ? digits.slice(-10) : digits;
}
// One-tap calling in the dashboard: a valid 10-digit number becomes a
// tel: link (one press starts the call on the owner's phone); anything
// else (blocked rows, short/invalid numbers) stays plain text.
function phoneLink(phone) {
  const digits = normalizePhone(phone);
  if (digits.length !== 10) return null;
  const a = document.createElement('a');
  a.className = 'phone-link';
  a.href = `tel:+1${digits}`;
  a.textContent = phone;
  return a;
}
// Same-name, different-number warning. The owner has several clients
// who share a name, and the system tells people apart ONLY by phone
// number (last 10 digits) — the name is never used to match anyone.
// When the name typed in a form matches an existing member or booking
// but the number is different, list the existing numbers so the owner
// can check he typed the right one before saving: a wrong number
// links the booking or membership to the wrong person. Non-blocking —
// same names are normal here, so this is a nudge, not an error.
function sameNameMatches(name, phone) {
  const want = (name || '').trim().toLowerCase();
  if (!want) return [];
  const num = normalizePhone(phone);
  const seen = new Map();
  const add = (n, p) => {
    if (!n || !p) return;
    if (n.trim().toLowerCase() !== want) return;
    const key = normalizePhone(p);
    if (!key) return;
    if (num && key === num) return; // same person — no warning
    if (!seen.has(key)) seen.set(key, { name: n.trim(), phone: p });
  };
  (state.members || []).forEach((m) => add(m.name, m.phone));
  (state.bookings || []).forEach((b) => { if (!b.blocked) add(b.name, b.phone); });
  return [...seen.values()];
}
function showSameNameWarning(el, name, phone) {
  if (!el) return;
  const matches = sameNameMatches(name, phone);
  if (!matches.length) { el.classList.add('hidden'); el.textContent = ''; return; }
  el.textContent = '⚠️ Same name, different number: '
    + matches.map((m) => `${m.name} — ${m.phone}`).join(' · ')
    + '. Check the number before saving — the system tells people apart by number only.';
  el.classList.remove('hidden');
}
// Returning-client autofill for the owner's Add booking form. The
// dashboard already has the private bookings/members lists loaded, so
// as soon as a full known phone number is entered, that client's name
// and email appear right away instead of being typed again. Matching
// is by phone number only, never by name. A field the owner typed or
// edited himself is left alone; only blank or previously auto-filled
// fields are changed, and auto-filled details clear if the number is
// changed to an unknown one.
const PLACEHOLDER_EMAIL = 'no-email@pxcutzz.local';
function knownClientByPhone(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  if (!(digits.length === 10 || (digits.length === 11 && digits.startsWith('1')))) return null;
  const num = digits.slice(-10);
  const bookings = (state.bookings || [])
    .filter((b) => !b.blocked && normalizePhone(b.phone) === num && b.name)
    .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
      || Number(b.id || 0) - Number(a.id || 0));
  const member = (state.members || []).find((m) => normalizePhone(m.phone) === num);
  if (!bookings.length && !member) return null;
  const bookingWithEmail = bookings.find((b) => b.email && b.email !== PLACEHOLDER_EMAIL);
  const memberEmail = member && member.email !== PLACEHOLDER_EMAIL ? member.email : '';
  return {
    // A member's dashboard name is the owner's own version, so prefer
    // it; otherwise use the name from the client's latest booking.
    name: (member && member.name) || (bookings[0] && bookings[0].name) || '',
    email: (bookingWithEmail && bookingWithEmail.email) || memberEmail || '',
  };
}
function setAutofilledField(el, value) {
  if (el.value && el.dataset.pxcutzzAutofill !== el.value) return;
  el.value = value || '';
  if (value) el.dataset.pxcutzzAutofill = value;
  else delete el.dataset.pxcutzzAutofill;
}
function clearAutofilledField(el) {
  if (el.dataset.pxcutzzAutofill && el.dataset.pxcutzzAutofill === el.value) el.value = '';
  delete el.dataset.pxcutzzAutofill;
}
function autofillAddClient() {
  const client = knownClientByPhone($('addPhone').value);
  if (!client) {
    clearAutofilledField($('addName'));
    clearAutofilledField($('addEmail'));
    return;
  }
  setAutofilledField($('addName'), client.name);
  setAutofilledField($('addEmail'), client.email);
}
// Is this booking one of the member's 3 membership haircuts? It counts
// when the client is an active member, the service is a haircut, the
// date is inside the membership month, and the booking is among the
// member's first 3 such haircuts (in time order). The tag shows on
// future appointments too — it is the appointment's number among the
// 3 (what it WILL be), so the owner can see at a glance that it is a
// member's haircut. That number can be ahead of the member's count in
// the Members table, which only includes haircuts already done.
// Returns the haircut number (1–3), or 0 when it is not a membership
// appointment.
function membershipHaircutNumber(b) {
  if (b.blocked || b.status === 'cancelled') return 0;
  if (!HAIRCUT_SERVICE_IDS.includes(b.serviceId)) return 0;
  const phone = normalizePhone(b.phone);
  if (!phone) return 0;
  const member = state.members.find((m) => m.active && normalizePhone(m.phone) === phone);
  if (!member || !member.expiryDate) return 0;
  if (b.date < member.joinedDate || b.date > member.expiryDate) return 0;
  // Only bookings made after the member was added count — ones already
  // on the books are inside the "haircuts already done" number the
  // owner typed, so this appointment has no number among the 3.
  const since = member.createdAt || '';
  if (since && (b.createdAt || '') < since) return 0;
  const haircuts = state.bookings
    .filter((x) => !x.blocked && x.status !== 'cancelled'
      && HAIRCUT_SERVICE_IDS.includes(x.serviceId)
      && normalizePhone(x.phone) === phone
      && x.date >= member.joinedDate && x.date <= member.expiryDate
      && (!since || (x.createdAt || '') >= since))
    .sort((x, y) => (x.date === y.date
      ? (x.startMinutes ?? 0) - (y.startMinutes ?? 0)
      : (x.date < y.date ? -1 : 1)));
  const idx = haircuts.findIndex((x) => x.id === b.id);
  // The appointment's number among the 3: haircuts already done when
  // the member was added, plus its place among the bookings since.
  const no = (member.priorHaircuts ?? 0) + idx + 1;
  return idx >= 0 && no <= 3 ? no : 0;
}

// Dashboard-only actual payments (owner's 2026-12-11 request). Each
// client row gets an amount blank and a payment-type dropdown in its
// own Payment column at the right end, in his exact order: Till, Cash, Koho, Scotia, Interac,
// Pending. Interac alone shows an editable name blank; the stored
// name is kept if he switches away and back, and never affects money.
// Till means machine/card, so only 95% counts, once: 47.5 Till is
// exactly 45.125 (typed "47.5 Till" remains only a safeguard).
// Pending is for the owner's memory -- he collects it himself later
// -- so a Pending amount IS included in the day total and shown again
// only as a reminder, never double-counted. Money is summed in
// integer ten-thousandths of a dollar (full cents x 100, Till cents
// x 95), never with floating-point and never by rounding a Till
// payment to cents first.
const PAYMENT_METHODS = ['Till', 'Cash', 'Koho', 'Scotia', 'Interac', 'Pending'];
// Owner-edited Day total: he types the FINAL total he wants for the
// selected date (e.g. after subtracting a product's actual cost);
// only the difference from the calculated appointment-payment total
// is stored, per date, in ten-thousandths. Later payment changes
// therefore keep the same adjustment instead of leaving a stale
// edited total. No explanatory paragraph — just Edit/Reset.
const MAX_DAY_TOTAL_UNITS = 100000 * 10000;
let dayTotalEdit = null; // { date, value, saving, error }
let dayTotalReset = null; // { date, saving, error }
function paymentInputBusy() {
  return !!dayTotalEdit || !!dayTotalReset || !!document.querySelector(
    '.payment-input:focus, .payment-input[data-dirty="1"], .payment-input[data-saving="1"], .day-total-edit-input:focus');
}
function calculateDayPayments(rows) {
  const clients = (rows || []).filter((b) => !b.blocked && b.status !== 'cancelled');
  let cashUnits = 0;
  let tillUnits = 0;
  let filled = 0;
  let pending = 0;
  let pendingWithAmount = 0;
  let pendingEnteredUnits = 0;
  let pendingIncludedUnits = 0;
  clients.forEach((b) => {
    // First payment plus the split/second payment beside it (e.g.
    // 35 Cash + 10 Pending): both count, each with its own type.
    const parts = ['payment', 'payment2'].map((prefix) => ({
      cents: b[`${prefix}Cents`],
      isPending: typeof b[`${prefix}Pending`] === 'boolean'
        ? b[`${prefix}Pending`] : b[`${prefix}Method`] === 'Pending',
      isTill: typeof b[`${prefix}TillEffective`] === 'boolean'
        ? b[`${prefix}TillEffective`] : (!!b[`${prefix}Till`] || b[`${prefix}Method`] === 'Till'),
    }));
    if (parts.some((part) => part.isPending)) pending++;
    let appointmentFilled = false;
    let appointmentPendingWithAmount = false;
    parts.forEach((part) => {
      if (!Number.isInteger(part.cents)) return;
      appointmentFilled = true;
      const includedUnits = part.cents * (part.isTill ? 95 : 100);
      if (part.isTill) tillUnits += includedUnits;
      else cashUnits += includedUnits;
      if (part.isPending) {
        appointmentPendingWithAmount = true;
        pendingEnteredUnits += part.cents * 100;
        pendingIncludedUnits += includedUnits;
      }
    });
    if (appointmentFilled) filled++;
    if (appointmentPendingWithAmount) pendingWithAmount++;
  });
  return {
    cashUnits, tillUnits, totalUnits: cashUnits + tillUnits,
    filled, appointments: clients.length,
    pending, pendingWithAmount, pendingEnteredUnits, pendingIncludedUnits,
  };
}
function formatPaymentUnits(units) {
  const sign = units < 0 ? '-' : '';
  const abs = Math.abs(units);
  const dollars = Math.floor(abs / 10000);
  let fraction = String(abs % 10000).padStart(4, '0');
  // Keep normal cents, plus any exact third/fourth decimal from the
  // 5% Till deduction: $45.00, $45.125, $45.1345.
  while (fraction.length > 2 && fraction.endsWith('0')) fraction = fraction.slice(0, -1);
  return `${sign}$${dollars}.${fraction}`;
}
function formatSignedPaymentUnits(units) {
  return units > 0 ? `+${formatPaymentUnits(units)}` : formatPaymentUnits(units);
}
function paymentUnitsToInputValue(units) {
  return formatPaymentUnits(units).replace('$', '');
}
// Final Day total typed by the owner: optional $, optional minus
// (either side of the $), digits, up to 4 decimal places — Till
// totals can carry 4. Returns integer ten-thousandths, or null.
function parseDayTotalInput(input) {
  if (typeof input !== 'string') return null;
  const m = /^\s*(-)?\s*\$?\s*(-)?(\d+)(?:\.(\d{1,4}))?\s*$/.exec(input);
  if (!m || (m[1] && m[2])) return null;
  const units = Number(m[3]) * 10000 + Number(String(m[4] || '').padEnd(4, '0') || 0);
  if (!Number.isSafeInteger(units) || units > MAX_DAY_TOTAL_UNITS) return null;
  return (m[1] || m[2]) ? -units : units;
}
function dayPaymentAdjustmentFor(date) {
  const units = state.dayPaymentAdjustments[date];
  return Number.isInteger(units) ? units : 0;
}
function formatPendingPaymentLine(totals) {
  if (!totals.pending) return '';
  const label = `Pending: ${totals.pending} appointment${totals.pending === 1 ? '' : 's'}`;
  if (!totals.pendingWithAmount) return `${label} · no amount entered`;
  const entered = formatPaymentUnits(totals.pendingEnteredUnits);
  const included = formatPaymentUnits(totals.pendingIncludedUnits);
  const amount = totals.pendingEnteredUnits === totals.pendingIncludedUnits
    ? `${included} already included in total`
    : `${entered} entered, ${included} already included in total after Till 5%`;
  const missing = totals.pending - totals.pendingWithAmount;
  return `${label} · ${amount}${missing ? ` · ${missing} with no amount` : ''}`;
}
async function saveDayTotalEdit() {
  if (!dayTotalEdit || dayTotalEdit.saving) return;
  const date = dayTotalEdit.date;
  const finalUnits = parseDayTotalInput(dayTotalEdit.value);
  if (finalUnits === null) {
    dayTotalEdit.error = 'Enter a total like 242.25';
    renderPaymentTotal(true);
    const input = document.querySelector('.day-total-edit-input');
    if (input) { input.focus(); input.select(); }
    return;
  }
  // Must match renderPaymentTotal: bookings PLUS manual entries,
  // or the saved adjustment double-counts the manual money and the
  // final total jumps above what he typed (owner, 2026-12-19).
  const calculatedUnits = calculateDayPayments([
    ...state.bookings.filter((b) => b.date === date),
    ...state.manualEntries.filter((b) => b.date === date),
  ]).totalUnits;
  const adjustmentUnits = finalUnits - calculatedUnits;
  if (Math.abs(adjustmentUnits) > MAX_DAY_TOTAL_UNITS) {
    dayTotalEdit.error = 'Enter a valid day total.';
    renderPaymentTotal(true);
    return;
  }
  dayTotalEdit.saving = true;
  dayTotalEdit.error = '';
  renderPaymentTotal(true);
  try {
    const saved = await api('/api/day-payment-adjustments', {
      method: 'POST', body: JSON.stringify({ date, adjustmentUnits }),
    });
    if (saved.adjustmentUnits) state.dayPaymentAdjustments[date] = saved.adjustmentUnits;
    else delete state.dayPaymentAdjustments[date];
    if (dayTotalEdit && dayTotalEdit.date === date) dayTotalEdit = null;
  } catch (e) {
    // Keep the edit open with his value so nothing typed is lost.
    if (dayTotalEdit && dayTotalEdit.date === date) {
      dayTotalEdit.saving = false;
      dayTotalEdit.error = e.message;
    }
  }
  renderPaymentTotal(true);
  const input = document.querySelector('.day-total-edit-input');
  if (input && dayTotalEdit && dayTotalEdit.error) { input.focus(); input.select(); }
}
async function resetDayTotalAdjustment(date) {
  if (dayTotalReset && dayTotalReset.saving) return;
  dayTotalReset = { date, saving: true, error: '' };
  renderPaymentTotal(true);
  try {
    await api('/api/day-payment-adjustments', {
      method: 'POST', body: JSON.stringify({ date, adjustmentUnits: 0 }),
    });
    delete state.dayPaymentAdjustments[date];
    dayTotalReset = null;
  } catch (e) {
    dayTotalReset = { date, saving: false, error: e.message };
  }
  renderPaymentTotal(true);
}
function renderPaymentTotal(force) {
  const box = $('dayPaymentTotal');
  if (!box) return;
  // An edit belongs to one date only: changing the selected day
  // abandons an unsaved edit instead of applying it to the wrong day.
  if (dayTotalEdit && !dayTotalEdit.saving && dayTotalEdit.date !== state.selectedDate) dayTotalEdit = null;
  if (dayTotalReset && !dayTotalReset.saving && dayTotalReset.date !== state.selectedDate) dayTotalReset = null;
  const editingHere = dayTotalEdit && dayTotalEdit.date === state.selectedDate;
  // Never rebuild the box under his fingers while he is editing this
  // date (auto-refresh is already paused; a queued payment save
  // finishing must not wipe the input either).
  if (editingHere && !force && box.querySelector('.day-total-edit-input')) return;
  const totals = calculateDayPayments([
    ...state.bookings.filter((b) => b.date === state.selectedDate),
    ...state.manualEntries.filter((b) => b.date === state.selectedDate),
  ]);
  const adjustmentUnits = dayPaymentAdjustmentFor(state.selectedDate);
  const finalUnits = totals.totalUnits + adjustmentUnits;
  const show = totals.appointments > 0 || adjustmentUnits !== 0 || editingHere;
  box.classList.toggle('hidden', !show);
  box.innerHTML = '';
  if (!show) {
    const monthBox = $('monthPaymentTotal');
    if (monthBox) { monthBox.classList.add('hidden'); monthBox.innerHTML = ''; }
    return;
  }
  const header = document.createElement('div');
  header.className = 'payment-total-header';
  const main = document.createElement('div');
  main.className = 'payment-day-total';
  main.textContent = `Day total: ${formatPaymentUnits(finalUnits)}`;
  header.appendChild(main);
  if (!editingHere) {
    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'row-action payment-total-edit-btn';
    editBtn.textContent = 'Edit';
    editBtn.disabled = !!((dayTotalReset && dayTotalReset.saving) || (dayTotalEdit && dayTotalEdit.saving));
    editBtn.onclick = () => {
      dayTotalReset = null;
      dayTotalEdit = {
        date: state.selectedDate,
        value: paymentUnitsToInputValue(finalUnits),
        saving: false, error: '',
      };
      renderPaymentTotal(true);
      const input = document.querySelector('.day-total-edit-input');
      if (input) { input.focus(); input.select(); }
    };
    header.appendChild(editBtn);
    if (adjustmentUnits !== 0) {
      const resetBtn = document.createElement('button');
      resetBtn.type = 'button';
      resetBtn.className = 'row-action payment-total-reset-btn';
      resetBtn.textContent = dayTotalReset && dayTotalReset.saving ? 'Resetting…' : 'Reset';
      resetBtn.disabled = !!((dayTotalReset && dayTotalReset.saving) || (dayTotalEdit && dayTotalEdit.saving));
      resetBtn.onclick = () => resetDayTotalAdjustment(state.selectedDate);
      header.appendChild(resetBtn);
    }
  }
  box.appendChild(header);
  // Month-to-date total (owner, 2026-12-17): under the Day total,
  // the sum of every day's final total from the 1st of the selected
  // month up to the selected day — same rules as each Day total
  // (Till after 5%, Pending included, manual entries and edited
  // Day-total adjustments included).
  {
    const monthPrefix = state.selectedDate.slice(0, 8); // YYYY-MM-
    const byDate = {};
    [...state.bookings, ...state.manualEntries].forEach((b) => {
      if (b.date && b.date.startsWith(monthPrefix) && b.date <= state.selectedDate) {
        (byDate[b.date] = byDate[b.date] || []).push(b);
      }
    });
    let monthUnits = 0;
    Object.entries(byDate).forEach(([date, rows]) => {
      monthUnits += calculateDayPayments(rows).totalUnits + dayPaymentAdjustmentFor(date);
    });
    // Adjustments on days with no rows still count.
    Object.keys(state.dayPaymentAdjustments).forEach((date) => {
      if (date.startsWith(monthPrefix) && date <= state.selectedDate && !byDate[date]) {
        monthUnits += dayPaymentAdjustmentFor(date);
      }
    });
    const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const monthName = monthNames[Number(state.selectedDate.slice(5, 7)) - 1];
    const dayNum = Number(state.selectedDate.slice(8, 10));
    const monthBox = $('monthPaymentTotal');
    if (monthBox) {
      monthBox.classList.remove('hidden');
      monthBox.innerHTML = '';
      const monthLabel = document.createElement('div');
      monthLabel.className = 'payment-month-label';
      monthLabel.textContent = `Month total (${monthName} 1–${dayNum})`;
      const monthValue = document.createElement('div');
      monthValue.className = 'payment-month-total';
      monthValue.textContent = formatPaymentUnits(monthUnits);
      monthBox.appendChild(monthLabel);
      monthBox.appendChild(monthValue);
    }
  }
  if (editingHere) {
    const row = document.createElement('div');
    row.className = 'payment-total-edit-row';
    const input = document.createElement('input');
    input.type = 'text';
    input.inputMode = 'decimal';
    input.autocomplete = 'off';
    input.className = 'day-total-edit-input';
    input.value = dayTotalEdit.value;
    input.disabled = dayTotalEdit.saving;
    input.setAttribute('aria-label', 'Day total');
    input.addEventListener('input', () => { dayTotalEdit.value = input.value; });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); saveDayTotalEdit(); }
      if (e.key === 'Escape' && !dayTotalEdit.saving) { dayTotalEdit = null; renderPaymentTotal(true); }
    });
    row.appendChild(input);
    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'row-action payment-total-save-btn';
    saveBtn.textContent = dayTotalEdit.saving ? 'Saving…' : 'Save';
    saveBtn.disabled = dayTotalEdit.saving;
    saveBtn.onclick = saveDayTotalEdit;
    row.appendChild(saveBtn);
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'row-action payment-total-cancel-btn';
    cancelBtn.textContent = 'Cancel';
    cancelBtn.disabled = dayTotalEdit.saving;
    cancelBtn.onclick = () => { dayTotalEdit = null; renderPaymentTotal(true); };
    row.appendChild(cancelBtn);
    box.appendChild(row);
    if (dayTotalEdit.error) {
      const err = document.createElement('div');
      err.className = 'payment-feedback error payment-total-error';
      err.textContent = dayTotalEdit.error;
      box.appendChild(err);
    }
  }
  const detail = document.createElement('div');
  detail.className = 'payment-total-detail';
  detail.textContent = `Cash/other: ${formatPaymentUnits(totals.cashUnits)} · Till after 5%: ${formatPaymentUnits(totals.tillUnits)} · Amounts filled: ${totals.filled} of ${totals.appointments}`;
  box.appendChild(detail);
  if (adjustmentUnits !== 0) {
    const adj = document.createElement('div');
    adj.className = 'payment-total-detail payment-adjustment-detail';
    adj.textContent = `Calculated: ${formatPaymentUnits(totals.totalUnits)} · Adjustment: ${formatSignedPaymentUnits(adjustmentUnits)}`;
    box.appendChild(adj);
  }
  const pendingLine = formatPendingPaymentLine(totals);
  if (pendingLine) {
    const pending = document.createElement('div');
    pending.className = 'payment-total-detail payment-pending-detail';
    pending.textContent = pendingLine;
    box.appendChild(pending);
  }
  if (dayTotalReset && dayTotalReset.date === state.selectedDate && dayTotalReset.error) {
    const err = document.createElement('div');
    err.className = 'payment-feedback error payment-total-error';
    err.textContent = dayTotalReset.error;
    box.appendChild(err);
  }
}
function createPaymentField(b, savePath, collection) {
  const wrap = document.createElement('div');
  wrap.className = 'payment-field';
  // Saves for this appointment are serialized, and each request sends
  // only its own field. Changing the dropdown while the amount or
  // Interac name is saving (or the reverse) cannot wipe another field.
  let saveQueue = Promise.resolve();
  function addPaymentControl({ parent, field, labelText, className, placeholder, title, value, maxLength, options, onValue }) {
    const controlWrap = document.createElement('div');
    controlWrap.className = 'payment-control';
    const label = document.createElement('label');
    label.className = 'payment-label';
    label.textContent = labelText;
    const input = document.createElement(options ? 'select' : 'input');
    input.className = `payment-input ${className}`;
    if (options) {
      const blank = document.createElement('option');
      blank.value = '';
      blank.textContent = 'Select';
      input.appendChild(blank);
      options.forEach((method) => {
        const option = document.createElement('option');
        option.value = method;
        option.textContent = method;
        input.appendChild(option);
      });
    } else {
      input.type = 'text';
      input.autocomplete = 'off';
      input.placeholder = placeholder;
      if (maxLength) input.maxLength = maxLength;
    }
    input.title = title;
    input.setAttribute('aria-label', `${labelText} for ${b.time} appointment`);
    input.value = value || '';
    input.dataset.savedValue = input.value;
    label.appendChild(input);
    controlWrap.appendChild(label);
    const feedback = document.createElement('div');
    feedback.className = 'payment-feedback';
    feedback.setAttribute('aria-live', 'polite');
    controlWrap.appendChild(feedback);
    (parent || wrap).appendChild(controlWrap);

    async function savePaymentNow() {
      const submitted = input.value;
      if (submitted === input.dataset.savedValue) {
        delete input.dataset.dirty;
        delete input.dataset.saving;
        return;
      }
      input.dataset.saving = '1';
      feedback.className = 'payment-feedback';
      feedback.textContent = 'Saving…';
      try {
        const saved = await api(savePath || `/api/bookings/${encodeURIComponent(b.id)}/payment`, {
          method: 'POST', body: JSON.stringify({ [field]: submitted }),
        });
        const row = (collection || state.bookings).find((x) => String(x.id) === String(b.id)) || b;
        row.paymentText = saved.paymentText || '';
        row.paymentCents = saved.paymentCents ?? null;
        row.paymentTill = !!saved.paymentTill;
        row.paymentMethod = saved.paymentMethod || '';
        row.paymentInteracName = saved.paymentInteracName || '';
        row.paymentPending = !!saved.paymentPending;
        row.paymentTillEffective = !!saved.paymentTillEffective;
        row.payment2Text = saved.payment2Text || '';
        row.payment2Cents = saved.payment2Cents ?? null;
        row.payment2Till = !!saved.payment2Till;
        row.payment2Method = saved.payment2Method || '';
        row.payment2InteracName = saved.payment2InteracName || '';
        row.payment2Pending = !!saved.payment2Pending;
        row.payment2TillEffective = !!saved.payment2TillEffective;
        input.dataset.savedValue = saved[field] || '';
        if (input.value === submitted) {
          input.value = input.dataset.savedValue;
          delete input.dataset.dirty;
          feedback.textContent = 'Saved';
          if (onValue) onValue();
        } else {
          // He changed it again while the save was in flight; keep the
          // newer value dirty and protected instead of replacing it.
          input.dataset.dirty = '1';
          feedback.textContent = '';
        }
        renderPaymentTotal();
      } catch (e) {
        input.dataset.dirty = '1';
        feedback.className = 'payment-feedback error';
        feedback.textContent = e.message;
      } finally {
        delete input.dataset.saving;
      }
    }
    function savePayment() {
      // Mark queued work saving immediately so auto-refresh stays away
      // even while another field's request is finishing.
      if (input.value !== input.dataset.savedValue) input.dataset.saving = '1';
      saveQueue = saveQueue.then(savePaymentNow, savePaymentNow);
      return saveQueue;
    }
    function markDirty() {
      if (input.value === input.dataset.savedValue) delete input.dataset.dirty;
      else input.dataset.dirty = '1';
      if (input.dataset.saving !== '1') {
        feedback.className = 'payment-feedback';
        feedback.textContent = '';
      }
    }
    input.addEventListener('input', markDirty);
    if (options) {
      input.addEventListener('change', () => {
        markDirty();
        if (onValue) onValue();
        savePayment();
      });
    } else {
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); savePayment(); }
      });
    }
    input.addEventListener('blur', savePayment);
    return { input, wrap: controlWrap };
  }

  // Two payment groups side by side: the first payment, and beside
  // it a second one for a split (e.g. 35 Cash + 10 Pending, or the
  // leftover on Koho, Interac, or Till). Same dropdown, same rules.
  function addPaymentGroup(prefix, amountLabel, typeLabel) {
    const group = document.createElement('div');
    group.className = 'payment-group';
    wrap.appendChild(group);
    addPaymentControl({
      parent: group,
      field: `${prefix}Text`, labelText: amountLabel, className: 'payment-amount-input',
      placeholder: '$', title: 'Actual payment amount — for example 45 or 47.5',
      value: b[`${prefix}Text`],
    });
    let methodControl;
    let interacControl;
    function updateInteracNameVisibility() {
      if (interacControl && methodControl)
        interacControl.wrap.classList.toggle('hidden', methodControl.input.value !== 'Interac');
    }
    methodControl = addPaymentControl({
      parent: group,
      field: `${prefix}Method`, labelText: typeLabel, className: 'payment-method-select',
      title: 'Till, Cash, Koho, Scotia, Interac, or Pending',
      value: b[`${prefix}Method`], options: PAYMENT_METHODS, onValue: updateInteracNameVisibility,
    });
    interacControl = addPaymentControl({
      parent: group,
      field: `${prefix}InteracName`, labelText: 'Interac name', className: 'payment-interac-name-input',
      placeholder: 'Interac name', title: 'Name for this Interac payment',
      value: b[`${prefix}InteracName`], maxLength: 80,
    });
    updateInteracNameVisibility();
  }
  addPaymentGroup('payment', 'Payment', 'Payment type');
  addPaymentGroup('payment2', 'Extra payment', 'Extra type');
  return wrap;
}
// Manual entry row: last-minute walk-in/call client recorded with
// just a written time, name, and money. No time slot is blocked and
// no reminder is sent; the payment (with split Extra) counts in the
// Day total, and a written time sorts the row into the day list.
function manualEntryRow(entry) {
  const tr = document.createElement('tr');
  tr.className = 'row-manual';
  tr.innerHTML = '<td></td><td></td><td></td><td></td>';
  const tds = tr.querySelectorAll('td');
  // Written time, plain like the appointment times beside it. He can
  // type "5:30", "530", or "5:30 PM"; the server normalizes it to
  // "5:30 PM" and the row then sorts to that place in the day list.
  const timeInput = document.createElement('input');
  timeInput.type = 'text';
  timeInput.className = 'payment-input manual-name-input manual-time-input';
  timeInput.placeholder = 'Time';
  timeInput.autocomplete = 'off';
  timeInput.maxLength = 12;
  timeInput.value = entry.time || '';
  timeInput.dataset.savedValue = timeInput.value;
  timeInput.setAttribute('aria-label', 'Manual entry time');
  async function saveTime() {
    if (timeInput.value.trim() === timeInput.dataset.savedValue) {
      timeInput.value = timeInput.dataset.savedValue;
      delete timeInput.dataset.dirty; return;
    }
    timeInput.dataset.saving = '1';
    try {
      const saved = await api(`/api/manual-entries/${encodeURIComponent(entry.id)}`, {
        method: 'POST', body: JSON.stringify({ time: timeInput.value }),
      });
      entry.time = saved.time || '';
      entry.startMinutes = saved.startMinutes ?? null;
      timeInput.value = entry.time;
      timeInput.dataset.savedValue = entry.time;
      delete timeInput.dataset.dirty;
      // Re-sort into the day list once he is done with this row, so
      // tabbing on to name/money never loses his place.
      setTimeout(() => {
        if (!tr.contains(document.activeElement)) renderDayDetail();
      }, 350);
    } catch (e) {
      timeInput.dataset.dirty = '1';
      showError(e.message);
    } finally {
      delete timeInput.dataset.saving;
    }
  }
  timeInput.addEventListener('input', () => {
    if (timeInput.value.trim() === timeInput.dataset.savedValue) delete timeInput.dataset.dirty;
    else timeInput.dataset.dirty = '1';
  });
  timeInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); saveTime(); }
  });
  timeInput.addEventListener('blur', saveTime);
  tds[0].appendChild(timeInput);
  const nameInput = document.createElement('input');
  nameInput.type = 'text';
  nameInput.className = 'payment-input manual-name-input';
  nameInput.placeholder = 'Name';
  nameInput.autocomplete = 'off';
  nameInput.maxLength = 80;
  nameInput.value = entry.name || '';
  nameInput.dataset.savedValue = nameInput.value;
  nameInput.setAttribute('aria-label', 'Manual entry name');
  async function saveName() {
    if (nameInput.value === nameInput.dataset.savedValue) {
      delete nameInput.dataset.dirty; return;
    }
    nameInput.dataset.saving = '1';
    try {
      const saved = await api(`/api/manual-entries/${encodeURIComponent(entry.id)}`, {
        method: 'POST', body: JSON.stringify({ name: nameInput.value }),
      });
      entry.name = saved.name || '';
      nameInput.dataset.savedValue = entry.name;
      if (nameInput.value.trim() === entry.name) {
        nameInput.value = entry.name;
        delete nameInput.dataset.dirty;
      }
    } catch (e) {
      nameInput.dataset.dirty = '1';
      showError(e.message);
    } finally {
      delete nameInput.dataset.saving;
    }
  }
  nameInput.addEventListener('input', () => {
    if (nameInput.value === nameInput.dataset.savedValue) delete nameInput.dataset.dirty;
    else nameInput.dataset.dirty = '1';
  });
  nameInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); saveName(); }
  });
  nameInput.addEventListener('blur', saveName);
  tds[1].appendChild(nameInput);
  // Service picker (owner, 2026-12-16): he selects what the walk-in
  // is getting, and that service's length is how long the written
  // time stays blocked online. No service picked = 45 minutes.
  const serviceSelect = document.createElement('select');
  serviceSelect.className = 'payment-input manual-name-input manual-service-select';
  serviceSelect.setAttribute('aria-label', 'Manual entry service');
  const noneOpt = document.createElement('option');
  noneOpt.value = '';
  noneOpt.textContent = 'Select service';
  serviceSelect.appendChild(noneOpt);
  state.services.forEach((sv) => {
    const opt = document.createElement('option');
    opt.value = sv.id;
    opt.textContent = sv.name;
    serviceSelect.appendChild(opt);
  });
  serviceSelect.value = entry.serviceId || '';
  serviceSelect.addEventListener('change', async () => {
    serviceSelect.dataset.saving = '1';
    try {
      const saved = await api(`/api/manual-entries/${encodeURIComponent(entry.id)}`, {
        method: 'POST', body: JSON.stringify({ serviceId: serviceSelect.value }),
      });
      entry.serviceId = saved.serviceId || '';
      serviceSelect.value = entry.serviceId;
    } catch (e) {
      serviceSelect.value = entry.serviceId || '';
      showError(e.message);
    } finally {
      delete serviceSelect.dataset.saving;
    }
  });
  tds[2].appendChild(serviceSelect);
  const delBtn = document.createElement('button');
  delBtn.type = 'button';
  delBtn.className = 'row-action danger';
  delBtn.textContent = 'Delete';
  delBtn.onclick = async () => {
    if ((entry.time || entry.name || entry.paymentText || entry.payment2Text)
      && !window.confirm('Delete this manual entry?')) return;
    delBtn.disabled = true;
    try {
      await api(`/api/manual-entries/${encodeURIComponent(entry.id)}/delete`, { method: 'POST', body: '{}' });
      state.manualEntries = state.manualEntries.filter((x) => String(x.id) !== String(entry.id));
      renderCalendar();
      renderDayDetail();
    } catch (e) {
      delBtn.disabled = false;
      showError(e.message);
    }
  };
  const manualActions = document.createElement('div');
  manualActions.className = 'dash-actions under-service';
  manualActions.appendChild(delBtn);
  tds[2].appendChild(manualActions);
  tds[3].appendChild(createPaymentField(
    entry, `/api/manual-entries/${encodeURIComponent(entry.id)}`, state.manualEntries));
  return tr;
}
async function addManualEntry() {
  try {
    const entry = await api('/api/manual-entries', {
      method: 'POST', body: JSON.stringify({ date: state.selectedDate }),
    });
    state.manualEntries.push(entry);
    // Calendar badge above updates right away, manual included.
    renderCalendar();
    renderDayDetail();
    const inputs = document.querySelectorAll('.manual-time-input');
    const last = inputs[inputs.length - 1];
    if (last) last.focus();
  } catch (e) {
    showError(e.message);
  }
}
function renderDayDetail() {
  const ds = state.selectedDate;
  // Cancelled appointments are not shown at all — once cancelled, the
  // row disappears and the slot simply looks free again.
  const rows = state.bookings
    .filter((b) => b.date === ds && b.status !== 'cancelled')
    .sort((a, b) => (a.startMinutes ?? 0) - (b.startMinutes ?? 0));
  const isTuesday = weekdayOf(ds) === CLOSED_WEEKDAY;
  const isBlocked = state.blocked.has(ds);
  // Day count is total appointments, manual entries included, same
  // as the calendar badge (cancelled and blocked slots excluded,
  // completed still counted).
  const activeCount = rows.filter((b) => b.status !== 'cancelled' && !b.blocked).length
    + state.manualEntries.filter((b) => b.date === ds).length;

  $('dayTitle').textContent = formatDay(ds);
  $('dayCount').textContent = isTuesday
    ? 'Closed — the salon is closed on Tuesdays.'
    : isBlocked
      ? `Blocked by the owner · ${activeCount} appointment${activeCount === 1 ? '' : 's'}`
      : `${activeCount} appointment${activeCount === 1 ? '' : 's'}`;
  const upd = $('dayUpdated');
  if (upd) {
    const t = new Date().toLocaleTimeString('en-CA', { hour: 'numeric', minute: '2-digit', timeZone: 'America/Vancouver' });
    upd.textContent = `Updated ${t} · refreshes itself`;
  }

  const blockBtn = $('blockBtn');
  blockBtn.classList.toggle('hidden', isTuesday);
  blockBtn.textContent = 'Block';
  $('blockWholeDayOption').textContent = isBlocked ? 'Unblock day' : 'Block whole day';
  $('blockTimeOption').disabled = isBlocked;
  $('addBookingBtn').classList.toggle('hidden', isTuesday || isBlocked);

  // Daily lunch break row (2:00–2:30 PM, blocked every open day).
  const LUNCH_END = 14 * 60 + 30;
  function lunchRow() {
    const tr = document.createElement('tr');
    tr.className = 'row-lunch';
    const tdTime = document.createElement('td');
    tdTime.textContent = '2:00 PM';
    tr.appendChild(tdTime);
    const tdNote = document.createElement('td');
    tdNote.colSpan = 3;
    tdNote.className = 'muted';
    tdNote.textContent = '🍽️ Lunch break — 2:00–2:30 PM (blocked daily)';
    tr.appendChild(tdNote);
    return tr;
  }
  const showLunch = !isTuesday && !isBlocked;

  const manualRows = state.manualEntries.filter((b) => b.date === ds);
  const tbody = $('dayRows');
  if (!rows.length && !manualRows.length) {
    tbody.innerHTML = `<tr><td colspan="4" class="muted">${isTuesday ? 'Closed on Tuesdays.' : isBlocked ? 'Day blocked — no bookings.' : 'No bookings yet.'}</td></tr>`;
    if (showLunch) tbody.appendChild(lunchRow());
    renderPaymentTotal();
    return;
  }
  // Manual entries with a written time sit in the list at that time,
  // like appointments; ones without a time go at the end.
  const items = [...rows, ...manualRows].sort((a, b) =>
    ((a.startMinutes ?? Infinity) - (b.startMinutes ?? Infinity))
    || ((a.manual ? 1 : 0) - (b.manual ? 1 : 0))
    || ((a.id || 0) - (b.id || 0)));
  tbody.innerHTML = '';
  let lunchInserted = false;
  items.forEach((b) => {
    // Insert the lunch row in time order, before the first row
    // starting at/after 2:30 PM.
    if (showLunch && !lunchInserted && (b.startMinutes ?? Infinity) >= LUNCH_END) {
      tbody.appendChild(lunchRow());
      lunchInserted = true;
    }
    if (b.manual) {
      tbody.appendChild(manualEntryRow(b));
      return;
    }
    const tr = document.createElement('tr');
    // Auto-completed (owner, 2026-12-17): once an appointment's end
    // time has passed it shows light/completed by itself — a 3:00 PM
    // Haircut & Beard at 3:45 PM, a beard at its own end — with no
    // need to tap Complete. Display only: membership counting is
    // unchanged (a haircut counts on its day, so Member n/3 moves
    // exactly as before).
    const autoDone = !b.blocked && b.status !== 'cancelled' && b.date && b.endMinutes != null &&
      (b.date < vancouverToday() || (b.date === vancouverToday() && b.endMinutes <= nowMinutesVancouver()));
    const isDone = b.status === 'completed' || autoDone;
    if (isDone) tr.classList.add('row-done');
    if (b.status === 'cancelled') tr.classList.add('row-cancelled');
    if (b.blocked) tr.classList.add('row-blocked');
    tr.innerHTML = '<td></td><td></td><td></td><td></td>';
    const tds = tr.querySelectorAll('td');
    // TIME: start time, with the duration beneath it. A blocked row
    // has no service — its length is the time it occupies.
    const timeEl = document.createElement('div');
    timeEl.textContent = b.time;
    tds[0].appendChild(timeEl);
    // Actual occupied minutes, so extras are included (Haircut &
    // Beard + D Tan reads 60 min, not the main service's 45).
    const durMin = (b.endMinutes ?? 0) - (b.startMinutes ?? 0);
    if (durMin > 0) {
      const dur = document.createElement('div');
      dur.className = 'time-dur';
      dur.textContent = `${durMin} min`;
      tds[0].appendChild(dur);
    }
    // CUSTOMER (+ status tag for completed/cancelled/blocked rows).
    if (b.blocked) {
      tds[1].textContent = 'Blocked';
      const tag = document.createElement('span');
      tag.className = 'status-tag';
      tag.textContent = 'Blocked';
      tds[1].appendChild(document.createElement('br'));
      tds[1].appendChild(tag);
    } else {
      tds[1].textContent = b.name;
      if (isDone || b.status === 'cancelled') {
        const tag = document.createElement('span');
        tag.className = 'status-tag';
        tag.textContent = b.status === 'cancelled' ? 'Cancelled' : 'Completed';
        tds[1].appendChild(document.createElement('br'));
        tds[1].appendChild(tag);
      }
      // Membership appointment: gold "Member n/3" tag under the name,
      // so the owner sees at a glance that this is one of the member's
      // 3 membership haircuts (and which one it is).
      const memberNo = membershipHaircutNumber(b);
      if (memberNo) {
        const mtag = document.createElement('span');
        mtag.className = 'status-tag member';
        mtag.textContent = `Member ${memberNo}/3`;
        tds[1].appendChild(document.createElement('br'));
        tds[1].appendChild(mtag);
      }
    }
    // SERVICE (+ the owner's note underneath, when present).
    tds[2].textContent = b.serviceName;
    if (b.notes) {
      const note = document.createElement('div');
      note.className = 'booking-note';
      note.textContent = b.notes;
      tds[2].appendChild(note);
    }
    // PHONE under the customer name (owner, 2026-12-17): no separate
    // Phone column, so everything sits closer and Payment needs no
    // sideways scroll. One tap still starts the call.
    if (!b.blocked && b.phone) {
      const phoneDiv = document.createElement('div');
      phoneDiv.className = 'customer-phone';
      const call = phoneLink(b.phone);
      if (call) phoneDiv.appendChild(call);
      else phoneDiv.textContent = b.phone;
      tds[1].appendChild(phoneDiv);
    }
    // ACTIONS: blocked rows can only be cancelled (which frees the
    // slot again). Cancelled rows show no actions at all; completed
    // rows lose the Complete button.
    // Edit / Complete / Cancel boxed under the service name
    // (owner, 2026-12-17) — no separate actions column.
    const actions = document.createElement('div');
    actions.classList.add('dash-actions', 'under-service');
    tds[2].appendChild(actions);
    if (b.status !== 'cancelled') {
      if (b.blocked) {
        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'row-action danger';
        cancelBtn.textContent = 'Cancel';
        cancelBtn.onclick = () => rowAction(b, 'cancel', cancelBtn);
        actions.appendChild(cancelBtn);
      } else {
        // Send SMS option removed at the owner's request
        // (2026-12-17) — dashboard rows show Edit / Complete /
        // Cancel only.
        const editBtn = document.createElement('button');
        editBtn.type = 'button';
        editBtn.className = 'row-action';
        editBtn.textContent = 'Edit';
        editBtn.onclick = () => showEditForm(b);
        actions.appendChild(editBtn);
        // Complete button removed (owner, 2026-12-18): rows
        // auto-complete at their end time, no button needed.
        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'row-action danger';
        cancelBtn.textContent = 'Cancel';
        cancelBtn.onclick = () => rowAction(b, 'cancel', cancelBtn);
        actions.appendChild(cancelBtn);
      }
    }
    // PAYMENT: its own last column at the right end, away from the
    // appointment time (owner's 2026-12-11 correction — under the
    // time it was confusing). Blocked and lunch rows get no field.
    if (!b.blocked) tds[3].appendChild(createPaymentField(b));
    tbody.appendChild(tr);
  });
  // No row at/after 2:30 PM — the lunch row goes at the end.
  if (showLunch && !lunchInserted) tbody.appendChild(lunchRow());
  renderPaymentTotal();
}

// ---------------------------------------------------------------------------
// Members ($110 for 3 haircuts) — the only clients who get the 9-day
// reminder texts.
// ---------------------------------------------------------------------------
function renderMembers() {
  const tbody = $('memberRows');
  // Summary line above the table: how many are still going, how many
  // used all 3 haircuts (finished), how many ran out of time (expired),
  // how many were stopped by the owner.
  const summary = $('memberSummary');
  if (summary) {
    const active = state.members.filter((m) => m.active && !m.finishedReason).length;
    const finished = state.members.filter((m) => m.active && m.finishedReason === 'haircuts').length;
    const expired = state.members.filter((m) => m.active && m.finishedReason === 'expired').length;
    const stopped = state.members.filter((m) => !m.active).length;
    summary.textContent = state.members.length
      ? `${active} active · ${finished} finished (3/3 haircuts) · ${expired} expired · ${stopped} stopped`
      : '';
  }
  if (!state.members.length) {
    tbody.innerHTML = '<tr><td colspan="6" class="muted">No members yet.</td></tr>';
    return;
  }
  tbody.innerHTML = '';
  state.members.forEach((m) => {
    const used = m.haircutsUsed ?? 0;
    const finished = !!m.finishedReason;
    const status = !m.active ? 'Stopped'
      : (m.finishedReason === 'haircuts' ? 'Finished'
      : (m.finishedReason === 'expired' ? 'Expired' : 'Active'));
    const tr = document.createElement('tr');
    if (!m.active || finished) tr.classList.add('row-cancelled');
    tr.innerHTML = '<td></td><td></td><td></td><td></td><td></td><td></td>';
    const tds = tr.querySelectorAll('td');
    tds[0].textContent = m.name;
    const tag = document.createElement('span');
    tag.className = `status-tag ${status.toLowerCase()}`;
    tag.textContent = status;
    tds[0].appendChild(document.createElement('br'));
    tds[0].appendChild(tag);
    // PHONE: one tap starts the call (tel: link).
    const memberCall = phoneLink(m.phone);
    if (memberCall) tds[1].appendChild(memberCall);
    else tds[1].textContent = m.phone;
    tds[2].textContent = m.joinedDate;
    if (m.expiryDate) {
      const exp = document.createElement('div');
      exp.className = 'muted small';
      exp.textContent = `Expires ${m.expiryDate}`;
      tds[2].appendChild(exp);
    }
    tds[3].textContent = `${used} / 3`;
    tds[4].textContent = (!m.active || finished) ? '—' : (m.nextReminderDate || '—');
    const actions = tds[5];
    actions.classList.add('dash-actions');
    // A finished or expired member's natural next step is a new cycle,
    // so they get Reactivate (not Stop reminders) — same as a stopped member.
    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'row-action';
    toggleBtn.textContent = (m.active && !finished) ? 'Stop reminders' : 'Reactivate';
    toggleBtn.onclick = () => memberAction(m, (m.active && !finished) ? 'deactivate' : 'reactivate', toggleBtn);
    actions.appendChild(toggleBtn);
    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'row-action danger';
    delBtn.textContent = 'Remove';
    delBtn.onclick = () => memberAction(m, 'delete', delBtn);
    actions.appendChild(delBtn);
    tbody.appendChild(tr);
  });
}

async function reloadMembers() {
  state.members = await api('/api/members');
  renderMembers();
}

async function memberAction(m, action, btn) {
  if (action === 'delete' && !window.confirm(`Remove ${m.name} from the membership? Their reminders will stop.`)) return;
  if (action === 'reactivate' && !window.confirm(`Reactivate ${m.name}? A new membership cycle starts today (join date today, first reminder in 9 days, haircut count restarts).`)) return;
  showError('');
  if (btn) btn.disabled = true;
  try {
    if (action === 'delete') await api(`/api/members/${m.id}`, { method: 'DELETE' });
    else await api(`/api/members/${m.id}/${action}`, { method: 'POST' });
    await reloadMembers();
  } catch (e) {
    showError(e.message);
  } finally {
    if (btn) btn.disabled = false;
  }
}

$('addMemberForm').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const err = $('addMemberError');
  const ok = $('addMemberSuccess');
  err.classList.add('hidden'); ok.classList.add('hidden');
  const btn = $('addMemberBtn');
  btn.disabled = true;
  try {
    const name = $('addMemberName').value.trim();
    const phone = $('addMemberPhone').value.trim();
    if (!name) throw new Error('Please enter the member name.');
    if (!phone) throw new Error('Please enter the member phone number.');
    const joinedDate = $('addMemberJoined').value || undefined;
    const priorHaircuts = Math.min(3, Math.max(0, parseInt($('addMemberPrior').value, 10) || 0));
    await api('/api/members', { method: 'POST', body: JSON.stringify({ name, phone, joinedDate, priorHaircuts }) });
    $('addMemberName').value = '';
    $('addMemberPhone').value = '';
    $('addMemberJoined').value = '';
    $('addMemberPrior').value = '0';
    const w = $('addMemberNameWarn');
    if (w) { w.classList.add('hidden'); w.textContent = ''; }
    ok.textContent = `${name} is now a member — first reminder goes in 9 days.`;
    ok.classList.remove('hidden');
    await reloadMembers();
  } catch (e) {
    err.textContent = e.message;
    err.classList.remove('hidden');
  } finally {
    btn.disabled = false;
  }
});

// One-tap Complete, confirmed Cancel — then reload the bookings list.
async function rowAction(b, action, btn) {
  if (action === 'cancel') {
    const msg = b.blocked
      ? `Unblock ${b.serviceName} at ${b.time} on ${b.date}? The time slot will be free again.`
      : `Cancel ${b.name}'s ${b.serviceName} booking on ${b.date} at ${b.time}? The time slot will be freed.`;
    if (!window.confirm(msg)) return;
  }
  showError('');
  if (btn) btn.disabled = true;
  try {
    await api(`/api/bookings/${b.id}/${action}`, { method: 'POST' });
    state.bookings = await api('/api/bookings');
    renderCalendar();
    renderDayDetail();
  } catch (e) {
    showError(e.message);
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function toggleBlockDay() {
  const ds = state.selectedDate;
  const isBlocked = state.blocked.has(ds);
  try {
    const res = isBlocked
      ? await api(`/api/blocked-days/${ds}`, { method: 'DELETE' })
      : await api('/api/blocked-days', { method: 'POST', body: JSON.stringify({ date: ds }) });
    state.blocked = new Set(res.dates || []);
    hideBlockPanel();
    renderCalendar();
    renderDayDetail();
  } catch (e) {
    showError(e.message);
  }
}

// Block panel: one "Block" button opens two options side by side —
// Block time on the left, Block whole day on the right. Blocking a
// time lives here only; the Add booking form is for customers.
function hideBlockPanel() {
  $('blockPanel').classList.add('hidden');
  $('blockTimeForm').classList.add('hidden');
  $('blockError').classList.add('hidden');
  $('blockSuccess').classList.add('hidden');
}
function showBlockPanel() {
  hideAddForm();
  hideEditForm();
  $('blockDateLabel').textContent = formatDay(state.selectedDate);
  $('blockPanel').classList.remove('hidden');
  $('blockTimeForm').classList.add('hidden');
  $('blockError').classList.add('hidden');
  $('blockSuccess').classList.add('hidden');
  $('blockPanel').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}
function showBlockTimeForm() {
  $('blockDuration').value = '30';
  $('blockNotes').value = '';
  state.blockSelectedTime = null;
  syncDurationQuickButtons('blockDuration');
  $('blockTimeForm').classList.remove('hidden');
  $('blockError').classList.add('hidden');
  $('blockSuccess').classList.add('hidden');
  loadBlockSlots();
}
async function loadBlockSlots() {
  const hint = $('blockTimeHint');
  const grid = $('blockSlotGrid');
  grid.innerHTML = '';
  hint.textContent = 'Loading times…';
  try {
    const data = await api(`/api/slots?date=${encodeURIComponent(state.selectedDate)}&duration=${encodeURIComponent($('blockDuration').value)}&ownerGrid=1`);
    if (data.closed || data.slots.length === 0) {
      hint.textContent = data.message || 'No times available on that day.';
      state.blockSelectedTime = null;
      return;
    }
    hint.textContent = '';
    const times = data.slots.map((s) => s.time);
    if (!times.includes(state.blockSelectedTime)) state.blockSelectedTime = null;
    const pick = (t) => {
      state.blockSelectedTime = t;
      renderSlotGrid(grid, times, state.blockSelectedTime, pick);
    };
    renderSlotGrid(grid, times, state.blockSelectedTime, pick);
  } catch (e) {
    hint.textContent = e.message;
  }
}
async function submitBlockTime(ev) {
  ev.preventDefault();
  const err = $('blockError');
  const ok = $('blockSuccess');
  err.classList.add('hidden');
  ok.classList.add('hidden');
  if (!state.blockSelectedTime) {
    err.textContent = 'Please pick a time slot.';
    err.classList.remove('hidden');
    return;
  }
  const btn = $('blockSubmitBtn');
  btn.disabled = true;
  btn.textContent = 'Saving…';
  try {
    const res = await api('/api/bookings', {
      method: 'POST',
      body: JSON.stringify({
        date: state.selectedDate,
        time: state.blockSelectedTime,
        name: '', phone: '', email: '',
        notes: $('blockNotes').value.trim(),
        blocked: true,
        duration: Number($('blockDuration').value),
      }),
    });
    const b = res.booking;
    ok.textContent = `Blocked ${b.endMinutes - b.startMinutes} min on ${b.date} at ${b.time} — no customer, no confirmation sent.`;
    ok.classList.remove('hidden');
    state.blockSelectedTime = null;
    state.bookings = await api('/api/bookings');
    renderCalendar();
    renderDayDetail();
    loadBlockSlots();
  } catch (e) {
    err.textContent = e.message;
    err.classList.remove('hidden');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Block this time';
  }
}

// ---------------------------------------------------------------------------
// Slot grid (shared by the Add and Edit forms): clickable time buttons,
// the chosen one highlighted. onSelect receives the picked time string.
// ---------------------------------------------------------------------------
function renderSlotGrid(container, times, selected, onSelect) {
  container.innerHTML = '';
  times.forEach((t) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'slot' + (t === selected ? ' selected' : '');
    b.textContent = t;
    b.onclick = () => onSelect(t);
    container.appendChild(b);
  });
}

// ---------------------------------------------------------------------------
// Add booking
// ---------------------------------------------------------------------------
function hideAddForm() {
  $('addBookingForm').classList.add('hidden');
  $('addSuccess').classList.add('hidden');
  $('addError').classList.add('hidden');
  const w = $('addNameWarn');
  if (w) { w.classList.add('hidden'); w.textContent = ''; }
  $('addBookingBtn').classList.remove('hidden');
  hideEditForm();
}

// Quick block lengths under the duration box: one tap fills the box
// (typing a custom length still works), and the matching button stays
// highlighted so the chosen length is obvious.
function syncDurationQuickButtons(inputId) {
  const value = String($(inputId).value);
  document.querySelectorAll(`.duration-quick-btn[data-duration-target="${inputId}"]`).forEach((btn) => {
    const selected = btn.dataset.duration === value;
    btn.classList.toggle('selected', selected);
    btn.setAttribute('aria-pressed', selected ? 'true' : 'false');
  });
}

async function loadAddSlots() {
  const hint = $('addTimeHint');
  const grid = $('addSlotGrid');
  grid.innerHTML = '';
  hint.textContent = 'Loading times…';
  try {
    const qs = `serviceId=${encodeURIComponent($('addService').value)}${addonQuery(state.addAddons)}`;
    const data = await api(`/api/slots?date=${encodeURIComponent(state.selectedDate)}&${qs}&ownerGrid=1`);
    if (data.closed || data.slots.length === 0) {
      hint.textContent = data.message || 'No times available on that day.';
      state.addSelectedTime = null;
      return;
    }
    hint.textContent = '';
    const times = data.slots.map((s) => s.time);
    if (!times.includes(state.addSelectedTime)) state.addSelectedTime = null;
    const pick = (t) => {
      state.addSelectedTime = t;
      renderSlotGrid(grid, times, state.addSelectedTime, pick);
    };
    renderSlotGrid(grid, times, state.addSelectedTime, pick);
  } catch (e) {
    hint.textContent = e.message;
  }
}

function showAddForm() {
  hideEditForm();
  hideBlockPanel();
  $('addDateLabel').textContent = formatDay(state.selectedDate);
  $('addName').value = '';
  $('addPhone').value = '';
  $('addEmail').value = '';
  $('addNotes').value = '';
  state.addSelectedTime = null;
  state.addAddons = [];
  renderAddonOptions('add');
  $('addBookingForm').classList.remove('hidden');
  $('addSuccess').classList.add('hidden');
  const w = $('addNameWarn');
  if (w) { w.classList.add('hidden'); w.textContent = ''; }
  $('addError').classList.add('hidden');
  loadAddSlots();
  $('addBookingForm').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

async function submitAddBooking(ev) {
  ev.preventDefault();
  const err = $('addError');
  const ok = $('addSuccess');
  err.classList.add('hidden');
  ok.classList.add('hidden');
  if (!state.addSelectedTime) {
    err.textContent = 'Please pick a time slot.';
    err.classList.remove('hidden');
    return;
  }
  const btn = $('addSubmitBtn');
  btn.disabled = true;
  btn.textContent = 'Saving…';
  try {
    const email = $('addEmail').value.trim();
    const body = {
      date: state.selectedDate,
      time: state.addSelectedTime,
      name: $('addName').value.trim(),
      phone: $('addPhone').value.trim(),
      // Email is required by the booking API; when the owner leaves it
      // blank we store a placeholder so no confirmation is attempted.
      email: email || 'no-email@pxcutzz.local',
      notes: $('addNotes').value.trim(),
      serviceId: $('addService').value,
      addons: state.addAddons,
    };
    const res = await api('/api/bookings', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    const b = res.booking;
    ok.textContent = `Booked: ${b.name} — ${b.serviceName} on ${b.date} at ${b.time}.` + (res.smsSent ? ' Confirmation text sent.' : ' (Confirmation text could not be sent — the client will still get the 3-hour reminder.)');
    ok.classList.remove('hidden');
    $('addName').value = '';
    $('addPhone').value = '';
    $('addEmail').value = '';
    $('addNotes').value = '';
    state.addSelectedTime = null;
    state.addAddons = [];
    renderAddonOptions('add');
    const bookings = await api('/api/bookings');
    state.bookings = bookings;
    renderCalendar();
    renderDayDetail();
    loadAddSlots();
  } catch (e) {
    err.textContent = e.message;
    err.classList.remove('hidden');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Save booking';
  }
}

// ---------------------------------------------------------------------------
// Edit booking
// ---------------------------------------------------------------------------
function hideEditForm() {
  $('editBookingForm').classList.add('hidden');
  $('editSuccess').classList.add('hidden');
  $('editError').classList.add('hidden');
  const w = $('editNameWarn');
  if (w) { w.classList.add('hidden'); w.textContent = ''; }
}

async function loadEditSlots() {
  const id = $('editId').value;
  const original = state.bookings.find((b) => String(b.id) === String(id));
  const blocked = !!(original && original.blocked);
  const date = $('editDate').value;
  const hint = $('editTimeHint');
  const grid = $('editSlotGrid');
  grid.innerHTML = '';
  hint.textContent = 'Loading times…';
  try {
    // A blocked row's grid is built for its duration, not a service's.
    const qs = blocked
      ? `duration=${encodeURIComponent($('editDuration').value)}`
      : `serviceId=${encodeURIComponent($('editService').value)}${addonQuery(state.editAddons)}`;
    // Exclude the booking being edited — its own time is free to
    // re-pick (the owner is moving it), so the grid must not treat it
    // as taken. This matters most when the service changes: without it
    // the old booking blocks every new-duration start that overlaps it.
    const data = await api(`/api/slots?date=${encodeURIComponent(date)}&${qs}&excludeId=${encodeURIComponent(id)}&ownerGrid=1`);
    hint.textContent = (data.closed || data.slots.length === 0) ? (data.message || 'No times available on that day.') : '';
    const times = data.slots.map((s) => s.time);
    // Safety net: keep the booking's current time selectable when the
    // date and service are unchanged (the excludeId above already
    // covers it in most cases) — but never when that time is already
    // past (past slots are never shown).
    const sameAddons = JSON.stringify(ADDON_SERVICE_IDS.filter((id) => (original?.addons || []).includes(id)))
      === JSON.stringify(state.editAddons);
    if (original && original.date === date
      && (blocked || (original.serviceId === $('editService').value && sameAddons))
      && !times.includes(original.time) && !isPastSlot(date, original.time)) {
      times.unshift(original.time);
    }
    if (!times.includes(state.editSelectedTime)) state.editSelectedTime = null;
    const pick = (t) => {
      state.editSelectedTime = t;
      renderSlotGrid(grid, times, state.editSelectedTime, pick);
    };
    renderSlotGrid(grid, times, state.editSelectedTime, pick);
  } catch (e) {
    hint.textContent = e.message;
  }
}

function showEditForm(b) {
  hideAddForm();
  $('editId').value = b.id;
  $('editNameLabel').textContent = b.blocked ? 'Blocked time' : b.name;
  // A blocked slot has a duration, not a service — show the duration
  // field (with the length it already has) and hide the service picker.
  const blocked = !!b.blocked;
  state.editBlocked = blocked;
  $('editServiceRow').classList.toggle('hidden', blocked);
  $('editAddonRow').classList.toggle('hidden', blocked);
  $('editDurationRow').classList.toggle('hidden', !blocked);
  if (blocked) $('editDuration').value = (b.endMinutes ?? 0) - (b.startMinutes ?? 0) || 30;
  else {
    $('editService').value = b.serviceId;
    // Preserve the stored extras exactly when the form opens.
    state.editAddons = Array.isArray(b.addons) ? [...b.addons] : [];
    renderAddonOptions('edit');
  }
  syncDurationQuickButtons('editDuration');
  $('editDate').value = b.date;
  $('editName').value = b.name;
  $('editPhone').value = b.phone;
  // Owner-added bookings without an email store a placeholder; show it
  // as blank and restore the placeholder on save if still blank.
  $('editEmail').value = b.email === 'no-email@pxcutzz.local' ? '' : b.email;
  $('editNotes').value = b.notes || '';
  // A blocked slot has no customer — grey the customer fields out.
  $('editBlockedNote').classList.toggle('hidden', !b.blocked);
  [$('editName'), $('editPhone'), $('editEmail')].forEach((el) => { el.disabled = !!b.blocked; });
  $('editName').required = !b.blocked;
  $('editPhone').required = !b.blocked;
  state.editSelectedTime = b.time;
  $('editBookingForm').classList.remove('hidden');
  $('editSuccess').classList.add('hidden');
  $('editError').classList.add('hidden');
  // Same-name check on the pre-filled details (warns if another client
  // shares this name under a different number).
  showSameNameWarning($('editNameWarn'), $('editName').value, $('editPhone').value);
  loadEditSlots();
  $('editBookingForm').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

async function submitEditBooking(ev) {
  ev.preventDefault();
  const err = $('editError');
  const ok = $('editSuccess');
  err.classList.add('hidden');
  ok.classList.add('hidden');
  if (!state.editSelectedTime) {
    err.textContent = 'Please pick a time slot.';
    err.classList.remove('hidden');
    return;
  }
  const btn = $('editSubmitBtn');
  btn.disabled = true;
  btn.textContent = 'Saving…';
  try {
    const body = {
      date: $('editDate').value,
      time: state.editSelectedTime,
      name: $('editName').value.trim(),
      phone: $('editPhone').value.trim(),
      email: $('editEmail').value.trim() || 'no-email@pxcutzz.local',
      notes: $('editNotes').value.trim(),
    };
    // A blocked row keeps its duration, not a service.
    if (state.editBlocked) body.duration = Number($('editDuration').value);
    else { body.serviceId = $('editService').value; body.addons = state.editAddons; }
    const updated = await api(`/api/bookings/${$('editId').value}`, {
      method: 'PUT',
      body: JSON.stringify(body),
    });
    state.bookings = await api('/api/bookings');
    // If the booking moved to another day, jump the view to that day.
    state.selectedDate = updated.date;
    const [y, m] = updated.date.split('-').map(Number);
    state.viewYear = y;
    state.viewMonth = m - 1;
    hideEditForm();
    renderCalendar();
    renderDayDetail();
  } catch (e) {
    err.textContent = e.message;
    err.classList.remove('hidden');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Save changes';
  }
}

// ---------------------------------------------------------------------------
// Init
// ---------------------------------------------------------------------------
const def = defaultDashboardDate();
const [cy, cm] = def.split('-').map(Number);
state.viewYear = cy;
state.viewMonth = cm - 1;
state.selectedDate = def;

$('prevMonthBtn').onclick = () => changeMonth(-1);
$('nextMonthBtn').onclick = () => changeMonth(1);
$('blockBtn').onclick = showBlockPanel;
$('blockTimeOption').onclick = showBlockTimeForm;
$('blockWholeDayOption').onclick = toggleBlockDay;
$('cancelBlockBtn').onclick = hideBlockPanel;
$('blockTimeForm').addEventListener('submit', submitBlockTime);
$('blockDuration').addEventListener('input', () => syncDurationQuickButtons('blockDuration'));
$('blockDuration').addEventListener('change', () => { syncDurationQuickButtons('blockDuration'); loadBlockSlots(); });
$('addBookingBtn').onclick = showAddForm;
$('addManualBtn').onclick = addManualEntry;
$('cancelAddBtn').onclick = hideAddForm;
$('addBookingForm').addEventListener('submit', submitAddBooking);
$('addService').addEventListener('change', () => { renderAddonOptions('add'); loadAddSlots(); });
document.querySelectorAll('.duration-quick-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const inputId = btn.dataset.durationTarget;
    $(inputId).value = btn.dataset.duration;
    syncDurationQuickButtons(inputId);
    if (inputId === 'blockDuration') loadBlockSlots();
    else loadEditSlots();
  });
});
$('cancelEditBtn').onclick = hideEditForm;
$('editBookingForm').addEventListener('submit', submitEditBooking);
$('editService').addEventListener('change', () => { renderAddonOptions('edit'); loadEditSlots(); });
$('editDuration').addEventListener('input', () => syncDurationQuickButtons('editDuration'));
$('editDuration').addEventListener('change', () => { syncDurationQuickButtons('editDuration'); loadEditSlots(); });
$('editDate').addEventListener('change', loadEditSlots);
$('dashUnlockBtn').onclick = unlockDashboard;
$('dashTokenInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') unlockDashboard(); });
// Same-name warning: as the owner types a name or number in any form,
// show the numbers of existing clients with that name (if different).
const warnAdd = () => showSameNameWarning($('addNameWarn'), $('addName').value, $('addPhone').value);
const warnEdit = () => showSameNameWarning($('editNameWarn'), $('editName').value, $('editPhone').value);
const warnMember = () => showSameNameWarning($('addMemberNameWarn'), $('addMemberName').value, $('addMemberPhone').value);
$('addName').addEventListener('input', warnAdd);
$('addPhone').addEventListener('input', () => { autofillAddClient(); warnAdd(); });
$('editName').addEventListener('input', warnEdit);
$('editPhone').addEventListener('input', warnEdit);
$('addMemberName').addEventListener('input', warnMember);
$('addMemberPhone').addEventListener('input', warnMember);

loadAll();
setInterval(autoRefreshTick, AUTO_REFRESH_MS);
