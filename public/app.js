/* PXCUTZZ booking frontend — vanilla JS, no build step. */
const $ = (id) => document.getElementById(id);
const state = { services: [], service: null, addons: [], date: null, slot: null, adminToken: localStorage.getItem('pxcutzz_admin_token') || '' };
const CLIENT_DETAILS_KEY = 'pxcutzz_client_details';

function showError(msg) {
  const el = $('stepError');
  if (!msg) { el.classList.add('hidden'); el.textContent = ''; return; }
  el.textContent = msg; el.classList.remove('hidden');
}

function setStep(n) {
  ['stepService', 'stepDay', 'stepTime', 'stepDetails', 'stepDone'].forEach((id, i) => {
    $(id).classList.toggle('hidden', i !== n - 1);
  });
  document.querySelectorAll('#steps li').forEach((li) => {
    const s = Number(li.dataset.step);
    li.classList.toggle('active', s === n);
    li.classList.toggle('done', s < n);
  });
  showError('');
  window.scrollTo({ top: $('book').offsetTop - 70, behavior: 'smooth' });
  if (n === 4) updateJoinVisibility();
}

// Hide the "Join membership" option for clients who are already
// members: when the phone number is typed, check it (only a yes/no
// answer comes back — no member details) and hide the option when the
// number belongs to someone with an active, unfinished membership.
// A finished or expired member still sees the option, so they can
// join the next membership.
let memberCheckTimer = null;
let lastCheckedPhone = '';
async function updateJoinVisibility() { return; // membership hidden 2027-01-01 owner request
  const row = $('joinMembershipRow');
  const note = $('joinMembershipNote');
  if (!row || !note) return;
  const phone = $('phoneInput').value.replace(/\D/g, '');
  if (phone.length < 10) {
    // Not a full number yet — show the option again.
    lastCheckedPhone = '';
    row.classList.remove('hidden');
    note.classList.remove('hidden');
    return;
  }
  if (phone === lastCheckedPhone) return;
  lastCheckedPhone = phone;
  try {
    const data = await api(`/api/members/check?phone=${encodeURIComponent(phone)}`);
    const isMember = !!data.isMember;
    if (isMember) $('joinMembershipInput').checked = false;
    row.classList.toggle('hidden', isMember);
    note.classList.toggle('hidden', isMember);
  } catch (_) { /* check failed — leave the option visible */ }
}

// Remember a client's details on their own phone/browser after a
// successful website booking, so their name, phone and email are
// already filled in next time. This stays in local browser storage:
// the public site never asks the server for another client's details
// by phone number, so nobody can uncover private info by guessing a
// number. The fields remain editable if anything changes.
function rememberClientDetails(details) {
  try {
    localStorage.setItem(CLIENT_DETAILS_KEY, JSON.stringify({
      name: details.name || '',
      phone: details.phone || '',
      email: details.email || '',
    }));
  } catch (_) { /* private mode / storage unavailable — booking still works */ }
}

function restoreClientDetails() {
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(CLIENT_DETAILS_KEY) || 'null'); } catch (_) { return; }
  if (!saved || typeof saved !== 'object') return;
  [['nameInput', saved.name], ['phoneInput', saved.phone], ['emailInput', saved.email]].forEach(([id, value]) => {
    if (typeof value === 'string') $(id).value = value;
  });
  // Force the membership yes/no check to run again for the restored
  // number when the details step opens.
  lastCheckedPhone = '';
}

async function api(path, opts = {}) {
  const res = await fetch(path, { headers: { 'Content-Type': 'application/json', ...(state.adminToken ? { 'x-admin-token': state.adminToken } : {}) }, ...opts });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

async function loadServices() {
  state.services = await api('/api/services');
  const grid = $('serviceGrid');
  grid.innerHTML = '';
  const sel = $('serviceSelect');
  sel.innerHTML = '';
  state.services.forEach((s) => {
    const card = document.createElement('div');
    card.className = 'service-card';
    card.innerHTML = `<h3></h3><div class="price"></div><button class="btn">Book this</button>`;
    card.querySelector('h3').textContent = s.name;
    card.querySelector('.price').textContent = s.priceLabel;
    card.querySelector('button').onclick = () => { selectService(s.id); setStep(2); };
    grid.appendChild(card);

    const opt = document.createElement('option');
    opt.value = s.id;
    opt.textContent = `${s.name} — ${s.priceLabel}`;
    sel.appendChild(opt);
  });
  selectService(state.services[0]?.id);
}

// Optional D Tan / Scrub / Men's Facial Treatments extras (owner's
// 2026-12-11 decisions). They sit on the day step, before "See
// times", so a client who jumps here from a service card's "Book
// this" still sees them. Any combination may be ticked; an extra
// that is already the main service is hidden.
// Prices and the total are shown, durations never are.
const ADDON_SERVICE_IDS = ['d-tan', 'scrub', 'mens-facial', 'hair-perms'];
function addonServices() {
  return state.addons.map((id) => state.services.find((s) => s.id === id)).filter(Boolean);
}
function combinedName() {
  return [state.service.name, ...addonServices().map((s) => s.name)].join(' + ');
}
function combinedPriceLabel() {
  const extras = addonServices();
  const total = state.service.price + extras.reduce((sum, s) => sum + s.price, 0);
  return [state.service, ...extras].some((s) => String(s.priceLabel || '').startsWith('from ')) ? `from $${total}` : `$${total}`;
}
function addonPriceLabel(extra) {
  return String(extra.priceLabel || '').startsWith('from ') ? `from +$${extra.price}` : `+${extra.priceLabel}`;
}
function renderAddons() {
  const box = $('addonOptions');
  if (!box || !state.service) return;
  state.addons = ADDON_SERVICE_IDS.filter((id) => state.addons.includes(id) && id !== state.service.id);
  box.innerHTML = '';
  ADDON_SERVICE_IDS.filter((id) => id !== state.service.id).forEach((id) => {
    const extra = state.services.find((s) => s.id === id);
    if (!extra) return;
    const label = document.createElement('label');
    label.className = 'addon-check';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.value = id;
    input.checked = state.addons.includes(id);
    input.addEventListener('change', () => {
      state.addons = ADDON_SERVICE_IDS.filter((x) =>
        x !== state.service.id && (x === id ? input.checked : state.addons.includes(x)));
      $('addonTotal').textContent = `${combinedName()} — Total ${combinedPriceLabel()}`;
    });
    label.appendChild(input);
    label.appendChild(document.createTextNode(`Add ${extra.name} — ${addonPriceLabel(extra)}`));
    box.appendChild(label);
  });
  $('addonTotal').textContent = `${combinedName()} — Total ${combinedPriceLabel()}`;
}

function selectService(id) {
  state.service = state.services.find((s) => s.id === id) || null;
  if (state.service) {
    $('serviceSelect').value = state.service.id;
    $('serviceHint').textContent = state.service.priceOnRequest
      ? 'Price on request — the salon will confirm the price with you.'
      : `${state.service.name}: ${state.service.priceLabel}.`;
    renderAddons();
  }
}

function vancouverToday() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Vancouver', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

// Minutes since midnight right now in salon time (America/Vancouver).
function vancouverNowMinutes() {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Vancouver', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date());
  const h = Number(parts.find((p) => p.type === 'hour').value);
  const m = Number(parts.find((p) => p.type === 'minute').value);
  return h * 60 + m;
}

function addDaysStr(dateStr, n) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + n);
  return dt.toISOString().slice(0, 10);
}

function isTuesday(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay() === 2;
}

// Advance a YYYY-MM-DD date until it is not a Tuesday (closed day).
// The native date picker cannot disable individual weekdays, so a
// picked Tuesday is moved to the next open day instead.
function nextOpenDate(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  while (dt.getUTCDay() === 2) dt.setUTCDate(dt.getUTCDate() + 1);
  return dt.toISOString().slice(0, 10);
}

function setupDateInput() {
  const input = $('dateInput');
  input.min = vancouverToday();
  const max = new Date(); max.setDate(max.getDate() + 60);
  input.max = max.toISOString().slice(0, 10);
  // After 9:30 PM salon time the day is over (the last appointment
  // ends at 9 PM), so default to tomorrow instead of a day with no
  // times left. nextOpenDate then skips Tuesday if tomorrow is one.
  const base = vancouverNowMinutes() >= 21 * 60 + 30 ? addDaysStr(vancouverToday(), 1) : vancouverToday();
  input.value = nextOpenDate(base);
}

async function loadSlots() {
  const date = $('dateInput').value;
  if (!date) { showError('Please pick a day.'); return; }
  state.date = date;
  $('slotSummary').textContent = `${combinedName()} · Total ${combinedPriceLabel()} · ${date}`;
  const list = $('slotList');
  list.innerHTML = '<p class="muted">Loading times…</p>';
  setStep(3);
  try {
    const addonQs = state.addons.length ? `&addons=${encodeURIComponent(state.addons.join(','))}` : '';
    const data = await api(`/api/slots?date=${encodeURIComponent(date)}&serviceId=${encodeURIComponent(state.service.id)}${addonQs}`);
    list.innerHTML = '';
    if (data.closed || data.slots.length === 0) {
      list.innerHTML = `<p>${data.message || 'No times available on that day. Please pick another day.'}</p>`;
      return;
    }
    data.slots.forEach((s) => {
      const b = document.createElement('button');
      b.className = 'slot';
      b.textContent = s.time;
      b.onclick = () => { state.slot = s; $('detailsSummary').textContent = `${combinedName()} · Total ${combinedPriceLabel()} · ${date} · ${s.time}`; setStep(4); };
      list.appendChild(b);
    });
  } catch (e) {
    list.innerHTML = '';
    showError(e.message);
  }
}

async function submitBooking(ev) {
  ev.preventDefault();
  const btn = $('submitBtn');
  btn.disabled = true; btn.textContent = 'Booking…';
  try {
    const details = {
      name: $('nameInput').value.trim(),
      phone: $('phoneInput').value.trim(),
      email: $('emailInput').value.trim(),
    };
    const res = await api('/api/bookings', {
      method: 'POST',
      body: JSON.stringify({
        serviceId: state.service.id,
        addons: state.addons,
        date: state.date,
        time: state.slot.time,
        ...details,
        joinMembership: $('joinMembershipInput').checked,
      }),
    });
    rememberClientDetails(details);
    const b = res.booking;
    $('confirmationText').textContent =
      `${b.name}, your ${b.serviceName}${b.priceLabel ? ` (${b.priceLabel})` : ''} is booked for ${b.date} at ${b.time} at PXCUTZZ, 9385 120 St, Unit 102, Surrey, BC.`;
    $('emailNote').textContent = res.emailNote || '';
    $('emailNote').classList.toggle('hidden', !res.emailNote);
    $('membershipNote').textContent = res.membershipJoined
      ? `You're now a PXCUTZZ member — we'll email you every 9 days to remind you to book your next haircut.`
      : '';
    $('membershipNote').classList.toggle('hidden', !res.membershipJoined);
    setStep(5);
  } catch (e) {
    showError(e.message);
  } finally {
    btn.disabled = false; btn.textContent = 'Confirm booking';
  }
}

$('serviceSelect').addEventListener('change', (e) => selectService(e.target.value));
$('toDayBtn').onclick = () => { if (!state.service) { showError('Please choose a service.'); return; } setupDateInput(); setStep(2); };
$('backToServiceBtn').onclick = () => setStep(1);
$('toTimeBtn').onclick = loadSlots;
$('backToDayBtn').onclick = () => setStep(2);
$('backToTimeBtn').onclick = () => setStep(3);
$('bookingForm').addEventListener('submit', submitBooking);
$('bookAnotherBtn').onclick = () => { $('bookingForm').reset(); restoreClientDetails(); state.addons = []; renderAddons(); setStep(1); };
$('dateInput').addEventListener('change', () => {
  const input = $('dateInput');
  // Tuesdays are closed: the native date picker cannot grey them
  // out, so a picked Tuesday is silently moved to the next open day
  // — no message is shown (the owner does not want one).
  if (input.value && isTuesday(input.value)) input.value = nextOpenDate(input.value);
  if (!$('stepTime').classList.contains('hidden')) loadSlots();
});
$('phoneInput').addEventListener('input', () => {
  clearTimeout(memberCheckTimer);
  memberCheckTimer = setTimeout(updateJoinVisibility, 500);
});
// Save details as they type too (owner, 2026-12-17): whoever fills
// the form once should never have to fill it again on this phone,
// even if they leave before finishing the booking.
['nameInput', 'phoneInput', 'emailInput'].forEach((id) => {
  $(id).addEventListener('input', () => {
    rememberClientDetails({
      name: $('nameInput').value.trim(),
      phone: $('phoneInput').value.trim(),
      email: $('emailInput').value.trim(),
    });
  });
});

// Email typo suggestion (owner, 2026-12-17): common mistyped
// domains get a one-tap "Did you mean ...?" line under the email
// field. It never blocks booking and never shows for a correct
// address.
const EMAIL_DOMAIN_FIXES = {
  'gmail.co': 'gmail.com', 'gnail.com': 'gmail.com', 'gmai.com': 'gmail.com',
  'gmail.con': 'gmail.com', 'gamil.com': 'gmail.com', 'gmial.com': 'gmail.com',
  'gmail.cm': 'gmail.com', 'gmail.om': 'gmail.com', 'gmaill.com': 'gmail.com',
  'yahoo.co': 'yahoo.com', 'yaho.com': 'yahoo.com', 'yahoo.con': 'yahoo.com',
  'hotmail.co': 'hotmail.com', 'hotmial.com': 'hotmail.com', 'hotmail.con': 'hotmail.com',
  'outlook.co': 'outlook.com', 'outlok.com': 'outlook.com', 'icloud.co': 'icloud.com',
  'iclod.com': 'icloud.com',
};
function updateEmailTypoHint() {
  const hint = $('emailTypoHint');
  const value = $('emailInput').value.trim();
  const at = value.lastIndexOf('@');
  const fix = at > 0 ? EMAIL_DOMAIN_FIXES[value.slice(at + 1).toLowerCase()] : null;
  if (!fix) { hint.classList.add('hidden'); hint.innerHTML = ''; return; }
  const suggested = `${value.slice(0, at)}@${fix}`;
  hint.innerHTML = 'Did you mean <button type="button" class="email-typo-fix"></button>?';
  const btn = hint.querySelector('.email-typo-fix');
  btn.textContent = suggested;
  btn.onclick = () => {
    $('emailInput').value = suggested;
    $('emailInput').dispatchEvent(new Event('input'));
    updateEmailTypoHint();
  };
  hint.classList.remove('hidden');
}
$('emailInput').addEventListener('input', updateEmailTypoHint);
$('emailInput').addEventListener('blur', updateEmailTypoHint);

restoreClientDetails();
updateEmailTypoHint();
loadServices();
