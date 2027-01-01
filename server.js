/**
 * PXCUTZZ — online booking website
 * Men's salon / barbershop, Surrey, BC, Canada.
 *
 * Single Node.js (Express) app, no build step.
 * Storage: Turso (hosted libSQL) when TURSO_DATABASE_URL and
 * TURSO_AUTH_TOKEN are set — bookings then survive redeploys/restarts.
 * Otherwise a local SQLite file (better-sqlite3) in DATA_DIR, with a
 * JSON-file fallback if the native module cannot load. NOTE: on Render's
 * free tier the local disk is ephemeral — bookings are lost on
 * redeploy/restart. See README.md for the persistent-storage options.
 *
 * Email: Resend API when RESEND_API_KEY is set (sends from
 * bookings@pxcutzz.com once the domain is verified in Resend), else
 * nodemailer over Gmail SMTP when GMAIL_USER and GMAIL_APP_PASSWORD
 * are set. Bookings always save even if email is not configured; the
 * API reports emailSent: false in that case.
 *
 * SMS: Twilio, only when TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN and
 * TWILIO_PHONE_NUMBER are all set. 3-hour appointment reminders and
 * membership texts are sent fire-and-forget — a booking never
 * fails because SMS is unconfigured or a send fails. Booking
 * confirmation texts were removed 2026-11-16 at the owner's request.
 * The API reports smsConfigured in /api/health.
 */

const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------
const PORT = process.env.PORT || 3000;
const TZ = 'America/Vancouver';
const SALON_NAME = 'PXCUTZZ';
const SALON_EMAIL = process.env.SALON_EMAIL || 'pxcutzz@gmail.com';
const SALON_PHONE = '+1 672-588-2101';
const SALON_ADDRESS = '9385 120 St, Unit 102, Surrey, BC, Canada';
const OPEN_MINUTES = 9 * 60; // 9:00 AM
const CLOSE_MINUTES = 21 * 60; // 9:00 PM
const CLOSED_WEEKDAY = 2; // Tuesday (0=Sunday)
// Daily lunch break, every open day (added 2026-11-16 at the owner's
// request): no booking may overlap 2:00–2:30 PM. A service may end
// exactly at 2:00 PM or start exactly at 2:30 PM.
const LUNCH_START_MINUTES = 14 * 60; // 2:00 PM
const LUNCH_END_MINUTES = 14 * 60 + 30; // 2:30 PM
function overlapsLunch(startMinutes, endMinutes) {
  return startMinutes < LUNCH_END_MINUTES && endMinutes > LUNCH_START_MINUTES;
}
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || ''; // if set, Manage view needs it
// Separate secret for the scheduled reminder jobs only (2026-12-15):
// they must never need the dashboard admin token. Reminder endpoints
// accept this secret (x-reminder-secret header) or the admin token.
const REMINDER_SECRET = process.env.REMINDER_SECRET || '';
// Owner's phone for booking alerts and the SMS test endpoint.
const OWNER_PHONE = process.env.OWNER_PHONE || '+16725882101';

// Services — prices/durations exactly as provided by the owner.
// Durations marked "placeholder: true" were not given by the owner and
// were set to 30 minutes. Do not present them as owner-confirmed.
const SERVICES = [
  { id: 'skin-fade-haircut', name: 'Skin Fade (Haircut)', price: 25, priceLabel: '$25', duration: 30 },
  { id: 'haircut-beard', name: 'Haircut & Beard', price: 45, priceLabel: '$45', duration: 45 },
  { id: 'hair-perms', name: 'Hair Perms', price: 120, priceLabel: '$120', duration: 60 },
  { id: 'mens-facial', name: "Men's Facial Treatments", price: 50, priceLabel: 'from $50', duration: 45 },
  { id: 'beard-trimming-styling', name: 'Beard Trimming and Lineup', price: 20, priceLabel: '$20', duration: 30, placeholderDuration: true },
  { id: 'beard-trim-waxing', name: 'Beard Trim and Waxing', price: 25, priceLabel: '$25', duration: 30 },
  { id: 'beard-lineup', name: 'Beard Lineup (Straight Razor)', price: 10, priceLabel: '$10', duration: 15 },
  { id: 'd-tan', name: 'D Tan', price: 15, priceLabel: '$15', duration: 15, placeholderDuration: true },
  { id: 'scrub', name: 'Scrub', price: 25, priceLabel: '$25', duration: 15, placeholderDuration: true },
];

// Optional D Tan / Scrub / Men's Facial Treatments extras (owner's
// 2026-12-11 decisions): many clients want D Tan with their Haircut &
// Beard and used to have to go back and make a second booking. They
// can now tick any combination of the three extras while booking,
// and everything becomes ONE appointment and one row. Men's Facial
// Treatments is 45 minutes going forward (was 30); existing bookings
// keep their stored end time.
// The main serviceId is deliberately preserved — a Haircut & Beard +
// D Tan booking is still serviceId "haircut-beard", so membership
// counting sees exactly one membership haircut. Extra IDs are stored
// separately in bookings.addons, and the stored service name is the
// full combo so the dashboard and texts never hide an extra.
const ADDON_SERVICE_IDS = ['d-tan', 'scrub', 'mens-facial', 'hair-perms'];

// Stored add-ons may be an array (JSON fallback), a JSON string
// (SQLite/Turso), or missing entirely on legacy bookings.
function parseStoredAddons(value) {
  let ids = value;
  if (typeof ids === 'string') {
    try { ids = JSON.parse(ids); } catch (_) { ids = ids.split(','); }
  }
  if (!Array.isArray(ids)) return [];
  return ADDON_SERVICE_IDS.filter((id) => ids.includes(id));
}

// Validate client/dashboard input. Accepts an array in JSON bodies or
// a comma-separated/repeated query value for slots. Returns canonical
// IDs (D Tan, Scrub, then Men's Facial Treatments), or null for
// anything invalid: an unknown extra, a duplicate, more than three,
// or the main service again.
function validateAddons(input, mainServiceId) {
  if (input === undefined || input === null || input === '') return [];
  let ids = input;
  if (typeof ids === 'string') ids = ids.split(',').map((s) => s.trim()).filter(Boolean);
  if (!Array.isArray(ids) || ids.length > ADDON_SERVICE_IDS.length) return null;
  if (ids.some((id) => typeof id !== 'string' || !ADDON_SERVICE_IDS.includes(id) || id === mainServiceId)) return null;
  if (new Set(ids).size !== ids.length) return null;
  return ADDON_SERVICE_IDS.filter((id) => ids.includes(id));
}

function hasAddonInput(input) {
  if (input === undefined || input === null || input === '') return false;
  if (Array.isArray(input)) return input.length > 0;
  return String(input).trim() !== '';
}

// One effective service for a main service plus extras: combo name,
// total duration and total price. If the main service OR any extra
// has a "from" price, the total stays a "from" total (Men's Facial +
// D Tan is "from $65" and Haircut & Beard + Men's Facial Treatments
// is "from $95", never fixed amounts).
// gridDuration keeps the MAIN service's grid step where the old grid
// applies, so D Tan + Scrub still starts every 15 minutes and the
// dashboard keeps its own-duration flexibility.
function combinedService(main, addonIds = []) {
  const extras = addonIds.map((id) => SERVICES.find((s) => s.id === id)).filter(Boolean);
  const price = main.price + extras.reduce((sum, s) => sum + s.price, 0);
  return {
    ...main,
    name: [main.name, ...extras.map((s) => s.name)].join(' + '),
    price,
    priceLabel: [main, ...extras].some((s) => String(s.priceLabel || '').startsWith('from ')) ? `from $${price}` : `$${price}`,
    duration: main.duration + extras.reduce((sum, s) => sum + s.duration, 0),
    gridDuration: main.duration,
    addons: extras.map((s) => s.id),
  };
}

// Display service for a stored booking, rebuilding the combo and its
// total price from the durable add-on IDs. Legacy bookings and old
// service IDs keep their stored name.
function bookingServiceDisplay(booking) {
  const main = SERVICES.find((s) => s.id === booking.serviceId);
  if (!main) {
    return {
      id: booking.serviceId, name: booking.serviceName, priceLabel: '',
      duration: (booking.endMinutes ?? 0) - (booking.startMinutes ?? 0), addons: [],
    };
  }
  const addons = parseStoredAddons(booking.addons).filter((id) => id !== main.id);
  return combinedService(main, addons);
}

// Dashboard-only actual payments (owner's 2026-12-11 request). He
// fills one blank beside each appointment as money comes in and picks
// the payment type: Till was paid on the machine and only 95% of it
// counts (47.5 Till adds exactly 45.125, not 47.5). The entered text is kept for the dashboard, and
// the amount is also stored as integer cents plus a Till flag, so
// totals never depend on binary floating-point or per-payment cent
// rounding. A dropdown records how it was paid, in his exact order:
// Till, Cash, Koho, Scotia, Interac, Pending. Interac also has an
// editable name, kept if he switches away and back; the name never
// affects money. Pending is only a memory reminder: its amount still
// counts in the day total. Typed "Till" in the amount remains a
// safeguard, but Till by amount and/or dropdown means one 5%
// deduction, never two. Payment fields are deliberately absent from
// publicBooking() below; only adminBooking() may expose them.
const MAX_PAYMENT_CENTS = 10000 * 100;
// Owner-edited Day total: he enters the final total he wants (for
// example after subtracting a product's actual cost from a day that
// includes a product sale). Only the difference from the calculated
// appointment-payment total is stored, in integer ten-thousandths of
// a dollar, so later payment changes keep the same adjustment.
// Dashboard/admin only; never part of any public response.
const MAX_DAY_PAYMENT_ADJUSTMENT_UNITS = 100000 * 10000;
function parseDayPaymentAdjustmentUnits(input) {
  return Number.isInteger(input) && Math.abs(input) <= MAX_DAY_PAYMENT_ADJUSTMENT_UNITS
    ? input : null;
}
function parsePaymentInput(input) {
  if (typeof input !== 'string') return null;
  const text = input.trim().replace(/\s+/g, ' ');
  if (!text) return { paymentText: '', paymentCents: null, paymentTill: false };
  const m = /^\$?\s*(\d+)(?:\.(\d{1,2}))?\s*(till)?$/i.exec(text);
  if (!m) return null;
  const cents = Number(m[1]) * 100 + Number(String(m[2] || '').padEnd(2, '0') || 0);
  if (!Number.isSafeInteger(cents) || cents < 0 || cents > MAX_PAYMENT_CENTS) return null;
  return { paymentText: text, paymentCents: cents, paymentTill: !!m[3] };
}
const PAYMENT_METHODS = ['Till', 'Cash', 'Koho', 'Scotia', 'Interac', 'Pending'];
function parsePaymentMethod(input) {
  if (typeof input !== 'string') return null;
  const method = input.trim();
  if (!method) return '';
  return PAYMENT_METHODS.find((m) => m.toLowerCase() === method.toLowerCase()) || null;
}
const MAX_PAYMENT_INTERAC_NAME_LENGTH = 80;
function parsePaymentInteracName(input) {
  if (typeof input !== 'string') return null;
  const name = input.trim().replace(/\s+/g, ' ');
  return name.length <= MAX_PAYMENT_INTERAC_NAME_LENGTH ? name : null;
}

const OPENING_HOURS = { open: '9:00 AM', close: '9:00 PM', closedDay: 'Tuesday' };

// ---------------------------------------------------------------------------
// Storage: SQLite with JSON-file fallback
// ---------------------------------------------------------------------------
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

let store = null; // { kind, ... } — unified interface below

// Last line of defence against double-bookings: the database itself
// refuses an overlapping insert, and refuses an edit that moves a
// booking into another one (or resurrects a cancelled booking onto a
// taken time). The API checks first and returns a friendly 409, but
// on 2026-12-12 a 10:00 AM beard booking was accepted over an existing
// 10:15 AM Haircut & Beard, so the check now also lives where the
// rows are written — no request path can skip it. Notes/payment-only
// edits and completing a booking do not fire the update trigger.
const BOOKING_CLASH_TRIGGERS = [
  `CREATE TRIGGER IF NOT EXISTS bookings_no_overlap_insert
   BEFORE INSERT ON bookings
   WHEN NEW.status != 'cancelled' AND EXISTS (
     SELECT 1 FROM bookings
     WHERE date = NEW.date AND status != 'cancelled'
       AND NEW.start_minutes < end_minutes
       AND NEW.end_minutes > start_minutes
   )
   BEGIN SELECT RAISE(ABORT, 'booking clash'); END`,
  `CREATE TRIGGER IF NOT EXISTS bookings_no_overlap_update
   BEFORE UPDATE OF date, start_minutes, end_minutes, status ON bookings
   WHEN NEW.status != 'cancelled'
     AND (OLD.date != NEW.date
       OR OLD.start_minutes != NEW.start_minutes
       OR OLD.end_minutes != NEW.end_minutes
       OR OLD.status = 'cancelled')
     AND EXISTS (
       SELECT 1 FROM bookings
       WHERE id != NEW.id AND date = NEW.date AND status != 'cancelled'
         AND NEW.start_minutes < end_minutes
         AND NEW.end_minutes > start_minutes
     )
   BEGIN SELECT RAISE(ABORT, 'booking clash'); END`,
];
function isBookingClashError(e) {
  return !!e && /booking clash/i.test(String(e.message || e));
}

function initSqlite() {
  const Database = require('better-sqlite3');
  const dbPath = path.join(DATA_DIR, 'bookings.db');
  const db = new Database(dbPath);
  db.exec(`CREATE TABLE IF NOT EXISTS bookings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    service_id TEXT NOT NULL,
    service_name TEXT NOT NULL,
    date TEXT NOT NULL,
    start_minutes INTEGER NOT NULL,
    end_minutes INTEGER NOT NULL,
    name TEXT NOT NULL,
    phone TEXT NOT NULL,
    email TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    email_sent INTEGER NOT NULL DEFAULT 0,
    notes TEXT NOT NULL DEFAULT '',
    blocked INTEGER NOT NULL DEFAULT 0,
    addons TEXT NOT NULL DEFAULT '[]',
    payment_text TEXT NOT NULL DEFAULT '',
    payment_cents INTEGER,
    payment_till INTEGER NOT NULL DEFAULT 0,
    payment_method TEXT NOT NULL DEFAULT '',
    payment_interac_name TEXT NOT NULL DEFAULT '',
    payment2_text TEXT NOT NULL DEFAULT '',
    payment2_cents INTEGER,
    payment2_till INTEGER NOT NULL DEFAULT 0,
    payment2_method TEXT NOT NULL DEFAULT '',
    payment2_interac_name TEXT NOT NULL DEFAULT '',
    reminder_3h_sent INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS blocked_days (
    date TEXT PRIMARY KEY
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS day_payment_adjustments (
    date TEXT PRIMARY KEY,
    adjustment_units INTEGER NOT NULL,
    updated_at TEXT NOT NULL
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS manual_entries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    date TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    time_text TEXT NOT NULL DEFAULT '',
    start_minutes INTEGER,
    service_id TEXT NOT NULL DEFAULT '',
    payment_text TEXT NOT NULL DEFAULT '',
    payment_cents INTEGER,
    payment_till INTEGER NOT NULL DEFAULT 0,
    payment_method TEXT NOT NULL DEFAULT '',
    payment_interac_name TEXT NOT NULL DEFAULT '',
    payment2_text TEXT NOT NULL DEFAULT '',
    payment2_cents INTEGER,
    payment2_till INTEGER NOT NULL DEFAULT 0,
    payment2_method TEXT NOT NULL DEFAULT '',
    payment2_interac_name TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS members (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    phone TEXT NOT NULL,
    email TEXT NOT NULL DEFAULT '',
    joined_date TEXT NOT NULL,
    next_reminder_date TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1,
    renewal_reminder_sent INTEGER NOT NULL DEFAULT 0,
    prior_haircuts INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  )`);
  // Migration: reminder flag for 1-day-before SMS. Tolerates DBs created
  // before this column existed (ALTER fails harmlessly if present).
  try {
    const cols = db.prepare('PRAGMA table_info(bookings)').all().map((c) => c.name);
    if (!cols.includes('reminder_sent')) {
      db.exec('ALTER TABLE bookings ADD COLUMN reminder_sent INTEGER NOT NULL DEFAULT 0');
    }
    // Migration: 3-hours-before reminder flag. Same tolerance as above.
    if (!cols.includes('reminder_3h_sent')) {
      db.exec('ALTER TABLE bookings ADD COLUMN reminder_3h_sent INTEGER NOT NULL DEFAULT 0');
    }
    // Migration: 1-day-before email reminder flag. Same tolerance.
    if (!cols.includes('email_reminder_sent')) {
      db.exec('ALTER TABLE bookings ADD COLUMN email_reminder_sent INTEGER NOT NULL DEFAULT 0');
    }
    // Migration: notes + blocked-slot flag ("Block this time" in the
    // owner dashboard). Same tolerance as above.
    if (!cols.includes('notes')) {
      db.exec("ALTER TABLE bookings ADD COLUMN notes TEXT NOT NULL DEFAULT ''");
    }
    if (!cols.includes('blocked')) {
      db.exec('ALTER TABLE bookings ADD COLUMN blocked INTEGER NOT NULL DEFAULT 0');
    }
    // Migration: optional D Tan/Scrub/Men's Facial extra IDs as JSON text.
    if (!cols.includes('addons')) {
      db.exec("ALTER TABLE bookings ADD COLUMN addons TEXT NOT NULL DEFAULT '[]'");
    }
    // Migration: dashboard-only actual payment text, integer cents,
    // and machine/Till flag. Existing bookings simply start blank.
    if (!cols.includes('payment_text')) {
      db.exec("ALTER TABLE bookings ADD COLUMN payment_text TEXT NOT NULL DEFAULT ''");
    }
    if (!cols.includes('payment_cents')) {
      db.exec('ALTER TABLE bookings ADD COLUMN payment_cents INTEGER');
    }
    if (!cols.includes('payment_till')) {
      db.exec('ALTER TABLE bookings ADD COLUMN payment_till INTEGER NOT NULL DEFAULT 0');
    }
    if (!cols.includes('payment_method')) {
      db.exec("ALTER TABLE bookings ADD COLUMN payment_method TEXT NOT NULL DEFAULT ''");
    }
    if (!cols.includes('payment_interac_name')) {
      db.exec("ALTER TABLE bookings ADD COLUMN payment_interac_name TEXT NOT NULL DEFAULT ''");
    }
    // Split payment: a second amount/type beside the first (e.g.
    // 35 Cash + 10 Pending for a $45 appointment).
    if (!cols.includes('payment2_text')) {
      db.exec("ALTER TABLE bookings ADD COLUMN payment2_text TEXT NOT NULL DEFAULT ''");
    }
    if (!cols.includes('payment2_cents')) {
      db.exec('ALTER TABLE bookings ADD COLUMN payment2_cents INTEGER');
    }
    if (!cols.includes('payment2_till')) {
      db.exec('ALTER TABLE bookings ADD COLUMN payment2_till INTEGER NOT NULL DEFAULT 0');
    }
    if (!cols.includes('payment2_method')) {
      db.exec("ALTER TABLE bookings ADD COLUMN payment2_method TEXT NOT NULL DEFAULT ''");
    }
    if (!cols.includes('payment2_interac_name')) {
      db.exec("ALTER TABLE bookings ADD COLUMN payment2_interac_name TEXT NOT NULL DEFAULT ''");
    }
    // Migration: renewal-reminder flag on members (added with the
    // 1-month membership expiry). Tolerates tables created before it.
    const memberCols = db.prepare('PRAGMA table_info(members)').all().map((c) => c.name);
    if (!memberCols.includes('renewal_reminder_sent')) {
      db.exec('ALTER TABLE members ADD COLUMN renewal_reminder_sent INTEGER NOT NULL DEFAULT 0');
    }
    // Migration: haircuts already used before the member was added
    // (old clients added by the owner). Same tolerance as above.
    if (!memberCols.includes('prior_haircuts')) {
      db.exec('ALTER TABLE members ADD COLUMN prior_haircuts INTEGER NOT NULL DEFAULT 0');
    }
    // Migration: optional written time on manual entries (owner,
    // 2026-12-14) so a walk-in can sit in the day list at his time.
    const manualCols = db.prepare('PRAGMA table_info(manual_entries)').all().map((c) => c.name);
    if (!manualCols.includes('time_text')) {
      db.exec("ALTER TABLE manual_entries ADD COLUMN time_text TEXT NOT NULL DEFAULT ''");
    }
    if (!manualCols.includes('start_minutes')) {
      db.exec('ALTER TABLE manual_entries ADD COLUMN start_minutes INTEGER');
    }
    if (!manualCols.includes('service_id')) {
      db.exec("ALTER TABLE manual_entries ADD COLUMN service_id TEXT NOT NULL DEFAULT ''");
    }
  } catch (e) {
    console.warn('reminder_sent migration skipped:', e.message);
  }
  for (const sql of BOOKING_CLASH_TRIGGERS) db.exec(sql);
  return {
    kind: 'sqlite',
    listBlocked: () => db.prepare('SELECT date FROM blocked_days ORDER BY date').all().map((r) => r.date),
    isBlocked: (date) => !!db.prepare('SELECT 1 FROM blocked_days WHERE date = ?').get(date),
    block: (date) => { db.prepare('INSERT OR IGNORE INTO blocked_days (date) VALUES (?)').run(date); },
    unblock: (date) => { db.prepare('DELETE FROM blocked_days WHERE date = ?').run(date); },
    listDayPaymentAdjustments: () => db.prepare(
      'SELECT date, adjustment_units FROM day_payment_adjustments ORDER BY date').all()
      .map((r) => ({ date: r.date, adjustmentUnits: Number(r.adjustment_units) })),
    setDayPaymentAdjustment: (date, adjustmentUnits) => {
      if (adjustmentUnits === 0) {
        db.prepare('DELETE FROM day_payment_adjustments WHERE date = ?').run(date);
      } else {
        db.prepare(`INSERT INTO day_payment_adjustments (date, adjustment_units, updated_at)
          VALUES (?, ?, ?)
          ON CONFLICT(date) DO UPDATE SET adjustment_units = excluded.adjustment_units,
            updated_at = excluded.updated_at`)
          .run(date, adjustmentUnits, new Date().toISOString());
      }
      return { date, adjustmentUnits };
    },
    // Manual entries: last-minute walk-in/call clients the owner
    // records with just a name and money. No slot, phone, service,
    // reminder, or membership — only the day total sees them.
    listManualEntries: () => db.prepare('SELECT * FROM manual_entries ORDER BY date, id').all(),
    insertManualEntry: (date) => {
      const r = db.prepare('INSERT INTO manual_entries (date, created_at) VALUES (?, ?)')
        .run(date, new Date().toISOString());
      return db.prepare('SELECT * FROM manual_entries WHERE id = ?').get(r.lastInsertRowid);
    },
    updateManualEntry: (id, f) => {
      const map = { name: 'name', timeText: 'time_text', startMinutes: 'start_minutes', serviceId: 'service_id', paymentText: 'payment_text', paymentCents: 'payment_cents', paymentTill: 'payment_till', paymentMethod: 'payment_method', paymentInteracName: 'payment_interac_name', payment2Text: 'payment2_text', payment2Cents: 'payment2_cents', payment2Till: 'payment2_till', payment2Method: 'payment2_method', payment2InteracName: 'payment2_interac_name' };
      const sets = []; const vals = [];
      for (const [k, col] of Object.entries(map)) {
        if (f[k] !== undefined) { sets.push(`${col} = ?`); vals.push((k === 'paymentTill' || k === 'payment2Till') ? (f[k] ? 1 : 0) : f[k]); }
      }
      if (sets.length) db.prepare(`UPDATE manual_entries SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id);
      return db.prepare('SELECT * FROM manual_entries WHERE id = ?').get(id) || null;
    },
    deleteManualEntry: (id) => { db.prepare('DELETE FROM manual_entries WHERE id = ?').run(id); },
    list: () => db.prepare('SELECT * FROM bookings ORDER BY date, start_minutes').all(),
    listOnDate: (date) =>
      db.prepare("SELECT * FROM bookings WHERE date = ? AND status != 'cancelled'").all(date),
    insert: (b) => {
      const r = db.prepare(
        `INSERT INTO bookings (service_id, service_name, date, start_minutes, end_minutes,
          name, phone, email, status, email_sent, created_at, notes, blocked, addons)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'confirmed', ?, ?, ?, ?, ?)`
      ).run(b.serviceId, b.serviceName, b.date, b.startMinutes, b.endMinutes,
        b.name, b.phone, b.email, b.emailSent ? 1 : 0, new Date().toISOString(),
        b.notes || '', b.blocked ? 1 : 0, JSON.stringify(b.addons || []));
      return db.prepare('SELECT * FROM bookings WHERE id = ?').get(r.lastInsertRowid);
    },
    confirm: (id) => {
      const r = db.prepare("UPDATE bookings SET status = 'confirmed' WHERE id = ?").run(id);
      return r.changes > 0 ? db.prepare('SELECT * FROM bookings WHERE id = ?').get(id) : null;
    },
    complete: (id) => {
      db.prepare("UPDATE bookings SET status = 'completed' WHERE id = ?").run(id);
      return db.prepare('SELECT * FROM bookings WHERE id = ?').get(id) || null;
    },
    cancel: (id) => {
      db.prepare("UPDATE bookings SET status = 'cancelled' WHERE id = ?").run(id);
      return db.prepare('SELECT * FROM bookings WHERE id = ?').get(id) || null;
    },
    // Edit a booking. f holds the new field values (camelCase keys);
    // resetReminder clears the reminder flag when the date moved, so a
    // reminder can still go out for the new date.
    update: (id, f) => {
      const map = {
        serviceId: 'service_id', serviceName: 'service_name', date: 'date',
        startMinutes: 'start_minutes', endMinutes: 'end_minutes',
        name: 'name', phone: 'phone', email: 'email', notes: 'notes', addons: 'addons',
        paymentText: 'payment_text', paymentCents: 'payment_cents', paymentTill: 'payment_till', paymentMethod: 'payment_method', paymentInteracName: 'payment_interac_name', payment2Text: 'payment2_text', payment2Cents: 'payment2_cents', payment2Till: 'payment2_till', payment2Method: 'payment2_method', payment2InteracName: 'payment2_interac_name',
      };
      const cols = [];
      const args = [];
      for (const [key, col] of Object.entries(map)) {
        if (f[key] !== undefined) { cols.push(`${col} = ?`); args.push(key === 'addons' ? JSON.stringify(f.addons || []) : (key === 'paymentTill' || key === 'payment2Till') ? (f[key] ? 1 : 0) : f[key]); }
      }
      if (f.resetReminder) cols.push('reminder_sent = 0', 'reminder_3h_sent = 0', 'email_reminder_sent = 0');
      if (cols.length) {
        args.push(id);
        db.prepare(`UPDATE bookings SET ${cols.join(', ')} WHERE id = ?`).run(...args);
      }
      return db.prepare('SELECT * FROM bookings WHERE id = ?').get(id) || null;
    },
    markEmailSent: (id) => {
      db.prepare('UPDATE bookings SET email_sent = 1 WHERE id = ?').run(id);
    },
    markEmailReminderSent: (id) => {
      db.prepare('UPDATE bookings SET email_reminder_sent = 1 WHERE id = ?').run(id);
    },
    // Members ($110 for 3 haircuts) — the only clients who get the
    // 9-day reminder texts.
    listMembers: () => db.prepare('SELECT * FROM members ORDER BY name').all(),
    insertMember: (m) => {
      const r = db.prepare(
        `INSERT INTO members (name, phone, email, joined_date, next_reminder_date, active, renewal_reminder_sent, prior_haircuts, created_at)
         VALUES (?, ?, ?, ?, ?, 1, 0, ?, ?)`
      ).run(m.name, m.phone, m.email || '', m.joinedDate, m.nextReminderDate, m.priorHaircuts || 0, m.createdAt || new Date().toISOString());
      return db.prepare('SELECT * FROM members WHERE id = ?').get(r.lastInsertRowid);
    },
    updateMember: (id, f) => {
      const cols = [];
      const args = [];
      if (f.joinedDate !== undefined) { cols.push('joined_date = ?'); args.push(f.joinedDate); }
      if (f.nextReminderDate !== undefined) { cols.push('next_reminder_date = ?'); args.push(f.nextReminderDate); }
      if (f.active !== undefined) { cols.push('active = ?'); args.push(f.active ? 1 : 0); }
      if (f.renewalReminderSent !== undefined) { cols.push('renewal_reminder_sent = ?'); args.push(f.renewalReminderSent ? 1 : 0); }
      if (f.priorHaircuts !== undefined) { cols.push('prior_haircuts = ?'); args.push(f.priorHaircuts); }
      if (f.createdAt !== undefined) { cols.push('created_at = ?'); args.push(f.createdAt); }
      if (cols.length) {
        args.push(id);
        db.prepare(`UPDATE members SET ${cols.join(', ')} WHERE id = ?`).run(...args);
      }
      return db.prepare('SELECT * FROM members WHERE id = ?').get(id) || null;
    },
    deleteMember: (id) => { db.prepare('DELETE FROM members WHERE id = ?').run(id); },
    // Confirmed bookings on a date whose reminder SMS has not gone out.
    // Blocked slots are not customer bookings — they get no reminder.
    listDueReminders: (date) => db.prepare(
      "SELECT * FROM bookings WHERE date = ? AND status = 'confirmed' AND COALESCE(reminder_sent, 0) = 0 AND COALESCE(blocked, 0) = 0 ORDER BY start_minutes"
    ).all(date),
    markReminderSent: (id) => {
      db.prepare('UPDATE bookings SET reminder_sent = 1 WHERE id = ?').run(id);
    },
    // Confirmed bookings today whose start is upcoming within (from, to]
    // minutes from now — the 3-hours-before reminder window. Same
    // exclusions as the 1-day reminder (cancelled, blocked, already sent).
    listDue3hReminders: (date, fromMinutes, toMinutes) => db.prepare(
      "SELECT * FROM bookings WHERE date = ? AND status = 'confirmed' AND COALESCE(reminder_3h_sent, 0) = 0 AND COALESCE(blocked, 0) = 0 AND start_minutes > ? AND start_minutes <= ? ORDER BY start_minutes"
    ).all(date, fromMinutes, toMinutes),
    markReminder3hSent: (id) => {
      db.prepare('UPDATE bookings SET reminder_3h_sent = 1 WHERE id = ?').run(id);
    },
  };
}

// Turso (hosted libSQL) — used when TURSO_DATABASE_URL and
// TURSO_AUTH_TOKEN are set. Same tables, columns and SQL as the local
// SQLite store (libSQL is SQLite-compatible); only the driver calls
// are async (client.execute with args arrays). Rows come back as
// objects keyed by column name, exactly like better-sqlite3.
async function initTurso() {
  const { createClient } = require('@libsql/client');
  const client = createClient({
    url: process.env.TURSO_DATABASE_URL,
    authToken: process.env.TURSO_AUTH_TOKEN,
  });
  await client.execute(`CREATE TABLE IF NOT EXISTS bookings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    service_id TEXT NOT NULL,
    service_name TEXT NOT NULL,
    date TEXT NOT NULL,
    start_minutes INTEGER NOT NULL,
    end_minutes INTEGER NOT NULL,
    name TEXT NOT NULL,
    phone TEXT NOT NULL,
    email TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    email_sent INTEGER NOT NULL DEFAULT 0,
    notes TEXT NOT NULL DEFAULT '',
    blocked INTEGER NOT NULL DEFAULT 0,
    addons TEXT NOT NULL DEFAULT '[]',
    payment_text TEXT NOT NULL DEFAULT '',
    payment_cents INTEGER,
    payment_till INTEGER NOT NULL DEFAULT 0,
    payment_method TEXT NOT NULL DEFAULT '',
    payment_interac_name TEXT NOT NULL DEFAULT '',
    payment2_text TEXT NOT NULL DEFAULT '',
    payment2_cents INTEGER,
    payment2_till INTEGER NOT NULL DEFAULT 0,
    payment2_method TEXT NOT NULL DEFAULT '',
    payment2_interac_name TEXT NOT NULL DEFAULT '',
    reminder_3h_sent INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  )`);
  await client.execute(`CREATE TABLE IF NOT EXISTS blocked_days (
    date TEXT PRIMARY KEY
  )`);
  await client.execute(`CREATE TABLE IF NOT EXISTS day_payment_adjustments (
    date TEXT PRIMARY KEY,
    adjustment_units INTEGER NOT NULL,
    updated_at TEXT NOT NULL
  )`);
  await client.execute(`CREATE TABLE IF NOT EXISTS manual_entries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    date TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    time_text TEXT NOT NULL DEFAULT '',
    start_minutes INTEGER,
    service_id TEXT NOT NULL DEFAULT '',
    payment_text TEXT NOT NULL DEFAULT '',
    payment_cents INTEGER,
    payment_till INTEGER NOT NULL DEFAULT 0,
    payment_method TEXT NOT NULL DEFAULT '',
    payment_interac_name TEXT NOT NULL DEFAULT '',
    payment2_text TEXT NOT NULL DEFAULT '',
    payment2_cents INTEGER,
    payment2_till INTEGER NOT NULL DEFAULT 0,
    payment2_method TEXT NOT NULL DEFAULT '',
    payment2_interac_name TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  )`);
  await client.execute(`CREATE TABLE IF NOT EXISTS members (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    phone TEXT NOT NULL,
    email TEXT NOT NULL DEFAULT '',
    joined_date TEXT NOT NULL,
    next_reminder_date TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1,
    renewal_reminder_sent INTEGER NOT NULL DEFAULT 0,
    prior_haircuts INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  )`);
  // Same reminder_sent migration as the SQLite store.
  const cols = await client.execute('PRAGMA table_info(bookings)');
  const names = cols.rows.map((c) => c.name);
  if (!names.includes('reminder_sent')) {
    await client.execute('ALTER TABLE bookings ADD COLUMN reminder_sent INTEGER NOT NULL DEFAULT 0');
  }
  // Same 3-hours-before reminder migration as the SQLite store.
  if (!names.includes('reminder_3h_sent')) {
    await client.execute('ALTER TABLE bookings ADD COLUMN reminder_3h_sent INTEGER NOT NULL DEFAULT 0');
  }
  // Same 1-day-before email reminder migration as the SQLite store.
  if (!names.includes('email_reminder_sent')) {
    await client.execute('ALTER TABLE bookings ADD COLUMN email_reminder_sent INTEGER NOT NULL DEFAULT 0');
  }
  // Same notes/blocked migration as the SQLite store.
  if (!names.includes('notes')) {
    await client.execute("ALTER TABLE bookings ADD COLUMN notes TEXT NOT NULL DEFAULT ''");
  }
  if (!names.includes('blocked')) {
    await client.execute('ALTER TABLE bookings ADD COLUMN blocked INTEGER NOT NULL DEFAULT 0');
  }
  // Same D Tan/Scrub/Men's Facial add-ons migration as the SQLite store.
  if (!names.includes('addons')) {
    await client.execute("ALTER TABLE bookings ADD COLUMN addons TEXT NOT NULL DEFAULT '[]'");
  }
  // Same dashboard-only payment migration as the SQLite store.
  if (!names.includes('payment_text')) {
    await client.execute("ALTER TABLE bookings ADD COLUMN payment_text TEXT NOT NULL DEFAULT ''");
  }
  if (!names.includes('payment_cents')) {
    await client.execute('ALTER TABLE bookings ADD COLUMN payment_cents INTEGER');
  }
  if (!names.includes('payment_till')) {
    await client.execute('ALTER TABLE bookings ADD COLUMN payment_till INTEGER NOT NULL DEFAULT 0');
  }
  if (!names.includes('payment_method')) {
    await client.execute("ALTER TABLE bookings ADD COLUMN payment_method TEXT NOT NULL DEFAULT ''");
  }
  if (!names.includes('payment_interac_name')) {
    await client.execute("ALTER TABLE bookings ADD COLUMN payment_interac_name TEXT NOT NULL DEFAULT ''");
  }
  if (!names.includes('payment2_text')) {
    await client.execute("ALTER TABLE bookings ADD COLUMN payment2_text TEXT NOT NULL DEFAULT ''");
  }
  if (!names.includes('payment2_cents')) {
    await client.execute('ALTER TABLE bookings ADD COLUMN payment2_cents INTEGER');
  }
  if (!names.includes('payment2_till')) {
    await client.execute('ALTER TABLE bookings ADD COLUMN payment2_till INTEGER NOT NULL DEFAULT 0');
  }
  if (!names.includes('payment2_method')) {
    await client.execute("ALTER TABLE bookings ADD COLUMN payment2_method TEXT NOT NULL DEFAULT ''");
  }
  if (!names.includes('payment2_interac_name')) {
    await client.execute("ALTER TABLE bookings ADD COLUMN payment2_interac_name TEXT NOT NULL DEFAULT ''");
  }
  // Same renewal-reminder migration as the SQLite store.
  const memberCols = await client.execute('PRAGMA table_info(members)');
  if (!memberCols.rows.map((c) => c.name).includes('renewal_reminder_sent')) {
    await client.execute('ALTER TABLE members ADD COLUMN renewal_reminder_sent INTEGER NOT NULL DEFAULT 0');
  }
  // Same prior-haircuts migration as the SQLite store.
  if (!memberCols.rows.map((c) => c.name).includes('prior_haircuts')) {
    await client.execute('ALTER TABLE members ADD COLUMN prior_haircuts INTEGER NOT NULL DEFAULT 0');
  }
  // Same manual-entry written-time migration as the SQLite store.
  const manualCols = await client.execute('PRAGMA table_info(manual_entries)');
  const manualNames = manualCols.rows.map((c) => c.name);
  if (!manualNames.includes('time_text')) {
    await client.execute("ALTER TABLE manual_entries ADD COLUMN time_text TEXT NOT NULL DEFAULT ''");
  }
  if (!manualNames.includes('start_minutes')) {
    await client.execute('ALTER TABLE manual_entries ADD COLUMN start_minutes INTEGER');
  }
  if (!manualNames.includes('service_id')) {
    await client.execute("ALTER TABLE manual_entries ADD COLUMN service_id TEXT NOT NULL DEFAULT ''");
  }
  for (const sql of BOOKING_CLASH_TRIGGERS) await client.execute(sql);
  const rowsOf = (r) => r.rows;
  return {
    kind: 'turso',
    listBlocked: async () => rowsOf(await client.execute('SELECT date FROM blocked_days ORDER BY date')).map((r) => r.date),
    isBlocked: async (date) => rowsOf(await client.execute({ sql: 'SELECT 1 FROM blocked_days WHERE date = ?', args: [date] })).length > 0,
    block: async (date) => { await client.execute({ sql: 'INSERT OR IGNORE INTO blocked_days (date) VALUES (?)', args: [date] }); },
    unblock: async (date) => { await client.execute({ sql: 'DELETE FROM blocked_days WHERE date = ?', args: [date] }); },
    listDayPaymentAdjustments: async () => rowsOf(await client.execute(
      'SELECT date, adjustment_units FROM day_payment_adjustments ORDER BY date'))
      .map((r) => ({ date: r.date, adjustmentUnits: Number(r.adjustment_units) })),
    setDayPaymentAdjustment: async (date, adjustmentUnits) => {
      if (adjustmentUnits === 0) {
        await client.execute({ sql: 'DELETE FROM day_payment_adjustments WHERE date = ?', args: [date] });
      } else {
        await client.execute({
          sql: `INSERT INTO day_payment_adjustments (date, adjustment_units, updated_at)
            VALUES (?, ?, ?)
            ON CONFLICT(date) DO UPDATE SET adjustment_units = excluded.adjustment_units,
              updated_at = excluded.updated_at`,
          args: [date, adjustmentUnits, new Date().toISOString()],
        });
      }
      return { date, adjustmentUnits };
    },
    listManualEntries: async () => rowsOf(await client.execute('SELECT * FROM manual_entries ORDER BY date, id')),
    insertManualEntry: async (date) => {
      const r = await client.execute({ sql: 'INSERT INTO manual_entries (date, created_at) VALUES (?, ?)', args: [date, new Date().toISOString()] });
      let id = (r.lastInsertRowid !== undefined && r.lastInsertRowid !== null) ? Number(r.lastInsertRowid) : null;
      if (id === null) {
        const maxRow = await client.execute('SELECT MAX(id) AS max_id FROM manual_entries');
        id = Number(maxRow.rows[0].max_id);
      }
      const row = await client.execute({ sql: 'SELECT * FROM manual_entries WHERE id = ?', args: [id] });
      return row.rows[0];
    },
    updateManualEntry: async (id, f) => {
      const map = { name: 'name', timeText: 'time_text', startMinutes: 'start_minutes', serviceId: 'service_id', paymentText: 'payment_text', paymentCents: 'payment_cents', paymentTill: 'payment_till', paymentMethod: 'payment_method', paymentInteracName: 'payment_interac_name', payment2Text: 'payment2_text', payment2Cents: 'payment2_cents', payment2Till: 'payment2_till', payment2Method: 'payment2_method', payment2InteracName: 'payment2_interac_name' };
      const sets = []; const vals = [];
      for (const [k, col] of Object.entries(map)) {
        if (f[k] !== undefined) { sets.push(`${col} = ?`); vals.push((k === 'paymentTill' || k === 'payment2Till') ? (f[k] ? 1 : 0) : f[k]); }
      }
      if (sets.length) await client.execute({ sql: `UPDATE manual_entries SET ${sets.join(', ')} WHERE id = ?`, args: [...vals, id] });
      const row = await client.execute({ sql: 'SELECT * FROM manual_entries WHERE id = ?', args: [id] });
      return row.rows[0] || null;
    },
    deleteManualEntry: async (id) => { await client.execute({ sql: 'DELETE FROM manual_entries WHERE id = ?', args: [id] }); },
    list: async () => rowsOf(await client.execute('SELECT * FROM bookings ORDER BY date, start_minutes')),
    listOnDate: async (date) =>
      rowsOf(await client.execute({ sql: "SELECT * FROM bookings WHERE date = ? AND status != 'cancelled'", args: [date] })),
    insert: async (b) => {
      const r = await client.execute({
        sql: `INSERT INTO bookings (service_id, service_name, date, start_minutes, end_minutes,
          name, phone, email, status, email_sent, created_at, notes, blocked, addons)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'confirmed', ?, ?, ?, ?, ?)`,
        args: [b.serviceId, b.serviceName, b.date, b.startMinutes, b.endMinutes,
          b.name, b.phone, b.email, b.emailSent ? 1 : 0, new Date().toISOString(),
          b.notes || '', b.blocked ? 1 : 0, JSON.stringify(b.addons || [])],
      });
      let id = (r.lastInsertRowid !== undefined && r.lastInsertRowid !== null)
        ? Number(r.lastInsertRowid) : null;
      if (id === null) {
        const maxRow = await client.execute('SELECT MAX(id) AS max_id FROM bookings');
        id = Number(maxRow.rows[0].max_id);
      }
      const row = await client.execute({ sql: 'SELECT * FROM bookings WHERE id = ?', args: [id] });
      return row.rows[0];
    },
    confirm: async (id) => {
      await client.execute({ sql: "UPDATE bookings SET status = 'confirmed' WHERE id = ?", args: [id] });
      const row = await client.execute({ sql: 'SELECT * FROM bookings WHERE id = ?', args: [id] });
      return row.rows[0] || null;
    },
    complete: async (id) => {
      await client.execute({ sql: "UPDATE bookings SET status = 'completed' WHERE id = ?", args: [id] });
      const row = await client.execute({ sql: 'SELECT * FROM bookings WHERE id = ?', args: [id] });
      return row.rows[0] || null;
    },
    cancel: async (id) => {
      await client.execute({ sql: "UPDATE bookings SET status = 'cancelled' WHERE id = ?", args: [id] });
      const row = await client.execute({ sql: 'SELECT * FROM bookings WHERE id = ?', args: [id] });
      return row.rows[0] || null;
    },
    // Edit a booking. f holds the new field values (camelCase keys);
    // resetReminder clears the reminder flag when the date moved.
    update: async (id, f) => {
      const map = {
        serviceId: 'service_id', serviceName: 'service_name', date: 'date',
        startMinutes: 'start_minutes', endMinutes: 'end_minutes',
        name: 'name', phone: 'phone', email: 'email', notes: 'notes', addons: 'addons',
        paymentText: 'payment_text', paymentCents: 'payment_cents', paymentTill: 'payment_till', paymentMethod: 'payment_method', paymentInteracName: 'payment_interac_name', payment2Text: 'payment2_text', payment2Cents: 'payment2_cents', payment2Till: 'payment2_till', payment2Method: 'payment2_method', payment2InteracName: 'payment2_interac_name',
      };
      const cols = [];
      const args = [];
      for (const [key, col] of Object.entries(map)) {
        if (f[key] !== undefined) { cols.push(`${col} = ?`); args.push(key === 'addons' ? JSON.stringify(f.addons || []) : (key === 'paymentTill' || key === 'payment2Till') ? (f[key] ? 1 : 0) : f[key]); }
      }
      if (f.resetReminder) cols.push('reminder_sent = 0', 'reminder_3h_sent = 0', 'email_reminder_sent = 0');
      if (cols.length) {
        args.push(id);
        await client.execute({ sql: `UPDATE bookings SET ${cols.join(', ')} WHERE id = ?`, args });
      }
      const row = await client.execute({ sql: 'SELECT * FROM bookings WHERE id = ?', args: [id] });
      return row.rows[0] || null;
    },
    // Confirmed bookings on a date whose reminder SMS has not gone out.
    // Blocked slots are not customer bookings — they get no reminder.
    listDueReminders: async (date) => rowsOf(await client.execute({
      sql: "SELECT * FROM bookings WHERE date = ? AND status = 'confirmed' AND COALESCE(reminder_sent, 0) = 0 AND COALESCE(blocked, 0) = 0 ORDER BY start_minutes",
      args: [date],
    })),
    markReminderSent: async (id) => {
      await client.execute({ sql: 'UPDATE bookings SET reminder_sent = 1 WHERE id = ?', args: [id] });
    },
    // 3-hours-before window: confirmed bookings today starting within
    // (fromMinutes, toMinutes]. Same exclusions as the 1-day reminder.
    listDue3hReminders: async (date, fromMinutes, toMinutes) => rowsOf(await client.execute({
      sql: "SELECT * FROM bookings WHERE date = ? AND status = 'confirmed' AND COALESCE(reminder_3h_sent, 0) = 0 AND COALESCE(blocked, 0) = 0 AND start_minutes > ? AND start_minutes <= ? ORDER BY start_minutes",
      args: [date, fromMinutes, toMinutes],
    })),
    markReminder3hSent: async (id) => {
      await client.execute({ sql: 'UPDATE bookings SET reminder_3h_sent = 1 WHERE id = ?', args: [id] });
    },
    markEmailSent: async (id) => {
      await client.execute({ sql: 'UPDATE bookings SET email_sent = 1 WHERE id = ?', args: [id] });
    },
    markEmailReminderSent: async (id) => {
      await client.execute({ sql: 'UPDATE bookings SET email_reminder_sent = 1 WHERE id = ?', args: [id] });
    },
    // Members ($110 for 3 haircuts) — the only clients who get the
    // 9-day reminder texts.
    listMembers: async () => rowsOf(await client.execute('SELECT * FROM members ORDER BY name')),
    insertMember: async (m) => {
      const r = await client.execute({
        sql: `INSERT INTO members (name, phone, email, joined_date, next_reminder_date, active, renewal_reminder_sent, prior_haircuts, created_at)
              VALUES (?, ?, ?, ?, ?, 1, 0, ?, ?)`,
        args: [m.name, m.phone, m.email || '', m.joinedDate, m.nextReminderDate, m.priorHaircuts || 0, m.createdAt || new Date().toISOString()],
      });
      let id = (r.lastInsertRowid !== undefined && r.lastInsertRowid !== null)
        ? Number(r.lastInsertRowid) : null;
      if (id === null) {
        const maxRow = await client.execute('SELECT MAX(id) AS max_id FROM members');
        id = Number(maxRow.rows[0].max_id);
      }
      const row = await client.execute({ sql: 'SELECT * FROM members WHERE id = ?', args: [id] });
      return row.rows[0];
    },
    updateMember: async (id, f) => {
      const cols = [];
      const args = [];
      if (f.joinedDate !== undefined) { cols.push('joined_date = ?'); args.push(f.joinedDate); }
      if (f.nextReminderDate !== undefined) { cols.push('next_reminder_date = ?'); args.push(f.nextReminderDate); }
      if (f.active !== undefined) { cols.push('active = ?'); args.push(f.active ? 1 : 0); }
      if (f.renewalReminderSent !== undefined) { cols.push('renewal_reminder_sent = ?'); args.push(f.renewalReminderSent ? 1 : 0); }
      if (f.priorHaircuts !== undefined) { cols.push('prior_haircuts = ?'); args.push(f.priorHaircuts); }
      if (f.createdAt !== undefined) { cols.push('created_at = ?'); args.push(f.createdAt); }
      if (cols.length) {
        args.push(id);
        await client.execute({ sql: `UPDATE members SET ${cols.join(', ')} WHERE id = ?`, args });
      }
      const row = await client.execute({ sql: 'SELECT * FROM members WHERE id = ?', args: [id] });
      return row.rows[0] || null;
    },
    deleteMember: async (id) => {
      await client.execute({ sql: 'DELETE FROM members WHERE id = ?', args: [id] });
    },
  };
}

function initJsonFallback() {
  const file = path.join(DATA_DIR, 'bookings.json');
  let rows = [];
  try {
    if (fs.existsSync(file)) rows = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(rows)) rows = [];
  } catch (_) { rows = []; }
  let dirty = false;
  const flush = () => { try { fs.writeFileSync(file, JSON.stringify(rows, null, 2)); } catch (_) { /* in-memory only */ } };
  // Blocked days (owner-blocked dates) — separate JSON file, same pattern.
  const blockedFile = path.join(DATA_DIR, 'blocked-days.json');
  let blocked = [];
  try {
    if (fs.existsSync(blockedFile)) blocked = JSON.parse(fs.readFileSync(blockedFile, 'utf8'));
    if (!Array.isArray(blocked)) blocked = [];
  } catch (_) { blocked = []; }
  const flushBlocked = () => { try { fs.writeFileSync(blockedFile, JSON.stringify(blocked, null, 2)); } catch (_) { /* in-memory only */ } };
  // Members ($110 for 3 haircuts) — separate JSON file, same pattern.
  const membersFile = path.join(DATA_DIR, 'members.json');
  let members = [];
  try {
    if (fs.existsSync(membersFile)) members = JSON.parse(fs.readFileSync(membersFile, 'utf8'));
    if (!Array.isArray(members)) members = [];
  } catch (_) { members = []; }
  const flushMembers = () => { try { fs.writeFileSync(membersFile, JSON.stringify(members, null, 2)); } catch (_) { /* in-memory only */ } };
  // Day-total adjustments — separate JSON file, same pattern.
  const adjustmentsFile = path.join(DATA_DIR, 'day-payment-adjustments.json');
  let dayPaymentAdjustments = [];
  try {
    if (fs.existsSync(adjustmentsFile)) dayPaymentAdjustments = JSON.parse(fs.readFileSync(adjustmentsFile, 'utf8'));
    if (!Array.isArray(dayPaymentAdjustments)) dayPaymentAdjustments = [];
  } catch (_) { dayPaymentAdjustments = []; }
  dayPaymentAdjustments = dayPaymentAdjustments.filter((r) => r
    && typeof r.date === 'string'
    && Number.isInteger(r.adjustmentUnits) && r.adjustmentUnits !== 0
    && Math.abs(r.adjustmentUnits) <= MAX_DAY_PAYMENT_ADJUSTMENT_UNITS);
  const flushAdjustments = () => { try { fs.writeFileSync(adjustmentsFile, JSON.stringify(dayPaymentAdjustments, null, 2)); } catch (_) { /* in-memory only */ } };
  const manualFile = path.join(DATA_DIR, 'manual-entries.json');
  let manualEntries = [];
  try {
    if (fs.existsSync(manualFile)) manualEntries = JSON.parse(fs.readFileSync(manualFile, 'utf8'));
    if (!Array.isArray(manualEntries)) manualEntries = [];
  } catch (_) { manualEntries = []; }
  const flushManual = () => { try { fs.writeFileSync(manualFile, JSON.stringify(manualEntries, null, 2)); } catch (_) { /* in-memory only */ } };
  return {
    kind: 'json',
    listBlocked: () => [...blocked].sort(),
    isBlocked: (date) => blocked.includes(date),
    block: (date) => { if (!blocked.includes(date)) { blocked.push(date); blocked.sort(); flushBlocked(); } },
    unblock: (date) => { blocked = blocked.filter((d) => d !== date); flushBlocked(); },
    listDayPaymentAdjustments: () => [...dayPaymentAdjustments]
      .sort((a, b) => String(a.date).localeCompare(String(b.date)))
      .map((r) => ({ date: r.date, adjustmentUnits: r.adjustmentUnits })),
    setDayPaymentAdjustment: (date, adjustmentUnits) => {
      dayPaymentAdjustments = dayPaymentAdjustments.filter((r) => r.date !== date);
      if (adjustmentUnits !== 0) {
        dayPaymentAdjustments.push({ date, adjustmentUnits, updatedAt: new Date().toISOString() });
      }
      flushAdjustments();
      return { date, adjustmentUnits };
    },
    listManualEntries: () => [...manualEntries].sort((a, b) => String(a.date).localeCompare(String(b.date)) || a.id - b.id),
    insertManualEntry: (date) => {
      const row = { id: (manualEntries.reduce((m, r) => Math.max(m, r.id || 0), 0) + 1), date, name: '', timeText: '', startMinutes: null, serviceId: '', paymentText: '', paymentCents: null, paymentTill: false, paymentMethod: '', paymentInteracName: '', payment2Text: '', payment2Cents: null, payment2Till: false, payment2Method: '', payment2InteracName: '', createdAt: new Date().toISOString() };
      manualEntries.push(row); flushManual(); return row;
    },
    updateManualEntry: (id, f) => {
      const row = manualEntries.find((r) => r.id === Number(id));
      if (!row) return null;
      for (const k of ['name', 'timeText', 'startMinutes', 'serviceId', 'paymentText', 'paymentCents', 'paymentTill', 'paymentMethod', 'paymentInteracName', 'payment2Text', 'payment2Cents', 'payment2Till', 'payment2Method', 'payment2InteracName']) {
        if (f[k] !== undefined) row[k] = f[k];
      }
      flushManual(); return row;
    },
    deleteManualEntry: (id) => { manualEntries = manualEntries.filter((r) => r.id !== Number(id)); flushManual(); },
    list: () => [...rows].sort((a, b) => (a.date + a.startMinutes) - (b.date + b.startMinutes)),
    listOnDate: (date) => rows.filter((r) => r.date === date && r.status !== 'cancelled'),
    insert: (b) => {
      if (rows.some((r) => r.date === b.date && r.status !== 'cancelled'
        && b.startMinutes < r.endMinutes && b.endMinutes > r.startMinutes)) {
        throw new Error('booking clash');
      }
      const row = { id: (rows.reduce((m, r) => Math.max(m, r.id || 0), 0) + 1), ...b, status: 'confirmed', emailSent: !!b.emailSent, createdAt: new Date().toISOString(), notes: b.notes || '', blocked: !!b.blocked, addons: parseStoredAddons(b.addons), paymentText: '', paymentCents: null, paymentTill: false, paymentMethod: '', paymentInteracName: '', payment2Text: '', payment2Cents: null, payment2Till: false, payment2Method: '', payment2InteracName: '' };
      rows.push(row); flush(); return row;
    },
    confirm: (id) => {
      const row = rows.find((r) => r.id === Number(id));
      if (!row) return null;
      if (row.status === 'cancelled' && rows.some((r) => r.id !== row.id
        && r.date === row.date && r.status !== 'cancelled'
        && row.startMinutes < r.endMinutes && row.endMinutes > r.startMinutes)) {
        throw new Error('booking clash');
      }
      row.status = 'confirmed'; flush(); return row;
    },
    complete: (id) => {
      const row = rows.find((r) => r.id === Number(id));
      if (!row) return null;
      row.status = 'completed'; flush(); return row;
    },
    cancel: (id) => {
      const row = rows.find((r) => r.id === Number(id));
      if (!row) return null;
      row.status = 'cancelled'; flush(); return row;
    },
    // Edit a booking. f holds the new field values (camelCase keys);
    // resetReminder clears the reminder flag when the date moved.
    update: (id, f) => {
      const row = rows.find((r) => r.id === Number(id));
      if (!row) return null;
      const nextDate = f.date !== undefined ? f.date : row.date;
      const nextStart = f.startMinutes !== undefined ? f.startMinutes : row.startMinutes;
      const nextEnd = f.endMinutes !== undefined ? f.endMinutes : row.endMinutes;
      const slotChanged = nextDate !== row.date || nextStart !== row.startMinutes || nextEnd !== row.endMinutes;
      if (slotChanged && row.status !== 'cancelled' && rows.some((r) => r.id !== row.id
        && r.date === nextDate && r.status !== 'cancelled'
        && nextStart < r.endMinutes && nextEnd > r.startMinutes)) {
        throw new Error('booking clash');
      }
      for (const k of ['serviceId', 'serviceName', 'date', 'startMinutes', 'endMinutes', 'name', 'phone', 'email', 'notes', 'addons', 'paymentText', 'paymentCents', 'paymentTill', 'paymentMethod', 'paymentInteracName', 'payment2Text', 'payment2Cents', 'payment2Till', 'payment2Method', 'payment2InteracName']) {
        if (f[k] !== undefined) row[k] = f[k];
      }
      if (f.resetReminder) { row.reminderSent = false; row.reminder3hSent = false; row.emailReminderSent = false; }
      flush(); return row;
    },
    listDueReminders: (date) => rows
      .filter((r) => r.date === date && r.status === 'confirmed' && !r.reminderSent && !r.blocked)
      .sort((a, b) => (a.startMinutes ?? 0) - (b.startMinutes ?? 0)),
    markReminderSent: (id) => {
      const row = rows.find((r) => r.id === Number(id));
      if (row) { row.reminderSent = true; flush(); }
    },
    listDue3hReminders: (date, fromMinutes, toMinutes) => rows
      .filter((r) => r.date === date && r.status === 'confirmed' && !r.reminder3hSent && !r.blocked
        && (r.startMinutes ?? 0) > fromMinutes && (r.startMinutes ?? 0) <= toMinutes)
      .sort((a, b) => (a.startMinutes ?? 0) - (b.startMinutes ?? 0)),
    markReminder3hSent: (id) => {
      const row = rows.find((r) => r.id === Number(id));
      if (row) { row.reminder3hSent = true; flush(); }
    },
    markEmailSent: (id) => {
      const row = rows.find((r) => r.id === Number(id));
      if (row) { row.emailSent = true; flush(); }
    },
    markEmailReminderSent: (id) => {
      const row = rows.find((r) => r.id === Number(id));
      if (row) { row.emailReminderSent = true; flush(); }
    },
    // Members ($110 for 3 haircuts) — the only clients who get the
    // 9-day reminder texts.
    listMembers: () => [...members].sort((a, b) => String(a.name).localeCompare(String(b.name))),
    insertMember: (m) => {
      const row = {
        id: (members.reduce((mx, r) => Math.max(mx, r.id || 0), 0) + 1),
        name: m.name, phone: m.phone, email: m.email || '',
        joinedDate: m.joinedDate, nextReminderDate: m.nextReminderDate,
        active: true, renewalReminderSent: false, priorHaircuts: m.priorHaircuts || 0,
        createdAt: m.createdAt || new Date().toISOString(),
      };
      members.push(row); flushMembers(); return row;
    },
    updateMember: (id, f) => {
      const row = members.find((r) => r.id === Number(id));
      if (!row) return null;
      if (f.joinedDate !== undefined) row.joinedDate = f.joinedDate;
      if (f.nextReminderDate !== undefined) row.nextReminderDate = f.nextReminderDate;
      if (f.active !== undefined) row.active = !!f.active;
      if (f.renewalReminderSent !== undefined) row.renewalReminderSent = !!f.renewalReminderSent;
      if (f.priorHaircuts !== undefined) row.priorHaircuts = f.priorHaircuts;
      flushMembers(); return row;
    },
    deleteMember: (id) => {
      members = members.filter((r) => r.id !== Number(id));
      flushMembers();
    },
  };
}

// Storage selection (async — Turso needs network + schema setup).
// Turso first when its env vars are set; if it fails at startup the
// server falls back to local SQLite and keeps working (bookings still
// save) instead of crashing. Without the Turso vars, local SQLite is
// the default, with the JSON-file fallback as a last resort.
// The returned store has an async interface for every backend (await
// works on the sync SQLite/JSON methods too), and rows are normalised
// to camelCase — see norm() below. `store` is assigned before the
// server starts listening (see the storeReady.then at the bottom).
async function initStore() {
  let raw = null;
  if (process.env.TURSO_DATABASE_URL && process.env.TURSO_AUTH_TOKEN) {
    try {
      raw = await initTurso();
      console.log('Storage: Turso (hosted libSQL) — bookings survive redeploys');
    } catch (e) {
      console.warn('TURSO UNAVAILABLE, falling back to local SQLite — bookings will NOT survive redeploys:', e.message);
    }
  }
  if (!raw) {
    try {
      raw = initSqlite();
      console.log('Storage: SQLite file at', path.join(DATA_DIR, 'bookings.db'));
    } catch (e) {
      console.warn('SQLite unavailable, using JSON-file fallback:', e.message);
      raw = initJsonFallback();
      console.log('Storage: JSON file fallback');
    }
  }
  return {
    kind: raw.kind,
    list: async () => (await raw.list()).map(norm),
    listOnDate: async (d) => (await raw.listOnDate(d)).map(norm),
    insert: async (b) => norm(await raw.insert(b)),
    confirm: async (id) => norm(await raw.confirm(id)),
    complete: async (id) => norm(await raw.complete(id)),
    cancel: async (id) => norm(await raw.cancel(id)),
    update: async (id, f) => norm(await raw.update(id, f)),
    listDueReminders: async (d) => (await raw.listDueReminders(d)).map(norm),
    markReminderSent: async (id) => { await raw.markReminderSent(id); },
    listDue3hReminders: async (d, from, to) => (await raw.listDue3hReminders(d, from, to)).map(norm),
    markReminder3hSent: async (id) => { await raw.markReminder3hSent(id); },
    markEmailSent: async (id) => { await raw.markEmailSent(id); },
    markEmailReminderSent: async (id) => { await raw.markEmailReminderSent(id); },
    listBlocked: async () => await raw.listBlocked(),
    isBlocked: async (d) => await raw.isBlocked(d),
    block: async (d) => { await raw.block(d); },
    unblock: async (d) => { await raw.unblock(d); },
    listDayPaymentAdjustments: async () => await raw.listDayPaymentAdjustments(),
    setDayPaymentAdjustment: async (d, units) => await raw.setDayPaymentAdjustment(d, units),
    listManualEntries: async () => (await raw.listManualEntries()).map(normManualEntry),
    insertManualEntry: async (d) => normManualEntry(await raw.insertManualEntry(d)),
    updateManualEntry: async (id, f) => normManualEntry(await raw.updateManualEntry(id, f)),
    deleteManualEntry: async (id) => { await raw.deleteManualEntry(id); },
    listMembers: async () => (await raw.listMembers()).map(normMember),
    // Find a member by phone, matching on the last 10 digits so
    // "+1 672-..." and "672-..." are the same person.
    findMemberByPhone: async (phone) => {
      const want = normalizePhone(phone);
      const all = await raw.listMembers();
      return normMember(all.find((m) => normalizePhone(m.phone) === want)) || null;
    },
    insertMember: async (m) => normMember(await raw.insertMember(m)),
    updateMember: async (id, f) => normMember(await raw.updateMember(id, f)),
    deleteMember: async (id) => { await raw.deleteMember(id); },
  };
}
const storeReady = initStore().then((s) => { store = s; });

// Normalise rows to camelCase — SQLite returns snake_case columns,
// the JSON fallback stores camelCase. Every consumer below relies on
// the camelCase shape.
function norm(b) {
  if (!b) return null;
  return {
    id: b.id,
    serviceId: b.service_id || b.serviceId,
    serviceName: b.service_name || b.serviceName,
    date: b.date,
    startMinutes: b.start_minutes ?? b.startMinutes,
    endMinutes: b.end_minutes ?? b.endMinutes,
    name: b.name, phone: b.phone, email: b.email,
    status: b.status,
    notes: b.notes || '',
    blocked: !!(b.blocked ?? 0),
    addons: parseStoredAddons(b.addons),
    paymentText: b.payment_text ?? b.paymentText ?? '',
    paymentCents: b.payment_cents ?? b.paymentCents ?? null,
    paymentTill: !!(b.payment_till ?? b.paymentTill ?? 0),
    paymentMethod: b.payment_method ?? b.paymentMethod ?? '',
    paymentInteracName: b.payment_interac_name ?? b.paymentInteracName ?? '',
    payment2Text: b.payment2_text ?? b.payment2Text ?? '',
    payment2Cents: b.payment2_cents ?? b.payment2Cents ?? null,
    payment2Till: !!(b.payment2_till ?? b.payment2Till ?? 0),
    payment2Method: b.payment2_method ?? b.payment2Method ?? '',
    payment2InteracName: b.payment2_interac_name ?? b.payment2InteracName ?? '',
    emailSent: !!(b.email_sent ?? b.emailSent),
    reminderSent: !!(b.reminder_sent ?? b.reminderSent),
    emailReminderSent: !!(b.email_reminder_sent ?? b.emailReminderSent),
    createdAt: b.created_at || b.createdAt,
  };
}

function normManualEntry(b) {
  if (!b) return null;
  return {
    id: b.id, date: b.date, name: b.name || '',
    timeText: b.time_text ?? b.timeText ?? '',
    startMinutes: b.start_minutes ?? b.startMinutes ?? null,
    serviceId: b.service_id ?? b.serviceId ?? '',
    paymentText: b.payment_text ?? b.paymentText ?? '',
    paymentCents: b.payment_cents ?? b.paymentCents ?? null,
    paymentTill: !!(b.payment_till ?? b.paymentTill ?? 0),
    paymentMethod: b.payment_method ?? b.paymentMethod ?? '',
    paymentInteracName: b.payment_interac_name ?? b.paymentInteracName ?? '',
    payment2Text: b.payment2_text ?? b.payment2Text ?? '',
    payment2Cents: b.payment2_cents ?? b.payment2Cents ?? null,
    payment2Till: !!(b.payment2_till ?? b.payment2Till ?? 0),
    payment2Method: b.payment2_method ?? b.payment2Method ?? '',
    payment2InteracName: b.payment2_interac_name ?? b.payment2InteracName ?? '',
    createdAt: b.created_at || b.createdAt,
  };
}

// Normalise member rows to camelCase (same snake_case/camelCase split
// as bookings).
function normMember(m) {
  if (!m) return null;
  return {
    id: m.id,
    name: m.name, phone: m.phone, email: m.email || '',
    joinedDate: m.joined_date || m.joinedDate,
    nextReminderDate: m.next_reminder_date || m.nextReminderDate,
    active: !!(m.active ?? 1),
    renewalReminderSent: !!(m.renewal_reminder_sent ?? m.renewalReminderSent),
    priorHaircuts: m.prior_haircuts ?? m.priorHaircuts ?? 0,
    createdAt: m.created_at || m.createdAt,
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function minutesToTime(m) {
  const h24 = Math.floor(m / 60);
  const mm = String(m % 60).padStart(2, '0');
  const ampm = h24 >= 12 ? 'PM' : 'AM';
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${h12}:${mm} ${ampm}`;
}

// "2026-11-15" -> "Sun, Nov 15, 2026" (noon avoids timezone shifts).
function formatDate(d) {
  const dt = new Date(`${d}T12:00:00`);
  if (isNaN(dt)) return d;
  return new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }).format(dt);
}

// Short date ("Nov 21") for the membership-start reminder, which
// names the start day explicitly ("starting tomorrow on Nov 21").
function formatDateShort(d) {
  const dt = new Date(`${d}T12:00:00`);
  if (isNaN(dt)) return d;
  return new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' }).format(dt);
}

// First name only ("Jashan" from "Jashan painter"). The owner writes
// a reminder word after a client's name in the dashboard ("painter",
// "roofer", "yvr") so he can tell same-named clients apart — that
// word is for his memory only and must never reach the client. Every
// client-facing greeting (SMS and email) uses firstNameOf, so the
// client only ever sees their first name; the dashboard keeps
// showing the full name as the owner wrote it.
function firstNameOf(name) {
  const first = String(name || '').trim().split(/\s+/)[0] || '';
  return first || String(name || '').trim();
}

function timeToMinutes(t) {
  const m = /^(\d{1,2}):(\d{2})\s*(AM|PM)$/i.exec((t || '').trim());
  if (!m) return null;
  let h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 1 || h > 12 || min > 59) return null;
  if (/pm/i.test(m[3]) && h !== 12) h += 12;
  if (/am/i.test(m[3]) && h === 12) h = 0;
  return h * 60 + min;
}

// Owner-written manual-entry time. Accepts what he naturally types —
// "5:30 PM", "5:30pm", "5.30", "530", "17:30", "5" — and normalizes
// to the same "5:30 PM" the appointment rows show, with minutes for
// sorting the row into the day list. No AM/PM means salon hours:
// 9–11 is AM, 12–8 is PM. Blank clears the time. Null = invalid.
function parseManualTime(value) {
  if (typeof value !== 'string') return null;
  const t = value.trim().toLowerCase().replace(/\s+/g, '');
  if (!t) return { timeText: '', startMinutes: null };
  const m = /^(\d{1,2})(?::(\d{2})|\.(\d{2})|(\d{2}))?(am|pm)?$/.exec(t);
  if (!m) return null;
  let h = Number(m[1]);
  const min = Number(m[2] ?? m[3] ?? m[4] ?? 0);
  if (min > 59) return null;
  if (m[5]) {
    if (h < 1 || h > 12) return null;
    if (m[5] === 'pm' && h !== 12) h += 12;
    if (m[5] === 'am' && h === 12) h = 0;
  } else if (h > 12) {
    if (h > 23) return null;
  } else if (h >= 1 && h <= 8) {
    h += 12;
  } else if (h < 9) { // remaining valid hours: 9, 10, 11 AM and 12 PM
    return null;
  }
  const startMinutes = h * 60 + min;
  return { timeText: minutesToTime(startMinutes), startMinutes };
}

// Today's date (YYYY-MM-DD) in the salon timezone.
function todayInSalonTz() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

// Minutes since midnight "now" in the salon timezone. hourCycle h23
// (not hour12:false) so midnight formats as 00, never 24.
function nowMinutesInSalonTz() {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date());
  const [h, m] = parts.split(':').map(Number);
  return h * 60 + m;
}

// True when a date+start is in the past and must never be bookable or
// shown: any past date, or today with a start at or before the current
// time (salon timezone). Future dates are never past.
function isPastSlot(dateStr, startMinutes) {
  const today = todayInSalonTz();
  if (dateStr < today) return true;
  if (dateStr > today) return false;
  return startMinutes <= nowMinutesInSalonTz();
}

// Tomorrow's date (YYYY-MM-DD) in the salon timezone.
function tomorrowInSalonTz() {
  const [y, mo, d] = todayInSalonTz().split('-').map(Number);
  const t = new Date(Date.UTC(y, mo - 1, d + 1));
  return t.toISOString().slice(0, 10);
}

// A date (YYYY-MM-DD) n days after the given date.
function addDays(dateStr, n) {
  const [y, mo, d] = dateStr.split('-').map(Number);
  const t = new Date(Date.UTC(y, mo - 1, d + n));
  return t.toISOString().slice(0, 10);
}

// Membership ($110 for 3 haircuts): members get a reminder text every
// 9 days after joining, telling them to book their next haircut.
// Reminders go ONLY to members — never to other clients.
// A membership lasts ONE MONTH from the join date and finishes when
// all 3 haircuts are used or the month runs out, whichever comes first.
const MEMBERSHIP_REMINDER_DAYS = 9;
const MEMBERSHIP_DURATION_MONTHS = 1;
// Add calendar months to a YYYY-MM-DD date, clamping to the target
// month's last day (Jan 31 + 1 month = Feb 28).
function addMonths(dateStr, n) {
  const [y, mo, d] = dateStr.split('-').map(Number);
  const target = new Date(Date.UTC(y, mo - 1 + n, 1));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  return new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth(), Math.min(d, lastDay))).toISOString().slice(0, 10);
}
function memberExpiryDate(member) { return addMonths(member.joinedDate, MEMBERSHIP_DURATION_MONTHS); }
// Why a membership is finished: 'haircuts' (all 3 used) or 'expired'
// (the month ran out) — null while it is still going.
function memberFinishedReason(member, bookings, today) {
  if (haircutsUsed(member, bookings, today) >= 3) return 'haircuts';
  if ((today || todayInSalonTz()) > memberExpiryDate(member)) return 'expired';
  return null;
}
function memberFinished(member, bookings, today) { return !!memberFinishedReason(member, bookings, today); }
// Services that count as one of the member's 3 haircuts.
const HAIRCUT_SERVICE_IDS = ['skin-fade-haircut', 'haircut-beard', 'membership'];
// Compare phone numbers by their last 10 digits, so "+1 672-..." and
// "672-..." match the same person.
function normalizePhone(p) {
  const digits = String(p || '').replace(/\D/g, '');
  return digits.length > 10 ? digits.slice(-10) : digits;
}
// A phone number Twilio can actually text: North American, 10 digits
// (optionally with a leading 1), returned as E.164 (+1...). Returns
// null for anything else — a mistyped/short number, an empty phone
// (blocked slots have none), or a non-North-American number. Used by
// the 3-hour reminder loop so one bad number can't fail every
// 15-minute run until the appointment passes.
function normalizeSmsPhone(p) {
  const digits = String(p || '').replace(/\D/g, '');
  if (digits.length === 10) return '+1' + digits;
  if (digits.length === 11 && digits[0] === '1') return '+' + digits;
  return null;
}
// Haircuts a member has used: haircuts already done before they were
// added to the list (old clients — walk-ins, not in the booking
// system), plus confirmed, non-blocked bookings inside the membership
// month (join date to expiry date), for a haircut service, matched by
// phone. Only haircuts ALREADY DONE count: a booking counts once its
// appointment day has arrived (date <= today) — a future appointment
// is not one of the 3 until its day comes. A haircut booked after the
// month ran out is not one of the 3 — the client pays for it
// separately. A booking only counts if it was made AFTER the member
// was added: appointments already on the books when the owner adds an
// old client are inside the "haircuts already done" number they typed
// — counting them again would show 3 when they entered 2. (A member
// with no created date keeps the old count.)
function haircutsUsed(member, bookings, today) {
  const prior = member.priorHaircuts ?? member.prior_haircuts ?? 0;
  const phone = normalizePhone(member.phone);
  if (!phone) return prior;
  const since = member.createdAt || member.created_at || '';
  const doneBy = today || todayInSalonTz();
  return prior + bookings.filter((b) =>
    normalizePhone(b.phone) === phone
    && HAIRCUT_SERVICE_IDS.includes(b.serviceId)
    && b.status !== 'cancelled' && !b.blocked
    && b.date >= member.joinedDate
    && b.date <= memberExpiryDate(member)
    && b.date <= doneBy
    && (!since || (b.createdAt || '') >= since)
  ).length;
}

// Weekday (0=Sunday) of a YYYY-MM-DD date.
function weekdayOf(dateStr) {
  const [y, mo, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, mo - 1, d)).getUTCDay();
}

function isValidDate(dateStr) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr || '')) return false;
  const d = new Date(dateStr + 'T00:00:00Z');
  return !isNaN(d) && d.toISOString().slice(0, 10) === dateStr;
}

// A block-time duration (minutes) from the dashboard: a whole number
// of 15-minute steps, 15–480. Returns the minutes, or null when the
// value is missing or invalid.
function parseBlockDuration(value) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 15 || n > 480 || n % 15 !== 0) return null;
  return n;
}

// Slots available for a service on a date, 9 AM–9 PM. Start times
// are PACKED separately inside each free gap. Do NOT union chains
// from every boundary across the whole half-day — that was the
// Dec 11 bug: after an 11:00 Haircut & Beard ending 11:45, the
// opening chain added 12:00/12:30/1:00 to the 11:45 chain,
// recreating 15-minute choices and letting a beard client strand
// 11:45–12:00.
//
// Public website, owner's Dec 11 decision: because most bookings
// are the 45-min Haircut & Beard, nearly every service starts on
// one 45-minute chain from the free gap's start, whatever its own
// duration. After that 11:00 booking, beard/Skin Fade/lineup get
// 11:45, 12:30, 1:15 — not 12:15 — so if a beard takes 12:30, a
// whole 45-min Haircut & Beard still fits at 11:45. Short strict
// services get no extra exact-last-fit start; 45-min and longer
// services keep it (for example Haircut & Beard at 8:15 PM).
// D Tan and Scrub are the owner's explicit exception: he books and
// adjusts those himself, so they keep their old 15-minute grid.
// The authenticated dashboard also keeps the old own-duration grid
// plus exact fit, so the owner can still give a phone client a
// special time. A slot is offered only if the whole service
// finishes by 9 PM, and never in the past
// (past dates offer nothing; for today only slots starting after the
// current time, salon timezone). When the owner edits a booking,
// the slot grid must treat that booking's own time as free —
// otherwise the owner can never re-pick the booking's current slot
// (or move to a time that only clashes with the booking itself),
// especially after changing the service.
// Owner rule (2026-12-16): a manual entry with a written time is a
// real booking of that time — it must not show as available online.
// Manual entries have no service/duration, so each blocks 45 minutes
// (the salon's standard Haircut & Beard length) from its written time.
const MANUAL_BLOCK_MINUTES = 45;
async function manualOccupancies(dateStr) {
  const rows = await store.listManualEntries();
  return rows
    .filter((m) => m.date === dateStr && m.startMinutes !== null && m.startMinutes !== undefined)
    .map((m) => {
      const svc = SERVICES.find((sv) => sv.id === m.serviceId);
      const dur = svc ? svc.duration : MANUAL_BLOCK_MINUTES;
      return { startMinutes: m.startMinutes, endMinutes: m.startMinutes + dur };
    });
}

async function availableSlots(service, dateStr, excludeId, ownerGrid = false) {
  if (weekdayOf(dateStr) === CLOSED_WEEKDAY) return [];
  const taken = [...(await store.listOnDate(dateStr)), ...(await manualOccupancies(dateStr))];
  const D = service.duration;
  const strictPublicGrid = !ownerGrid && !['d-tan', 'scrub', 'blocked'].includes(service.id);
  // D is the TOTAL duration including extras. The non-strict step is
  // the main service's own duration, so D Tan + Scrub keeps the old
  // 15-minute starts and the dashboard stays flexible.
  const step = strictPublicGrid ? 45 : (service.gridDuration || D);
  const allowSnug = !strictPublicGrid || D >= 45;
  const active = taken.filter((b) => !excludeId || String(b.id) !== String(excludeId));

  const candidates = new Set();
  const sorted = [...active].sort((a, b) =>
    a.startMinutes - b.startMinutes || a.endMinutes - b.endMinutes);
  // Build the actual free gaps in each half-day, then pack each gap
  // once. This is the important part: a chain that started at 9 AM
  // must stop at the next booking, not continue on the other side
  // of it alongside the chain starting when that booking ends.
  for (const [segmentStart, segmentEnd] of [
    [OPEN_MINUTES, LUNCH_START_MINUTES],
    [LUNCH_END_MINUTES, CLOSE_MINUTES],
  ]) {
    const gaps = [];
    let cursor = segmentStart;
    for (const b of sorted) {
      const bookingStart = Math.max(b.startMinutes, segmentStart);
      const bookingEnd = Math.min(b.endMinutes, segmentEnd);
      if (bookingEnd <= segmentStart || bookingStart >= segmentEnd || bookingEnd <= bookingStart) continue;
      if (bookingStart > cursor) gaps.push([cursor, bookingStart]);
      cursor = Math.max(cursor, bookingEnd);
    }
    if (cursor < segmentEnd) gaps.push([cursor, segmentEnd]);

    for (const [gapStart, gapEnd] of gaps) {
      for (let s = gapStart; s + D <= gapEnd; s += step) candidates.add(s);
      // Where allowed, one exact fit ending at lunch, closing, or
      // the next booking, so that last usable start is not lost
      // (for example 6:00 PM for a 45-min service before 6:45 PM).
      if (allowSnug) {
        const snug = gapEnd - D;
        if (snug >= gapStart) candidates.add(snug);
      }
    }
  }
  // When editing, the booking's own current start stays pickable
  // even if it was booked before packing.
  if (excludeId) {
    const self = taken.find((b) => String(b.id) === String(excludeId));
    if (self) candidates.add(self.startMinutes);
  }

  const slots = [];
  for (const start of [...candidates].sort((a, b) => a - b)) {
    const end = start + D;
    if (start < OPEN_MINUTES || end > CLOSE_MINUTES) continue;
    if (isPastSlot(dateStr, start)) continue;
    if (overlapsLunch(start, end)) continue;
    const clash = active.some((b) => start < b.endMinutes && end > b.startMinutes);
    if (!clash) slots.push({ time: minutesToTime(start), startMinutes: start, endMinutes: end });
  }
  return slots;
}

// ---------------------------------------------------------------------------
// Email (optional — bookings save even when not configured)
// ---------------------------------------------------------------------------
let mailer = null;
if (process.env.GMAIL_USER && process.env.GMAIL_APP_PASSWORD) {
  try {
    const nodemailer = require('nodemailer');
    mailer = nodemailer.createTransport({
      service: 'gmail',
      auth: { user: process.env.GMAIL_USER, pass: process.env.GMAIL_APP_PASSWORD },
    });
    console.log('Email: Gmail SMTP configured for', process.env.GMAIL_USER);
  } catch (e) {
    console.warn('Email: nodemailer failed to initialise:', e.message);
  }
}
// Resend (preferred when its API key is set): sends from
// bookings@pxcutzz.com once the domain is verified in Resend. No
// Gmail 2-Step / app password needed.
const RESEND_API_KEY = process.env.RESEND_API_KEY || '';
const RESEND_FROM = `"${SALON_NAME}" <bookings@pxcutzz.com>`;
const RESEND_FROM_BOOKINGS = `"${SALON_NAME} bookings" <bookings@pxcutzz.com>`;
function emailIsConfigured() { return !!mailer || !!RESEND_API_KEY; }
if (!emailIsConfigured()) {
  console.log('Email: NOT configured (set RESEND_API_KEY, or GMAIL_USER and GMAIL_APP_PASSWORD). Bookings will still save; emailSent will be false.');
}

// Send one email through Resend's API (built-in fetch, no extra
// dependency). Throws on a non-2xx response so the caller can log it.
async function sendViaResend(mail) {
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: mail.from, to: mail.to, subject: mail.subject, text: mail.text, ...(mail.html ? { html: mail.html } : {}) }),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Resend ${res.status}: ${errText.slice(0, 200)}`);
  }
}

// A line for client emails when the client has taken PXCUTZZ
// membership, so the email mentions the membership and not only the
// appointment (owner's rule). justJoined = they ticked "Join
// membership" on this booking; otherwise they were already a member.
async function membershipEmailLine(booking, justJoined) {
  try {
    const member = await store.findMemberByPhone(booking.phone);
    if (!member || !member.active) return '';
    const expiry = memberExpiryDate(member);
    if (justJoined) {
      return `\n\nYou've also joined the ${SALON_NAME} Membership — 3 haircuts for $110, active from ${formatDate(member.joinedDate)} to ${formatDate(expiry)}.`;
    }
    return `\n\nThis appointment is part of your ${SALON_NAME} Membership (active until ${formatDate(expiry)}).`;
  } catch (_) { return ''; }
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Branded HTML shell for CLIENT emails (Ajay-style, since 2026-12-03):
// dark header with the gold logo, gold kicker, white heading, then a
// details table. rows = [[label, value], ...] with values already
// escaped by the caller. The plain-text body stays as the fallback for
// clients that don't render HTML. Client emails show the start time
// only — never the end time.
function clientEmailHtml({ kicker, heading, firstName, rows, membershipLine, closing }) {
  const rowHtml = rows.map(([label, value]) => `<tr><td style="padding:14px 20px;color:#6b5d3f;border-bottom:1px solid #e8ddc2;">${label}</td><td style="padding:14px 20px;text-align:right;font-weight:bold;border-bottom:1px solid #e8ddc2;">${value}</td></tr>`).join('');
  const memberHtml = membershipLine ? `<p style="padding:0 20px;color:#1d1710;font-size:15px;">${escapeHtml(membershipLine.trim())}</p>` : '';
  return `<!DOCTYPE html><html><body style="margin:0;font-family:Arial,sans-serif;background:#f5efe4;color:#1d1710;"><div style="max-width:520px;margin:0 auto;"><div style="background:#14100c;text-align:center;padding:28px 20px 22px;"><img src="https://pxcutzz.com/photos/logo.png" alt="PXCUTZZ" style="width:84px;height:auto;display:block;margin:0 auto 10px;"><div style="color:#e8c86a;letter-spacing:4px;font-size:12px;">${kicker}</div><div style="color:#ffffff;font-size:22px;font-weight:bold;margin-top:10px;">${heading}</div></div><p style="padding:16px 20px 0;font-size:15px;">Hi ${escapeHtml(firstName)},</p><table style="width:100%;background:#fffaf0;border-collapse:collapse;font-size:15px;">${rowHtml}</table>${memberHtml}<p style="padding:0 20px;color:#1d1710;font-size:15px;">${closing}</p><p style="padding:0 20px;color:#6b5d3f;font-size:13px;">Thanks for booking with PXCUTZZ!</p><p style="text-align:center;padding:14px 20px 24px;font-size:14px;"><a href="https://pxcutzz.com" style="color:#9a7b24;font-weight:bold;">pxcutzz.com</a></p></div></body></html>`;
}

// Owner alert email, Ajay-style branded HTML since 2026-12-03 (owner's
// request): dark header with the gold logo, "You have a new booking",
// and a Service/Date/Time/Customer/Phone/Email table — phone as a
// tap-to-call link, email as a mailto link. The plain-text body stays
// as the fallback.
function hasRealEmail(email) {
  return !!email && email !== 'no-email@pxcutzz.local' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email).trim());
}
async function sendBookingEmails(booking, service, membershipJoined) {
  if (!emailIsConfigured()) return false;
  // booking is the public shape: time/endTime are already formatted
  // strings; startMinutes/endMinutes are NOT present (recomputing them
  // here produced "NaN:NaN AM").
  const when = `${formatDate(booking.date)} at ${booking.time} – ${booking.endTime} (${TZ})`;
  // Clients see the start time only (e.g. 6:00 PM, not 6:00–6:30 PM):
  // the end time is the owner's detail, not the client's.
  const clientWhen = `${formatDate(booking.date)} at ${booking.time} (${TZ})`;
  const membershipLine = await membershipEmailLine(booking, membershipJoined);
  const gmailFrom = `"${SALON_NAME}" <${process.env.GMAIL_USER}>`;
  const clientMail = {
    from: RESEND_API_KEY ? RESEND_FROM : gmailFrom,
    to: booking.email,
    subject: `Your ${SALON_NAME} appointment is booked — ${formatDate(booking.date)}`,
    text: `Hi ${firstNameOf(booking.name)},\n\nYour appointment at ${SALON_NAME} is booked:\n\nService: ${service.name} (${service.priceLabel})\nWhen: ${clientWhen}\nSalon: ${SALON_ADDRESS} — ${SALON_PHONE}${membershipLine}\n\nIf you need to change or cancel, please call ${SALON_PHONE}.\n\nThanks for booking with ${SALON_NAME}!\n\npxcutzz.com`,
    html: clientEmailHtml({
      kicker: 'APPOINTMENT CONFIRMED',
      heading: 'Your appointment is booked',
      firstName: firstNameOf(booking.name),
      rows: [
        ['Service', `${escapeHtml(service.name)} (${escapeHtml(service.priceLabel)})`],
        ['Date', escapeHtml(formatDate(booking.date))],
        ['Time', escapeHtml(booking.time)],
        ['Salon', `${escapeHtml(SALON_ADDRESS)} — ${escapeHtml(SALON_PHONE)}`],
      ],
      membershipLine,
      closing: `If you need to change or cancel, please call <a href="tel:+16725882101" style="color:#1d1710;">${escapeHtml(SALON_PHONE)}</a>.`,
    }),
  };
  const salonMail = {
    from: RESEND_API_KEY ? RESEND_FROM_BOOKINGS : `"${SALON_NAME} bookings" <${process.env.GMAIL_USER}>`,
    to: SALON_EMAIL,
    subject: `New booking: ${service.name} — ${formatDate(booking.date)} ${booking.time} (${booking.name})`,
    text: `New booking at ${SALON_NAME}:\n\nService: ${service.name} (${service.priceLabel}, ${service.duration} min)\nWhen: ${when}\nClient: ${booking.name}\nPhone: ${booking.phone}\nEmail: ${booking.email}\n\nThis booking is confirmed automatically — no action needed. You can view it in the owner dashboard at https://pxcutzz.com/dashboard.\n\npxcutzz.com`,
    html: `<!DOCTYPE html><html><body style="margin:0;font-family:Arial,sans-serif;background:#f5efe4;color:#1d1710;"><div style="max-width:520px;margin:0 auto;"><div style="background:#14100c;text-align:center;padding:28px 20px 22px;"><img src="https://pxcutzz.com/photos/logo.png" alt="PXCUTZZ" style="width:84px;height:auto;display:block;margin:0 auto 10px;"><div style="color:#e8c86a;letter-spacing:4px;font-size:12px;">NEW APPOINTMENT</div><div style="color:#ffffff;font-size:22px;font-weight:bold;margin-top:10px;">You have a new booking</div></div><table style="width:100%;background:#fffaf0;border-collapse:collapse;font-size:15px;"><tr><td style="padding:14px 20px;color:#6b5d3f;border-bottom:1px solid #e8ddc2;">Service</td><td style="padding:14px 20px;text-align:right;font-weight:bold;border-bottom:1px solid #e8ddc2;">${escapeHtml(service.name)} — ${escapeHtml(service.priceLabel)} (${service.duration} min)</td></tr><tr><td style="padding:14px 20px;color:#6b5d3f;border-bottom:1px solid #e8ddc2;">Date</td><td style="padding:14px 20px;text-align:right;font-weight:bold;border-bottom:1px solid #e8ddc2;">${escapeHtml(formatDate(booking.date))}</td></tr><tr><td style="padding:14px 20px;color:#6b5d3f;border-bottom:1px solid #e8ddc2;">Time</td><td style="padding:14px 20px;text-align:right;font-weight:bold;border-bottom:1px solid #e8ddc2;">${escapeHtml(booking.time)} – ${escapeHtml(booking.endTime)}</td></tr><tr><td style="padding:14px 20px;color:#6b5d3f;border-bottom:1px solid #e8ddc2;">Customer</td><td style="padding:14px 20px;text-align:right;font-weight:bold;border-bottom:1px solid #e8ddc2;">${escapeHtml(booking.name)}</td></tr><tr><td style="padding:14px 20px;color:#6b5d3f;border-bottom:1px solid #e8ddc2;">Phone</td><td style="padding:14px 20px;text-align:right;font-weight:bold;border-bottom:1px solid #e8ddc2;"><a href="tel:${escapeHtml((normalizeSmsPhone(booking.phone) || ''))}" style="color:#1d1710;text-decoration:none;">📞 ${escapeHtml(booking.phone)}</a></td></tr><tr><td style="padding:14px 20px;color:#6b5d3f;">Email</td><td style="padding:14px 20px;text-align:right;font-weight:bold;"><a href="mailto:${escapeHtml(booking.email)}" style="color:#1d1710;">${escapeHtml(booking.email)}</a></td></tr></table><p style="padding:4px 20px 20px;color:#6b5d3f;font-size:13px;">This booking is confirmed automatically — no action needed. View it in the owner dashboard at <a href="https://pxcutzz.com/dashboard">pxcutzz.com/dashboard</a>.</p><p style="text-align:center;padding:0 20px 24px;font-size:14px;"><a href="https://pxcutzz.com" style="color:#9a7b24;font-weight:bold;">pxcutzz.com</a></p></div></body></html>`,
  };
  try {
    if (RESEND_API_KEY) {
      if (hasRealEmail(booking.email)) await sendViaResend(clientMail);
      await sendViaResend(salonMail);
    } else {
      if (hasRealEmail(booking.email)) await mailer.sendMail(clientMail);
      await mailer.sendMail(salonMail);
    }
    return true;
  } catch (e) {
    console.error('Email send failed:', e.message);
    return false;
  }
}

// 1-day-before reminder email (client only — the owner gets no booking
// emails about reminders). Same style as the confirmation email:
// start time only, and "please call" instead of "reply to this email".
async function sendReminderEmail(booking, service) {
  if (!emailIsConfigured() || !hasRealEmail(booking.email)) return false;
  const clientWhen = `${formatDate(booking.date)} at ${minutesToTime(booking.startMinutes)} (${TZ})`;
  const membershipLine = await membershipEmailLine(booking, false);
  const gmailFrom = `"${SALON_NAME}" <${process.env.GMAIL_USER}>`;
  const mail = {
    from: RESEND_API_KEY ? RESEND_FROM : gmailFrom,
    to: booking.email,
    subject: `Reminder: your ${SALON_NAME} appointment is tomorrow — ${formatDate(booking.date)}`,
    text: `Hi ${firstNameOf(booking.name)},\n\nThis is a reminder that your appointment at ${SALON_NAME} is tomorrow:\n\nService: ${service.name}${service.priceLabel ? ` (${service.priceLabel})` : ''}\nWhen: ${clientWhen}\nSalon: ${SALON_ADDRESS} — ${SALON_PHONE}${membershipLine}\n\nSee you soon! If you need to change or cancel, please call ${SALON_PHONE}.\n\nThanks for booking with ${SALON_NAME}!\n\npxcutzz.com`,
    html: clientEmailHtml({
      kicker: 'APPOINTMENT REMINDER',
      heading: 'Your appointment is tomorrow',
      firstName: firstNameOf(booking.name),
      rows: [
        ['Service', `${escapeHtml(service.name)}${service.priceLabel ? ` (${escapeHtml(service.priceLabel)})` : ''}`],
        ['Date', escapeHtml(formatDate(booking.date))],
        ['Time', escapeHtml(minutesToTime(booking.startMinutes))],
        ['Salon', `${escapeHtml(SALON_ADDRESS)} — ${escapeHtml(SALON_PHONE)}`],
      ],
      membershipLine,
      closing: `See you soon! If you need to change or cancel, please call <a href="tel:+16725882101" style="color:#1d1710;">${escapeHtml(SALON_PHONE)}</a>.`,
    }),
  };
  try {
    if (RESEND_API_KEY) await sendViaResend(mail);
    else await mailer.sendMail(mail);
    return true;
  } catch (e) {
    console.error('Reminder email send failed:', e.message);
    return false;
  }
}

// Reschedule email (client only — the owner makes the change in the
// dashboard, so they need no email about their own action). Same style
// as the confirmation email: start time only, "please call" instead
// of "reply to this email". oldDate/oldStartMinutes describe the
// appointment before the change.
async function sendRescheduleEmail(booking, service, oldDate, oldStartMinutes) {
  if (!emailIsConfigured() || !hasRealEmail(booking.email)) return false;
  const newWhen = `${formatDate(booking.date)} at ${minutesToTime(booking.startMinutes)} (${TZ})`;
  const oldWhen = `${formatDate(oldDate)} at ${minutesToTime(oldStartMinutes)} (${TZ})`;
  const membershipLine = await membershipEmailLine(booking, false);
  const gmailFrom = `"${SALON_NAME}" <${process.env.GMAIL_USER}>`;
  const mail = {
    from: RESEND_API_KEY ? RESEND_FROM : gmailFrom,
    to: booking.email,
    subject: `Your ${SALON_NAME} appointment has been rescheduled — ${formatDate(booking.date)}`,
    text: `Hi ${firstNameOf(booking.name)},\n\nYour appointment at ${SALON_NAME} has been rescheduled:\n\nService: ${service.name}${service.priceLabel ? ` (${service.priceLabel})` : ''}\nWas: ${oldWhen}\nNow: ${newWhen}\nSalon: ${SALON_ADDRESS} — ${SALON_PHONE}${membershipLine}\n\nSee you soon! If you need to change or cancel, please call ${SALON_PHONE}.\n\nThanks for booking with ${SALON_NAME}!\n\npxcutzz.com`,
    html: clientEmailHtml({
      kicker: 'APPOINTMENT RESCHEDULED',
      heading: 'Your appointment has been rescheduled',
      firstName: firstNameOf(booking.name),
      rows: [
        ['Service', `${escapeHtml(service.name)}${service.priceLabel ? ` (${escapeHtml(service.priceLabel)})` : ''}`],
        ['Was', escapeHtml(oldWhen)],
        ['Now', escapeHtml(newWhen)],
        ['Salon', `${escapeHtml(SALON_ADDRESS)} — ${escapeHtml(SALON_PHONE)}`],
      ],
      membershipLine,
      closing: `See you soon! If you need to change or cancel, please call <a href="tel:+16725882101" style="color:#1d1710;">${escapeHtml(SALON_PHONE)}</a>.`,
    }),
  };
  try {
    if (RESEND_API_KEY) await sendViaResend(mail);
    else await mailer.sendMail(mail);
    return true;
  } catch (e) {
    console.error('Reschedule email send failed:', e.message);
    return false;
  }
}

// Cancellation email (client only, same style as above).
async function sendCancelEmail(booking, service) {
  if (!emailIsConfigured() || !hasRealEmail(booking.email)) return false;
  const when = `${formatDate(booking.date)} at ${minutesToTime(booking.startMinutes)} (${TZ})`;
  const membershipLine = await membershipEmailLine(booking, false);
  const gmailFrom = `"${SALON_NAME}" <${process.env.GMAIL_USER}>`;
  const mail = {
    from: RESEND_API_KEY ? RESEND_FROM : gmailFrom,
    to: booking.email,
    subject: `Your ${SALON_NAME} appointment has been cancelled — ${formatDate(booking.date)}`,
    text: `Hi ${firstNameOf(booking.name)},\n\nYour appointment at ${SALON_NAME} has been cancelled:\n\nService: ${service.name}${service.priceLabel ? ` (${service.priceLabel})` : ''}\nWhen: ${when}\nSalon: ${SALON_ADDRESS} — ${SALON_PHONE}${membershipLine}\n\nIf you'd like to book again, visit pxcutzz.com or call ${SALON_PHONE}.\n\nThanks for booking with ${SALON_NAME}!\n\npxcutzz.com`,
    html: clientEmailHtml({
      kicker: 'APPOINTMENT CANCELLED',
      heading: 'Your appointment has been cancelled',
      firstName: firstNameOf(booking.name),
      rows: [
        ['Service', `${escapeHtml(service.name)}${service.priceLabel ? ` (${escapeHtml(service.priceLabel)})` : ''}`],
        ['Date', escapeHtml(formatDate(booking.date))],
        ['Time', escapeHtml(minutesToTime(booking.startMinutes))],
        ['Salon', `${escapeHtml(SALON_ADDRESS)} — ${escapeHtml(SALON_PHONE)}`],
      ],
      membershipLine,
      closing: `If you'd like to book again, visit <a href="https://pxcutzz.com" style="color:#1d1710;">pxcutzz.com</a> or call <a href="tel:+16725882101" style="color:#1d1710;">${escapeHtml(SALON_PHONE)}</a>.`,
    }),
  };
  try {
    if (RESEND_API_KEY) await sendViaResend(mail);
    else await mailer.sendMail(mail);
    return true;
  } catch (e) {
    console.error('Cancel email send failed:', e.message);
    return false;
  }
}

// ---------------------------------------------------------------------------
// SMS via Twilio (optional — everything still works when not configured)
// ---------------------------------------------------------------------------
// The client only initialises when all three env vars are set. The
// account SID / auth token / phone number are NEVER written to code,
// logs or responses — they live in Render env vars only.
let smsClient = null;
const SMS_FROM = process.env.TWILIO_PHONE_NUMBER || '';
if (process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && SMS_FROM) {
  try {
    const twilio = require('twilio');
    smsClient = twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN);
    console.log('SMS: Twilio configured, sending from', SMS_FROM);
  } catch (e) {
    console.warn('SMS: twilio failed to initialise:', e.message);
  }
} else {
  console.log('SMS: NOT configured (set TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN and TWILIO_PHONE_NUMBER). Bookings will still save; no texts will be sent.');
}

// Send one SMS. Returns true on success, false otherwise — never throws,
// so callers can fire-and-forget without risking the booking response.
let lastSmsError = null;
async function sendSms(to, body) {
  if (!smsClient) return false;
  try {
    await smsClient.messages.create({ from: SMS_FROM, to, body });
    return true;
  } catch (e) {
    // Keep only Twilio's error code/message for diagnosis — never the number.
    lastSmsError = { code: e.code || null, message: String(e.message || '').slice(0, 200) };
    console.error('SMS send failed:', lastSmsError.code, lastSmsError.message);
    return false;
  }
}

// Membership messages go by EMAIL (owner, 2026-12-17): welcome,
// 9-day nudge, renewal and starting-tomorrow are all email; the only
// membership text left is the 3-hour appointment reminder, which
// every client gets. Address = member's saved email, else their
// latest booking email by phone.
async function sendMemberEmail(member, { subject, heading, lines }) {
  return false; // PAUSED 2027-01-01 owner: no membership emails for now
  if (!emailIsConfigured()) return false;
  let to = hasRealEmail(member.email) ? member.email.trim() : '';
  if (!to) {
    try {
      const bookings = await store.list();
      const mine = bookings.filter((b) => normalizePhone(b.phone) === normalizePhone(member.phone) && hasRealEmail(b.email));
      if (mine.length) to = mine[mine.length - 1].email;
    } catch (_) { /* no address found below */ }
  }
  if (!to) return false;
  const gmailFrom = `"${SALON_NAME}" <${process.env.GMAIL_USER}>`;
  const mail = {
    from: RESEND_API_KEY ? RESEND_FROM : gmailFrom,
    to,
    subject,
    text: `Hi ${firstNameOf(member.name)},\n\n${lines.join('\n\n')}\n\nBook online at pxcutzz.com or call ${SALON_PHONE}.\n\nThanks for being a ${SALON_NAME} member!\n\npxcutzz.com`,
    html: clientEmailHtml({
      kicker: 'PXCUTZZ MEMBERSHIP',
      heading,
      firstName: firstNameOf(member.name),
      rows: [
        ['Membership', '3 haircuts for $110'],
        ['Salon', `${escapeHtml(SALON_ADDRESS)} — ${escapeHtml(SALON_PHONE)}`],
      ],
      membershipLine: lines.join(' '),
      closing: `Book online at <a href="https://pxcutzz.com" style="color:#1d1710;">pxcutzz.com</a> or call <a href="tel:+16725882101" style="color:#1d1710;">${escapeHtml(SALON_PHONE)}</a>.`,
    }),
  };
  try {
    if (RESEND_API_KEY) await sendViaResend(mail);
    else await mailer.sendMail(mail);
    return true;
  } catch (e) {
    console.error('Member email failed:', e.message);
    return false;
  }
}

// Membership welcome email: start + expiry dates. Sent when a member
// joins — booking join, dashboard Add, or Reactivate. Fire-and-forget.
function sendMembershipWelcomeEmail(member) {
  const expiry = memberExpiryDate(member);
  sendMemberEmail(member, {
    subject: `Welcome to the ${SALON_NAME} Membership`,
    heading: 'Welcome to the membership!',
    lines: [`Your membership is active from ${formatDate(member.joinedDate)} to ${formatDate(expiry)} — 3 haircuts for $110.`],
  }).catch((e) => console.error('Membership welcome email failed:', e.message));
}

// Confirmation text for a booking the OWNER makes on the dashboard:
// the client didn't book it themselves, so they get a text telling
// them about the appointment (online self-bookings still get email
// only — the confirmation text stays off there, per the owner's
// 2026-11-16 decision). Ajay-style format since 2026-12-03 (owner's
// request): date/time/service on their own lines, salon address, call
// number, "do not reply" line. Returns true when the text went out.
async function sendDashboardBookingSms(booking, service) {
  if (!booking.phone) return false;
  // Short, no emoji (owner, 2026-12-18): one SMS segment only, so
  // Twilio charges once per text instead of 3x.
  const body = `PXCUTZZ: Hi ${firstNameOf(booking.name)}, booking confirmed - ${service.name}, ${formatDateShort(booking.date)} at ${minutesToTime(booking.startMinutes)}. 9385 120 St Unit 102 Surrey. Call 6725882101. pxcutzz.com`;
  return sendSms(booking.phone, body);
}

// Booking confirmation texts were removed 2026-11-16 at the owner's
// request: clients now get a confirmation email instead, and only the
// 3-hour reminder still goes by SMS. Membership texts (welcome,
// 9-day and renewal reminders) are unchanged.

// ---------------------------------------------------------------------------
// App
// ---------------------------------------------------------------------------
const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public'), {
  // Booking code must never be stale on a client's phone: a cached
  // app.js from before a fix looks like the site is broken (the date
  // picker stops working) with no visible cause. Photos stay cached.
  setHeaders(res, filePath) {
    if (/\.(html|js|css)$/.test(filePath)) res.setHeader('Cache-Control', 'no-store');
  },
}));

function publicBooking(b) {
  return {
    id: b.id,
    serviceId: b.service_id || b.serviceId,
    serviceName: b.service_name || b.serviceName,
    date: b.date,
    startMinutes: b.startMinutes,
    endMinutes: b.endMinutes,
    time: minutesToTime(b.startMinutes),
    endTime: minutesToTime(b.endMinutes),
    name: b.name, phone: b.phone, email: b.email,
    status: b.status, emailSent: !!b.emailSent,
    notes: b.notes || '', blocked: !!b.blocked,
    addons: parseStoredAddons(b.addons),
    priceLabel: b.blocked ? '' : bookingServiceDisplay(b).priceLabel,
    reminderSent: !!b.reminderSent,
    emailReminderSent: !!b.emailReminderSent,
    createdAt: b.created_at || b.createdAt,
  };
}

// Authenticated dashboard shape. Keep this separate from
// publicBooking(): actual money entered by the owner must never be
// present in a public booking response or any public API.
function paymentAdminFields(b) {
  const paymentMethod = PAYMENT_METHODS.includes(b.paymentMethod) ? b.paymentMethod : '';
  const payment2Method = PAYMENT_METHODS.includes(b.payment2Method) ? b.payment2Method : '';
  return {
    paymentText: b.paymentText || '',
    paymentCents: b.paymentCents ?? null,
    // paymentTill records Till in the amount text only;
    // paymentTillEffective is the one deduction rule for totals.
    paymentTill: !!b.paymentTill,
    paymentMethod,
    paymentInteracName: b.paymentInteracName || '',
    paymentPending: paymentMethod === 'Pending',
    // Interac name is memory only and deliberately not parsed here.
    paymentTillEffective: !!b.paymentTill || paymentMethod === 'Till',
    // Split payment: second amount/type beside the first, same rules
    // (e.g. 35 Cash + 10 Pending, or the leftover on Koho/Interac/Till).
    payment2Text: b.payment2Text || '',
    payment2Cents: b.payment2Cents ?? null,
    payment2Till: !!b.payment2Till,
    payment2Method,
    payment2InteracName: b.payment2InteracName || '',
    payment2Pending: payment2Method === 'Pending',
    payment2TillEffective: !!b.payment2Till || payment2Method === 'Till',
  };
}
function adminBooking(b) {
  return { ...publicBooking(b), ...paymentAdminFields(b) };
}
// Manual entry (time + name + money, dashboard/admin only).
function adminManualEntry(b) {
  return { id: b.id, date: b.date, name: b.name || '', time: b.timeText ?? b.time_text ?? '', startMinutes: b.startMinutes ?? b.start_minutes ?? null, serviceId: b.serviceId ?? b.service_id ?? '', manual: true, ...paymentAdminFields(b) };
}

function secretEquals(given, expected) {
  if (!given || !expected) return false;
  const a = Buffer.from(String(given));
  const b = Buffer.from(String(expected));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function requireAdmin(req, res, next) {
  if (!ADMIN_TOKEN) return next();
  const token = req.query.token || req.headers['x-admin-token'];
  if (secretEquals(token, ADMIN_TOKEN)) return next();
  return res.status(401).json({ error: 'Admin token required. Set it in the Manage view.' });
}

// Reminder endpoints only: the separate reminder secret, or the admin
// token (owner testing). The reminder secret opens nothing else —
// bookings, members, payments and the dashboard stay admin-only.
function requireReminder(req, res, next) {
  if (secretEquals(req.headers['x-reminder-secret'], REMINDER_SECRET)) return next();
  if (!ADMIN_TOKEN) return next();
  const token = req.query.token || req.headers['x-admin-token'];
  if (secretEquals(token, ADMIN_TOKEN)) return next();
  return res.status(401).json({ error: 'Reminder secret required.' });
}

app.get('/api/health', (req, res) => res.json({
  ok: true, salon: SALON_NAME, storage: store.kind,
  emailConfigured: emailIsConfigured(), smsConfigured: !!smsClient, adminProtected: !!ADMIN_TOKEN, reminderSecretConfigured: !!REMINDER_SECRET,
}));

app.get('/api/info', (req, res) => res.json({
  salon: SALON_NAME, phone: SALON_PHONE, email: SALON_EMAIL, address: SALON_ADDRESS,
  timezone: TZ, hours: OPENING_HOURS,
  services: SERVICES,
}));

app.get('/api/services', (req, res) => res.json(SERVICES));

app.get('/api/slots', async (req, res) => {
  const { date, serviceId, duration, excludeId, addons } = req.query;
  // Blocking a time: the owner sets the length, so the slot grid is
  // built for that duration instead of a service's. Blocked time has
  // no customer and no extras.
  let service = null;
  if (duration !== undefined && duration !== '') {
    if (hasAddonInput(addons)) return res.status(400).json({ error: 'Blocked time cannot have add-ons.' });
    const blockDuration = parseBlockDuration(duration);
    if (blockDuration === null) return res.status(400).json({ error: 'Duration must be 15–480 minutes, in 15-minute steps.' });
    service = { id: 'blocked', name: 'Blocked', duration: blockDuration, addons: [] };
  } else {
    const main = SERVICES.find((s) => s.id === serviceId);
    if (!main) return res.status(400).json({ error: 'Unknown service.' });
    const addonIds = validateAddons(addons, main.id);
    if (addonIds === null) return res.status(400).json({ error: 'Please choose valid add-ons.' });
    service = combinedService(main, addonIds);
  }
  if (!isValidDate(date)) return res.status(400).json({ error: 'Date must be YYYY-MM-DD.' });
  if (date < todayInSalonTz()) return res.status(400).json({ error: 'Please pick today or a future date.' });
  if (weekdayOf(date) === CLOSED_WEEKDAY)
    return res.json({ date, closed: true, message: 'The salon is closed on Tuesdays.', slots: [] });
  if (await store.isBlocked(date))
    return res.json({ date, closed: true, blocked: true, message: 'The salon is closed on this day.', slots: [] });
  // Only the authenticated dashboard may ask for the flexible owner
  // grid. The flag alone is not enough, and the public form never
  // sends it — including on the owner's own phone, where an admin
  // token may also be saved.
  const token = req.query.token || req.headers['x-admin-token'];
  const ownerGrid = req.query.ownerGrid === '1' && (!ADMIN_TOKEN || token === ADMIN_TOKEN);
  res.json({
    date, closed: false, serviceName: service.name, priceLabel: service.priceLabel || '',
    addons: service.addons || [], slots: await availableSlots(service, date, excludeId, ownerGrid),
  });
});

app.post('/api/bookings', async (req, res) => {
  const { serviceId, date, time, name, phone, email, notes, blocked, joinMembership, duration, addons } = req.body || {};
  // "Block this time (no customer)" — an owner-only action. The public
  // booking form must never be able to create a blocked slot, so a
  // blocked request needs the same valid admin token as the other
  // admin endpoints (requireAdmin's rule, applied inline here because
  // this endpoint is otherwise public).
  const isBlockedBooking = !!blocked;
  // A booking made from the dashboard carries the admin token (the
  // dashboard sends it on every request; the public form never does).
  // The owner books it for the client, so the client gets a text.
  const isDashboardBooking = !!ADMIN_TOKEN && (req.query.token || req.headers['x-admin-token']) === ADMIN_TOKEN;
  const mainService = SERVICES.find((s) => s.id === serviceId);
  if (!mainService && !isBlockedBooking) return res.status(400).json({ error: 'Please choose a service.' });
  if (isBlockedBooking && hasAddonInput(addons))
    return res.status(400).json({ error: 'Blocked time cannot have add-ons.' });
  const addonIds = isBlockedBooking ? [] : validateAddons(addons, mainService.id);
  if (addonIds === null) return res.status(400).json({ error: 'Please choose valid add-ons.' });
  // Effective combo for duration, price and every message. Its id is
  // still the main serviceId, so membership counting is unchanged.
  const service = isBlockedBooking ? null : combinedService(mainService, addonIds);
  // A blocked slot has no service — the owner sets how long to block
  // (default 30 min). A regular booking's length is its service's.
  let blockDuration = 30;
  if (isBlockedBooking && duration !== undefined && duration !== '') {
    blockDuration = parseBlockDuration(duration);
    if (blockDuration === null) return res.status(400).json({ error: 'Duration must be 15–480 minutes, in 15-minute steps.' });
  }
  const apptDuration = isBlockedBooking ? blockDuration : service.duration;
  if (isBlockedBooking && ADMIN_TOKEN) {
    const token = req.query.token || req.headers['x-admin-token'];
    if (token !== ADMIN_TOKEN) {
      return res.status(401).json({ error: 'Admin token required. Set it in the Manage view.' });
    }
  }
  if (!isValidDate(date) || date < todayInSalonTz())
    return res.status(400).json({ error: 'Please pick today or a future date.' });
  if (weekdayOf(date) === CLOSED_WEEKDAY)
    return res.status(400).json({ error: 'The salon is closed on Tuesdays.' });
  if (await store.isBlocked(date))
    return res.status(400).json({ error: 'The salon is closed on that day.' });
  const startMinutes = timeToMinutes(time);
  if (startMinutes === null) return res.status(400).json({ error: 'Please choose a valid time slot.' });
  if (startMinutes < OPEN_MINUTES || startMinutes + apptDuration > CLOSE_MINUTES)
    return res.status(400).json({ error: 'That time is outside opening hours (9:00 AM – 9:00 PM).' });
  // Daily lunch break: no booking may overlap 2:00–2:30 PM.
  if (overlapsLunch(startMinutes, startMinutes + apptDuration))
    return res.status(400).json({ error: 'The salon is on lunch break 2:00–2:30 PM. Please pick another slot.' });
  // A past slot can never be booked, even by a direct API call — the
  // slot list hides it, and this rejects it too.
  if (isPastSlot(date, startMinutes))
    return res.status(400).json({ error: 'That time has already passed. Please pick a later slot.' });
  // A blocked slot has no customer, so name/phone/email don't apply.
  if (!isBlockedBooking) {
    if (!name || !String(name).trim()) return res.status(400).json({ error: 'Please enter your name.' });
    if (!phone || !String(phone).trim()) return res.status(400).json({ error: 'Please enter your phone number.' });
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email).trim()))
      return res.status(400).json({ error: 'Please enter a valid email address.' });
  }
  const cleanNotes = String(notes || '').trim().slice(0, 500);

  const endMinutes = startMinutes + apptDuration;
  const dayBookings = await store.listOnDate(date);
  const clash = [...dayBookings, ...(await manualOccupancies(date))]
    .some((b) => startMinutes < b.endMinutes && endMinutes > b.startMinutes);
  if (clash) return res.status(409).json({ error: 'Sorry, that time was just taken. Please pick another slot.' });
  // One booking per phone number per day, same service only
  // (owner's rule, 2026-11-17; exception 2026-11-18): the same number
  // cannot book the SAME service twice on the same day, but a second
  // booking for a DIFFERENT service is allowed. Extras count too, so
  // D Tan cannot be duplicated as an extra and then booked again on
  // its own. Cancelled bookings don't block (listOnDate excludes
  // them), and blocked slots have no customer, so they never match.
  if (!isBlockedBooking) {
    const selectedIds = new Set([service.id, ...addonIds]);
    const alreadyBooked = dayBookings.some(
      (b) => b.serviceId !== 'blocked' && !b.blocked &&
        normalizePhone(b.phone) === normalizePhone(phone) &&
        [b.serviceId, ...parseStoredAddons(b.addons)].some((id) => selectedIds.has(id))
    );
    if (alreadyBooked) return res.status(400).json({ error: 'This phone number already has an appointment on this day. To change or cancel, please call 6725882101.' });
  }

  let row;
  try {
    row = await store.insert({
      serviceId: isBlockedBooking ? 'blocked' : service.id, serviceName: isBlockedBooking ? 'Blocked' : service.name, date, startMinutes, endMinutes,
      name: isBlockedBooking ? '' : String(name).trim(),
      phone: isBlockedBooking ? '' : String(phone).trim(),
      email: isBlockedBooking ? '' : String(email).trim().toLowerCase(),
      emailSent: false,
      notes: cleanNotes,
      blocked: isBlockedBooking,
      addons: addonIds,
    });
  } catch (e) {
    if (isBookingClashError(e)) {
      return res.status(409).json({ error: 'Sorry, that time was just taken. Please pick another slot.' });
    }
    throw e;
  }
  const saved = publicBooking(row);
  // A blocked slot is not a customer booking: no confirmation email,
  // no SMS — it just occupies the time.
  if (isBlockedBooking) {
    return res.status(201).json({
      booking: saved,
      emailSent: false,
      emailNote: 'Time blocked — no customer booking, so no confirmation was sent.',
    });
  }
  // Membership join: a client ticking "Join membership" while booking
  // is recorded as a member (join date = today, first reminder 9 days
  // later). A phone number that is already a member is kept as-is —
  // no duplicate member, no restarted reminder cycle.
  let membershipJoined = false;
  if (joinMembership) {
    const existing = await store.findMemberByPhone(saved.phone);
    if (!existing) {
      const today = todayInSalonTz();
      await store.insertMember({
        name: saved.name, phone: saved.phone, email: saved.email,
        joinedDate: today, nextReminderDate: addDays(today, MEMBERSHIP_REMINDER_DAYS),
        // Created at the same moment as the booking, so this booking
        // counts as the member's first haircut once its day arrives
        // (see haircutsUsed — future appointments don't count yet).
        createdAt: saved.createdAt,
      });
      membershipJoined = true;
      // Welcome text with the membership start + expiry dates.
      sendMembershipWelcomeEmail({ name: saved.name, phone: saved.phone, email: saved.email, joinedDate: today });
    }
  }
  const emailSent = await sendBookingEmails(saved, service, membershipJoined);
  if (emailSent) {
    // best-effort flag update (works on every backend); the emails did
    // go out either way, so a failure here never fails the booking.
    try { await store.markEmailSent(row.id); saved.emailSent = true; } catch (_) { /* flag stays false */ }
  }
  saved.emailSent = emailSent;
  // Dashboard bookings: the owner books it for the client, so the
  // client gets a confirmation text. A failed text never fails the
  // booking. Online self-bookings still get email only.
  let smsSent = false;
  if (isDashboardBooking && saved.phone) {
    smsSent = await sendDashboardBookingSms(saved, service);
  }
  // Online bookings (members included) get email confirmation only —
  // owner confirmed 2026-12-17 after briefly considering a member
  // confirmation text: "Koina email hi rhn do."
  // No booking confirmation text for online self-bookings (removed
  // 2026-11-16 at the owner's request) — the confirmation email above
  // is the confirmation, and the 3-hour reminder SMS still goes out
  // via /api/reminders/send-due. Dashboard bookings are the exception:
  // the owner books for the client, so the client gets a text (above).
  // No renewal text here: renewal texts go ONCE, from the daily 9 AM
  // member-reminders run only (see sendRenewalRemindersIfDue). They
  // used to fire from every booking creation too, so a member whose
  // month had run out could get one at any hour — e.g. 2:04 AM when
  // another client's booking was created. The daily run still covers
  // every finished member, including a 3rd haircut finishing the
  // membership — the renewal text just arrives the next morning.
  res.status(201).json({
    booking: saved,
    emailSent,
    smsSent,
    emailNote: emailSent
      ? 'Confirmation email sent to the client and an alert sent to the salon.'
      : 'We could not send a confirmation email. To change or cancel call 6725882101.',
    membershipJoined,
  });
});

app.get('/api/bookings', requireAdmin, async (req, res) => {
  res.json((await store.list()).map(adminBooking));
});

app.post('/api/bookings/:id/confirm', requireAdmin, async (req, res) => {
  let row;
  try {
    row = await store.confirm(req.params.id);
  } catch (e) {
    if (isBookingClashError(e)) {
      return res.status(409).json({ error: 'That time is already taken. Please pick another slot.' });
    }
    throw e;
  }
  if (!row) return res.status(404).json({ error: 'Booking not found.' });
  res.json(adminBooking(row));
});

// Mark a booking completed. Completed bookings still block their slot.
app.post('/api/bookings/:id/complete', requireAdmin, async (req, res) => {
  const row = await store.complete(req.params.id);
  if (!row) return res.status(404).json({ error: 'Booking not found.' });
  res.json(adminBooking(row));
});

// Parse a partial payment update (first and/or split second payment).
// Only fields actually sent are written, so saving one control can
// never wipe another; an Interac name stays stored if the type is
// switched away and back.
function parsePaymentUpdate(body) {
  const prefixes = ['payment', 'payment2'];
  const hasAny = prefixes.some((prefix) =>
    ['Text', 'Method', 'InteracName'].some((suffix) =>
      Object.prototype.hasOwnProperty.call(body, prefix + suffix)));
  if (!hasAny) return { error: 'Enter a payment amount, type, or Interac name.' };
  const update = {};
  for (const prefix of prefixes) {
    if (Object.prototype.hasOwnProperty.call(body, `${prefix}Text`)) {
      const payment = parsePaymentInput(body[`${prefix}Text`]);
      if (!payment) return { error: 'Enter an amount like 45, $45.50, or 47.5 Till.' };
      update[`${prefix}Text`] = payment.paymentText;
      update[`${prefix}Cents`] = payment.paymentCents;
      update[`${prefix}Till`] = payment.paymentTill;
    }
    if (Object.prototype.hasOwnProperty.call(body, `${prefix}Method`)) {
      const paymentMethod = parsePaymentMethod(body[`${prefix}Method`]);
      if (paymentMethod === null)
        return { error: 'Choose Till, Cash, Koho, Scotia, Interac, or Pending.' };
      update[`${prefix}Method`] = paymentMethod;
    }
    if (Object.prototype.hasOwnProperty.call(body, `${prefix}InteracName`)) {
      const paymentInteracName = parsePaymentInteracName(body[`${prefix}InteracName`]);
      if (paymentInteracName === null)
        return { error: `Interac name must be ${MAX_PAYMENT_INTERAC_NAME_LENGTH} characters or less.` };
      update[`${prefix}InteracName`] = paymentInteracName;
    }
  }
  return { update };
}

// Save the actual money for one appointment (dashboard only). This is
// deliberately a separate admin endpoint: it validates the owner's
// text on the server, updates payment fields only, and sends no email
// or SMS. A blank sent field clears only that field. Blocked/cancelled rows have no
// payment field and cannot be given one.
app.post('/api/bookings/:id/payment', requireAdmin, async (req, res) => {
  const all = await store.list();
  const existing = all.find((b) => String(b.id) === String(req.params.id));
  if (!existing) return res.status(404).json({ error: 'Booking not found.' });
  if (existing.blocked || existing.status === 'cancelled')
    return res.status(400).json({ error: 'This appointment cannot have a payment.' });
  const parsed = parsePaymentUpdate(req.body || {});
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  const update = parsed.update;
  const row = await store.update(existing.id, update);
  if (!row) return res.status(404).json({ error: 'Booking not found.' });
  res.json(adminBooking(row));
});

// Manual entries (dashboard only): last-minute walk-in/call clients
// recorded with just a name and money — no slot is blocked, no
// phone/service/reminder/membership, only the Day total counts them.
app.get('/api/manual-entries', requireAdmin, async (req, res) => {
  res.json((await store.listManualEntries()).map(adminManualEntry));
});
app.post('/api/manual-entries', requireAdmin, async (req, res) => {
  const date = (req.body || {}).date;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || ''))
    return res.status(400).json({ error: 'Pick a date first.' });
  const row = await store.insertManualEntry(date);
  res.json(adminManualEntry(row));
});
app.post('/api/manual-entries/:id', requireAdmin, async (req, res) => {
  const body = req.body || {};
  const update = {};
  if (Object.prototype.hasOwnProperty.call(body, 'name')) {
    if (typeof body.name !== 'string' || body.name.trim().length > 80)
      return res.status(400).json({ error: 'Name must be 80 characters or less.' });
    update.name = body.name.trim().replace(/\s+/g, ' ');
  }
  if (Object.prototype.hasOwnProperty.call(body, 'time')) {
    const parsedTime = parseManualTime(body.time);
    if (!parsedTime)
      return res.status(400).json({ error: 'Write the time like 5:30 PM.' });
    update.timeText = parsedTime.timeText;
    update.startMinutes = parsedTime.startMinutes;
  }
  if (Object.prototype.hasOwnProperty.call(body, 'serviceId')) {
    if (body.serviceId !== '' && !SERVICES.some((sv) => sv.id === body.serviceId))
      return res.status(400).json({ error: 'Pick a service from the list.' });
    update.serviceId = body.serviceId;
  }
  const hasPayment = ['payment', 'payment2'].some((prefix) =>
    ['Text', 'Method', 'InteracName'].some((suffix) =>
      Object.prototype.hasOwnProperty.call(body, prefix + suffix)));
  if (hasPayment) {
    const parsed = parsePaymentUpdate(body);
    if (parsed.error) return res.status(400).json({ error: parsed.error });
    Object.assign(update, parsed.update);
  }
  if (!Object.keys(update).length)
    return res.status(400).json({ error: 'Enter a time, name, service, or payment.' });
  const row = await store.updateManualEntry(req.params.id, update);
  if (!row) return res.status(404).json({ error: 'Manual entry not found.' });
  res.json(adminManualEntry(row));
});
app.post('/api/manual-entries/:id/delete', requireAdmin, async (req, res) => {
  await store.deleteManualEntry(req.params.id);
  res.json({ ok: true });
});

// Owner-edited Day total adjustments (dashboard only, admin-only).
// The dashboard sends the difference between the final total the
// owner wants and the calculated appointment-payment total, in
// integer ten-thousandths of a dollar; 0 resets/deletes the date.
app.get('/api/day-payment-adjustments', requireAdmin, async (req, res) => {
  const adjustments = {};
  for (const row of await store.listDayPaymentAdjustments()) {
    if (row && typeof row.date === 'string' && Number.isInteger(row.adjustmentUnits)
      && row.adjustmentUnits !== 0) adjustments[row.date] = row.adjustmentUnits;
  }
  res.json({ adjustments });
});

app.post('/api/day-payment-adjustments', requireAdmin, async (req, res) => {
  const body = req.body || {};
  if (!isValidDate(body.date))
    return res.status(400).json({ error: 'Date must be YYYY-MM-DD.' });
  const adjustmentUnits = parseDayPaymentAdjustmentUnits(body.adjustmentUnits);
  if (adjustmentUnits === null)
    return res.status(400).json({ error: 'Enter a valid day total.' });
  const saved = await store.setDayPaymentAdjustment(body.date, adjustmentUnits);
  res.json({ date: saved.date, adjustmentUnits: saved.adjustmentUnits });
});

// Cancel a booking. Cancelled bookings no longer block their slot
// (listOnDate excludes them), so the time becomes bookable again.
// The client gets a cancellation email (the owner does the cancelling
// in the dashboard, so they need no email about it). Cancelling an
// already-cancelled booking sends nothing — no double email.
app.post('/api/bookings/:id/cancel', requireAdmin, async (req, res) => {
  const all = await store.list();
  const existing = all.find((b) => String(b.id) === String(req.params.id));
  if (!existing) return res.status(404).json({ error: 'Booking not found.' });
  if (existing.status === 'cancelled') return res.json(adminBooking(existing));
  const row = await store.cancel(req.params.id);
  if (!row) return res.status(404).json({ error: 'Booking not found.' });
  let emailSent = false;
  if (!row.blocked && row.email) {
    const service = bookingServiceDisplay(row);
    emailSent = await sendCancelEmail(row, service);
  }
  res.json({ ...adminBooking(row), cancelEmailSent: emailSent });
});

// Edit a booking (owner). Validates exactly like creation: service
// exists, date valid and not in the past, not Tuesday, not a blocked
// day, time valid and within opening hours, and no clash with other
// (non-cancelled) bookings — excluding the booking itself.
app.put('/api/bookings/:id', requireAdmin, async (req, res) => {
  const all = await store.list();
  const existing = all.find((b) => String(b.id) === String(req.params.id));
  if (!existing) return res.status(404).json({ error: 'Booking not found.' });
  const { serviceId, date, time, name, phone, email, notes, duration, addons } = req.body || {};
  const isBlockedRow = !!existing.blocked;
  const mainService = SERVICES.find((s) => s.id === (serviceId || existing.serviceId));
  if (!mainService && !isBlockedRow) return res.status(400).json({ error: 'Please choose a service.' });
  if (isBlockedRow && hasAddonInput(addons))
    return res.status(400).json({ error: 'Blocked time cannot have add-ons.' });
  // No addons field means preserve what is stored — an edit must never
  // silently drop an extra. The dashboard always sends its tick boxes.
  const addonIds = isBlockedRow ? []
    : validateAddons(addons === undefined ? parseStoredAddons(existing.addons) : addons, mainService.id);
  if (addonIds === null) return res.status(400).json({ error: 'Please choose valid add-ons.' });
  const service = isBlockedRow ? null : combinedService(mainService, addonIds);
  // A blocked slot has no service — its length is the duration the
  // owner sets (default: the length it already has).
  let blockDuration = (existing.endMinutes ?? 0) - (existing.startMinutes ?? 0);
  if (!(blockDuration > 0)) blockDuration = 30;
  if (isBlockedRow && duration !== undefined && duration !== '') {
    const parsed = parseBlockDuration(duration);
    if (parsed === null) return res.status(400).json({ error: 'Duration must be 15–480 minutes, in 15-minute steps.' });
    blockDuration = parsed;
  }
  // An unchanged service + extras combination keeps the booking's
  // stored length, so a facial booked when it was 30 minutes is not
  // rewritten to 45 by a notes/name/time edit. Changing the service
  // or extras uses the current total duration.
  const existingDuration = (existing.endMinutes ?? 0) - (existing.startMinutes ?? 0);
  const comboUnchanged = !isBlockedRow && service.id === existing.serviceId &&
    JSON.stringify(addonIds) === JSON.stringify(parseStoredAddons(existing.addons).filter((id) => id !== existing.serviceId));
  const apptDuration = isBlockedRow ? blockDuration
    : (comboUnchanged && existingDuration > 0 ? existingDuration : service.duration);
  const newDate = date || existing.date;
  // Stored rows carry startMinutes, not a formatted time string — fall
  // back to that when the caller sends no time (e.g. a notes-only edit).
  const newTime = time || minutesToTime(existing.startMinutes);
  if (!isValidDate(newDate) || newDate < todayInSalonTz())
    return res.status(400).json({ error: 'Please pick today or a future date.' });
  if (weekdayOf(newDate) === CLOSED_WEEKDAY)
    return res.status(400).json({ error: 'The salon is closed on Tuesdays.' });
  if (await store.isBlocked(newDate))
    return res.status(400).json({ error: 'The salon is closed on that day.' });
  const startMinutes = timeToMinutes(newTime);
  if (startMinutes === null) return res.status(400).json({ error: 'Please choose a valid time slot.' });
  if (startMinutes < OPEN_MINUTES || startMinutes + apptDuration > CLOSE_MINUTES)
    return res.status(400).json({ error: 'That time is outside opening hours (9:00 AM – 9:00 PM).' });
  // Moving a booking into a past slot is never allowed. Keeping the
  // booking's existing slot (e.g. a notes-only edit of a booking whose
  // time has since passed) is history, not a new booking — allowed.
  const slotChanged = newDate !== existing.date || startMinutes !== existing.startMinutes;
  if (slotChanged && isPastSlot(newDate, startMinutes))
    return res.status(400).json({ error: 'That time has already passed. Please pick a later slot.' });
  // Daily lunch break: a booking moved into 2:00–2:30 PM is rejected,
  // and so is adding an extra that makes the total run into lunch
  // (a notes-only edit of an existing slot is left alone).
  const durationChanged = apptDuration !== ((existing.endMinutes ?? 0) - (existing.startMinutes ?? 0));
  if ((slotChanged || durationChanged) && overlapsLunch(startMinutes, startMinutes + apptDuration))
    return res.status(400).json({ error: 'The salon is on lunch break 2:00–2:30 PM. Please pick another slot.' });
  // A blocked slot has no customer — its name/phone/email stay empty.
  const newName = existing.blocked ? existing.name : (name ?? existing.name);
  const newPhone = existing.blocked ? existing.phone : (phone ?? existing.phone);
  const newEmail = existing.blocked ? existing.email : (email ?? existing.email);
  if (!existing.blocked) {
    if (!newName || !String(newName).trim()) return res.status(400).json({ error: 'Please enter your name.' });
    if (!newPhone || !String(newPhone).trim()) return res.status(400).json({ error: 'Please enter your phone number.' });
    if (!newEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(newEmail).trim()))
      return res.status(400).json({ error: 'Please enter a valid email address.' });
  }
  const endMinutes = startMinutes + apptDuration;
  const clash = [...(await store.listOnDate(newDate)), ...(await manualOccupancies(newDate))].some((b) =>
    String(b.id) !== String(existing.id) && startMinutes < b.endMinutes && endMinutes > b.startMinutes);
  if (clash) return res.status(409).json({ error: 'That time is already taken. Please pick another slot.' });
  // One booking per phone number per day, same service only
  // (owner's rule, 2026-11-17; exception 2026-11-18): moving a booking
  // onto a day where the same number already has the SAME service is
  // rejected (excluding the booking itself); a different service on
  // the same day is allowed. Main and extra IDs are compared as sets,
  // so an extra cannot duplicate another booking either.
  if (!existing.blocked) {
    const selectedIds = new Set([service.id, ...addonIds]);
    const sameDay = (await store.listOnDate(newDate)).some((b) =>
      String(b.id) !== String(existing.id) && b.serviceId !== 'blocked' && !b.blocked &&
      normalizePhone(b.phone) === normalizePhone(newPhone) &&
      [b.serviceId, ...parseStoredAddons(b.addons)].some((id) => selectedIds.has(id)));
    if (sameDay) return res.status(400).json({ error: 'This phone number already has an appointment on this day. To change or cancel, please call 6725882101.' });
  }
  let row;
  try {
    row = await store.update(existing.id, {
      serviceId: isBlockedRow ? existing.serviceId : service.id, serviceName: isBlockedRow ? existing.serviceName : service.name, date: newDate,
      startMinutes, endMinutes,
      name: String(newName || '').trim(), phone: String(newPhone || '').trim(),
      email: String(newEmail || '').trim().toLowerCase(),
      notes: notes !== undefined ? String(notes).trim().slice(0, 500) : existing.notes,
      addons: addonIds,
      resetReminder: newDate !== existing.date,
    });
  } catch (e) {
    if (isBookingClashError(e)) {
      return res.status(409).json({ error: 'That time is already taken. Please pick another slot.' });
    }
    throw e;
  }
  if (!row) return res.status(404).json({ error: 'Booking not found.' });
  // The appointment moved — tell the client the new time (the owner
  // does the moving in the dashboard, so they need no email about it).
  // A notes/service-only edit is not a reschedule and sends nothing.
  let emailSent = false;
  let emailAttempted = false;
  if (slotChanged && existing.status !== 'cancelled' && !existing.blocked && row.email) {
    emailAttempted = true;
    emailSent = await sendRescheduleEmail(row, service, existing.date, existing.startMinutes);
  }
  if (emailAttempted) return res.json({ ...adminBooking(row), rescheduleEmailSent: emailSent });
  res.json(adminBooking(row));
});

// Reminder texts — 3-hours-before only (the 1-day-before reminder was
// removed 2026-11-15 at the owner's request). Admin-only; call it often
// (e.g. every 30 min from a scheduled job): the reminders go to confirmed
// bookings today starting within the next 3 hours.
// Idempotent: a booking is flagged only after its text succeeds, and
// only unflagged bookings are picked up, so a repeat call never
// double-texts anyone.
// Read-only booking audit for Muse's proactive checks (owner,
// 2026-12-22: "eh check ape krlya kro"). Reminder-secret only, one
// date at a time, minimal fields: no phone number or email address
// leaves the server — only a phone hash (to spot same-number
// duplicates), the email domain (to spot typos), and whether the
// phone is textable. Lets a dashboard cancel/edit be seen before
// flagging an apparent duplicate/clash from owner-alert emails.
app.get('/api/reminders/audit', requireReminder, async (req, res) => {
  const date = req.query.date;
  if (!isValidDate(date)) return res.status(400).json({ error: 'date=YYYY-MM-DD required' });
  const bookings = await store.list();
  const rows = bookings
    .filter((b) => b.date === date)
    .sort((a, b) => a.startMinutes - b.startMinutes)
    .map((b) => ({
      name: b.name,
      service: bookingServiceDisplay(b).name,
      startMinutes: b.startMinutes,
      endMinutes: b.endMinutes,
      status: b.status,
      blocked: !!b.blocked,
      phoneHash: crypto.createHash('sha256')
        .update(String(b.phone || '').replace(/\D/g, '').slice(-10)).digest('hex').slice(0, 10),
      phoneTextable: !!normalizeSmsPhone(b.phone),
      emailDomain: hasRealEmail(b.email) ? String(b.email).split('@')[1].toLowerCase() : null,
    }));
  res.json({ date, rows });
});

// Owner asked (2026-12-25) who all has Pending payment. Reminder-secret
// protected like audit; returns only pending rows, no phone/email.
app.get('/api/reminders/pending', requireReminder, async (req, res) => {
  const bookings = await store.list();
  const rows = bookings
    .filter((b) => !b.blocked && b.status !== 'cancelled' &&
      (b.paymentMethod === 'Pending' || b.payment2Method === 'Pending'))
    .map((b) => ({
      date: b.date, name: b.name, service: bookingServiceDisplay(b).name,
      startMinutes: b.startMinutes, manual: false,
      pendingCents: (b.paymentMethod === 'Pending' ? (b.paymentCents || 0) : 0) +
        (b.payment2Method === 'Pending' ? (b.payment2Cents || 0) : 0),
      pendingNoAmount: (b.paymentMethod === 'Pending' && !b.paymentCents) ||
        (b.payment2Method === 'Pending' && !b.payment2Cents),
    }));
  const manual = await store.listManualEntries();
  for (const m of manual) {
    if (m.paymentMethod !== 'Pending' && m.payment2Method !== 'Pending') continue;
    rows.push({
      date: m.date, name: m.name || '(manual)', service: 'Manual entry',
      startMinutes: m.startMinutes, manual: true,
      pendingCents: (m.paymentMethod === 'Pending' ? (m.paymentCents || 0) : 0) +
        (m.payment2Method === 'Pending' ? (m.payment2Cents || 0) : 0),
      pendingNoAmount: (m.paymentMethod === 'Pending' && !m.paymentCents) ||
        (m.payment2Method === 'Pending' && !m.payment2Cents),
    });
  }
  rows.sort((a, b) => String(a.date).localeCompare(String(b.date)) ||
    (a.startMinutes ?? 9999) - (b.startMinutes ?? 9999));
  res.json({ rows });
});

// Owner asked (2026-12-29) how many appointments he did this December.
app.get('/api/reminders/stats', requireReminder, async (req, res) => {
  const month = String(req.query.month || '');
  if (!/^\d{4}-\d{2}$/.test(month)) return res.status(400).json({ error: 'month=YYYY-MM required' });
  const bookings = await store.list();
  const manual = await store.listManualEntries();
  const byDate = {};
  for (const b of bookings) {
    if (!String(b.date).startsWith(month) || b.blocked || b.status === 'cancelled') continue;
    byDate[b.date] = (byDate[b.date] || 0) + 1;
  }
  let manualCount = 0;
  for (const m of manual) {
    if (!String(m.date).startsWith(month)) continue;
    byDate[m.date] = (byDate[m.date] || 0) + 1; manualCount++;
  }
  // Money exactly as dashboard Day/Month total: Till after 5% once,
  // Pending included, split parts, manual entries, edited adjustments.
  const moneyByDate = {}; const pendingByDate = {}; const methodUnits = {}; const tillByDate = {}; const adjustmentByDate = {}; let durationMinutes = 0; let tillGrossUnits = 0;
  const addMoney = (row) => {
    for (const prefix of ['payment', 'payment2']) {
      const cents = row[prefix + 'Cents'];
      if (!Number.isInteger(cents)) continue;
      const isTill = !!row[prefix + 'Till'] || row[prefix + 'Method'] === 'Till';
      moneyByDate[row.date] = (moneyByDate[row.date] || 0) + cents * (isTill ? 95 : 100);
      if (row[prefix + 'Method'] === 'Pending')
        pendingByDate[row.date] = (pendingByDate[row.date] || 0) + cents * 100;
      if (isTill) { tillGrossUnits += cents * 100; tillByDate[row.date] = (tillByDate[row.date] || 0) + cents * 100; }
      const method = isTill ? 'Till' : (row[prefix + 'Method'] || 'Blank');
      methodUnits[method] = (methodUnits[method] || 0) + cents * (isTill ? 95 : 100);
    }
  };
  for (const b of bookings) if (String(b.date).startsWith(month) && !b.blocked && b.status !== 'cancelled') { addMoney(b); durationMinutes += Math.max(0, (b.endMinutes||0)-(b.startMinutes||0)); }
  for (const m of manual) if (String(m.date).startsWith(month)) addMoney(m);
  for (const row of await store.listDayPaymentAdjustments()) {
    if (row && String(row.date).startsWith(month) && Number.isInteger(row.adjustmentUnits))
      moneyByDate[row.date] = (moneyByDate[row.date] || 0) + row.adjustmentUnits; adjustmentByDate[row.date] = row.adjustmentUnits;
  }
  res.json({ month, total: Object.values(byDate).reduce((a, b) => a + b, 0), manualCount, byDate,
    moneyUnits: Object.values(moneyByDate).reduce((a, b) => a + b, 0), moneyByDate,
    pendingUnits: Object.values(pendingByDate).reduce((a, b) => a + b, 0), durationMinutes, tillGrossUnits, methodUnits, tillByDate, adjustmentByDate });
});

// Owner said "Set krdo" (2026-12-30): fix a known email-domain typo
// (gmail.co -> gmail.com) on one named booking, reminder-secret only.
app.post('/api/reminders/fix-email', requireReminder, async (req, res) => {
  const { date, name, fromDomain, toDomain } = req.body || {};
  if (!isValidDate(date) || !name || !fromDomain || !toDomain)
    return res.status(400).json({ error: 'date, name, fromDomain, toDomain required' });
  const bookings = await store.list();
  let fixed = 0;
  for (const b of bookings) {
    if (b.date !== date || b.name !== name || b.status === 'cancelled') continue;
    const email = String(b.email || '');
    if (!email.toLowerCase().endsWith('@' + String(fromDomain).toLowerCase())) continue;
    await store.update(b.id, { email: email.slice(0, email.length - fromDomain.length) + toDomain });
    fixed++;
  }
  res.json({ fixed });
});

app.get('/api/reminders/members-audit', requireReminder, async (req, res) => {
  const members = await store.listMembers();
  const bookings = await store.list();
  res.json({ rows: members.map((m) => ({
    name: m.name, joinedDate: m.joinedDate, expiryDate: memberExpiryDate(m),
    active: !!m.active, used: haircutsUsed(m, bookings),
    phoneHash: crypto.createHash('sha256')
      .update(String(m.phone || '').replace(/\D/g, '').slice(-10)).digest('hex').slice(0, 10),
  })) });
});

app.post('/api/reminders/send-due', requireReminder, async (req, res) => {
  // 1-day-before reminders are disabled — sent/failed/skipped stay 0.
  const tomorrow = tomorrowInSalonTz();
  let sent = 0, failed = 0, skipped = 0;
  const today = todayInSalonTz();
  const now = nowMinutesInSalonTz();
  const due3h = await store.listDue3hReminders(today, now, now + 180);
  let sent3h = 0, failed3h = 0, skipped3h = 0;
  for (const b of due3h) {
    if (!smsClient) { skipped3h++; continue; }
    // Blocked slots have no client, and a mistyped/short phone number
    // can never receive a text — skip both instead of failing every
    // 15-minute run until the appointment passes. Bad numbers are
    // caught by the morning booking audit, not by this endpoint.
    if (b.blocked) { skipped3h++; continue; }
    const smsTo = normalizeSmsPhone(b.phone);
    if (!smsTo) { console.error('3h reminder skipped: unusable phone for booking', b.id, JSON.stringify(b.phone)); skipped3h++; continue; }
    // Short, no emoji (owner, 2026-12-18): one SMS segment only.
    const body = `PXCUTZZ: Hi ${firstNameOf(b.name)}, reminder - ${bookingServiceDisplay(b).name} today at ${minutesToTime(b.startMinutes)}. Call 6725882101 to change/cancel. pxcutzz.com`;
    const ok = await sendSms(smsTo, body);
    if (ok) { await store.markReminder3hSent(b.id); sent3h++; }
    else failed3h++;
  }
  res.json({ date: tomorrow, sent, failed, skipped, today, sent3h, failed3h, skipped3h, smsConfigured: !!smsClient, lastSmsError: failed3h ? lastSmsError : null });
});

// 1-day-before reminder email. Admin-only; call once a day (e.g. 9 AM
// from a scheduled job): clients with a confirmed appointment
// tomorrow get one reminder email. The 3-hour reminder SMS is a
// different job and is untouched; the 1-day-before SMS stays off.
// Idempotent: a booking is flagged only after its email succeeds, so
// a repeat call never double-emails anyone. An admin may pass
// {"date": "YYYY-MM-DD"} to send for a different date (testing);
// otherwise tomorrow is used.
app.post('/api/reminders/send-due-email', requireReminder, async (req, res) => {
  const targetDate = isValidDate(req.body?.date) ? req.body.date : tomorrowInSalonTz();
  let sent = 0, failed = 0, skipped = 0;
  const bookings = await store.list();
  const due = bookings.filter((b) =>
    b.date === targetDate && b.status === 'confirmed' && !b.blocked
    && b.email && !b.emailReminderSent);
  for (const b of due) {
    if (!emailIsConfigured()) { skipped++; continue; }
    const service = bookingServiceDisplay(b);
    const ok = await sendReminderEmail(b, service);
    if (ok) { await store.markEmailReminderSent(b.id); sent++; }
    else failed++;
  }
  res.json({ date: targetDate, sent, failed, skipped, emailConfigured: emailIsConfigured() });
});

// Send a test text to the owner to prove the SMS service works.
app.post('/api/sms/test', requireAdmin, async (req, res) => {
  if (!smsClient) {
    return res.status(503).json({ ok: false, error: 'SMS is not configured on this server (set TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN and TWILIO_PHONE_NUMBER).' });
  }
  const ok = await sendSms(OWNER_PHONE, 'PXCUTZZ: SMS service is working. Appointment reminders will come from this number.');
  if (ok) return res.json({ ok: true, message: 'Test SMS sent to the owner.' });
  return res.status(502).json({ ok: false, error: 'Test SMS failed to send. Check the Twilio credentials and number.' });
});

// Owner-blocked days — dates the salon is closed (e.g. holidays).
// All three endpoints need the admin token.
app.get('/api/blocked-days', requireAdmin, async (req, res) => {
  res.json({ dates: await store.listBlocked() });
});

app.post('/api/blocked-days', requireAdmin, async (req, res) => {
  const { date } = req.body || {};
  if (!isValidDate(date)) return res.status(400).json({ error: 'Date must be YYYY-MM-DD.' });
  await store.block(date);
  res.status(201).json({ dates: await store.listBlocked() });
});

app.delete('/api/blocked-days/:date', requireAdmin, async (req, res) => {
  if (!isValidDate(req.params.date)) return res.status(400).json({ error: 'Date must be YYYY-MM-DD.' });
  await store.unblock(req.params.date);
  res.json({ dates: await store.listBlocked() });
});

// Membership ($110 for 3 haircuts) — owner-only. Members are the ONLY
// clients who get the 9-day reminder texts; other clients never do.
// Public membership check for the booking form: does this phone belong
// to someone with an active, unfinished membership? Returns only
// true/false — never the member's name or details — so the booking
// form can hide the "Join membership" option for people who are
// already members. A finished, expired or stopped member still sees
// the option, so they can join the next membership.
app.get('/api/members/check', async (req, res) => {
  const phone = normalizePhone(req.query.phone || '');
  if (!phone) return res.json({ isMember: false });
  const today = todayInSalonTz();
  const members = await store.listMembers();
  const bookings = await store.list();
  const isMember = members.some((m) =>
    normalizePhone(m.phone) === phone && m.active && !memberFinished(m, bookings, today));
  res.json({ isMember });
});

app.get('/api/members', requireAdmin, async (req, res) => {
  const today = todayInSalonTz();
  const members = await store.listMembers();
  const bookings = await store.list();
  res.json(members.map((m) => {
    const finishedReason = memberFinishedReason(m, bookings, today);
    // The dashboard shows when the member will actually be nudged
    // next (see effectiveNextReminder): a brand-new member's first
    // appointment reminder is the day before it, a booked-in-advance
    // member's is the day after it.
    const nextReminderDate = effectiveNextReminder(m, bookings, today);
    return {
      ...m,
      nextReminderDate,
      haircutsUsed: haircutsUsed(m, bookings, today),
      expiryDate: memberExpiryDate(m),
      finishedReason,
    };
  }));
});

app.post('/api/members', requireAdmin, async (req, res) => {
  const { name, phone, email, joinedDate, priorHaircuts } = req.body || {};
  if (!name || !String(name).trim()) return res.status(400).json({ error: 'Please enter the member name.' });
  if (!phone || !String(phone).trim()) return res.status(400).json({ error: 'Please enter the member phone number.' });
  const joined = isValidDate(joinedDate) ? joinedDate : todayInSalonTz();
  const today = todayInSalonTz();
  // Haircuts already done before the member was added (old clients).
  const prior = Math.min(3, Math.max(0, parseInt(priorHaircuts, 10) || 0));
  // First reminder: a brand-new member (0 haircuts done) is reminded
  // the day BEFORE their membership starts — the join date is the
  // start date and it can be in the future (e.g. joining Nov 21 is
  // reminded Nov 20), so they can book their time. An old client
  // added with haircuts already done is reminded 9 days after their
  // LAST haircut — not 9 days after joining. They had them about 10
  // days apart (3 haircuts in a month, starting on the join date), so
  // with `d` done the last one was on join + 10*(d-1) and the next
  // reminder is 9 days after that. That is why (joined Nov 1, 2 done)
  // reminds on Nov 20, not Nov 10 or Nov 19: last haircut Nov 11, +
  // 9 days = Nov 20, and the next haircut follows the day after
  // (Nov 21). For 1 done this is just join + 9. If the computed date
  // is already today or in the past, it is tomorrow, so the member is
  // reminded right away instead of the dashboard showing a past date.
  const lastHaircut = prior > 0 ? addDays(joined, 10 * (prior - 1)) : joined;
  const firstReminder = addDays(lastHaircut, MEMBERSHIP_REMINDER_DAYS);
  let nextReminderDate = firstReminder > today ? firstReminder : addDays(today, 1);
  // A brand-new member (0 haircuts done) is reminded the day BEFORE
  // their membership starts, so they can book their time — the join
  // date is the start date, and it can be in the future (e.g. a
  // member joining Nov 21 is reminded Nov 20 that the membership
  // starts tomorrow and they should book a time). For a member who
  // already had a haircut and has the next one booked in advance, the
  // first reminder is the day after that haircut, not join date + 9
  // — no point nudging someone to book when their next haircut is
  // already on the books (and the send-due would only skip that date
  // and move it anyway).
  const bookings = await store.list();
  if (prior === 0) {
    const startReminder = addDays(joined, -1);
    nextReminderDate = startReminder > today ? startReminder : addDays(today, 1);
  } else {
    const latestUpcoming = latestUpcomingHaircut({ phone, joinedDate: joined }, bookings, today);
    if (latestUpcoming && nextReminderDate <= latestUpcoming) {
      nextReminderDate = addDays(latestUpcoming, 1);
    }
  }
  const existing = await store.findMemberByPhone(phone);
  if (existing) return res.status(409).json({ error: 'This phone number is already a member.' });
  const member = await store.insertMember({
    name: String(name).trim(), phone: String(phone).trim(),
    email: String(email || '').trim().toLowerCase(),
    joinedDate: joined, nextReminderDate,
    priorHaircuts: prior,
  });
  // Welcome text with the membership start + expiry dates (same as the
  // booking join path). Fire-and-forget — the response never waits on it.
  sendMembershipWelcomeEmail(member);
  res.status(201).json(member);
});

app.delete('/api/members/:id', requireAdmin, async (req, res) => {
  await store.deleteMember(req.params.id);
  res.json({ ok: true });
});

// Stop a member's reminders (the member stays on the list).
app.post('/api/members/:id/deactivate', requireAdmin, async (req, res) => {
  const member = await store.updateMember(req.params.id, { active: false });
  if (!member) return res.status(404).json({ error: 'Member not found.' });
  res.json(member);
});

// Set a member's next reminder date (owner). Used when the owner
// wants a member reminded on a specific day instead of the 9-day
// grid — e.g. their next haircut is already booked, so the reminder
// should wait until the day after it.
app.post('/api/members/:id/next-reminder', requireAdmin, async (req, res) => {
  const { date } = req.body || {};
  if (!isValidDate(date)) return res.status(400).json({ error: 'Date must be YYYY-MM-DD.' });
  const member = await store.updateMember(req.params.id, { nextReminderDate: date });
  if (!member) return res.status(404).json({ error: 'Member not found.' });
  res.json(member);
});

// Correct a member's join date (owner). The membership month — and so
// the expiry date — follows the join date, and the next reminder is
// recomputed the same way as when the member was added: 9 days after
// their last haircut (haircuts ~10 days apart from the join date), or
// tomorrow when that date is already past, and the day after their
// latest upcoming haircut when one is already booked.
app.post('/api/members/:id/joined-date', requireAdmin, async (req, res) => {
  const { date } = req.body || {};
  if (!isValidDate(date)) return res.status(400).json({ error: 'Date must be YYYY-MM-DD.' });
  const members = await store.listMembers();
  const member = members.find((m) => String(m.id) === String(req.params.id));
  if (!member) return res.status(404).json({ error: 'Member not found.' });
  const today = todayInSalonTz();
  const prior = member.priorHaircuts ?? 0;
  const lastHaircut = prior > 0 ? addDays(date, 10 * (prior - 1)) : date;
  let nextReminderDate = addDays(lastHaircut, MEMBERSHIP_REMINDER_DAYS);
  if (nextReminderDate <= today) nextReminderDate = addDays(today, 1);
  const bookings = await store.list();
  if (prior === 0) {
    // Brand-new member: the day before the membership starts.
    const startReminder = addDays(date, -1);
    nextReminderDate = startReminder > today ? startReminder : addDays(today, 1);
  } else {
    const latestUpcoming = latestUpcomingHaircut({ phone: member.phone, joinedDate: date }, bookings, today);
    if (latestUpcoming && nextReminderDate <= latestUpcoming) {
      nextReminderDate = addDays(latestUpcoming, 1);
    }
  }
  const updated = await store.updateMember(member.id, { joinedDate: date, nextReminderDate });
  res.json(updated);
});

// Restart a member: a new membership cycle starting today (join date
// today, first reminder 9 days later, haircut count restarts, and the
// renewal reminder becomes due again when this cycle finishes).
// The count restart resets priorHaircuts to 0; bookings from the
// previous cycle fall outside the new join-date window, so they no
// longer count. (createdAt is left alone so a haircut the member
// booked for later in the new cycle still counts when its day comes.)
// Reactivate a member for a new cycle: new month starts today, count
// restarts at 0, renewal flag resets. The member gets exactly ONE
// text for the new membership — the welcome/start text (same as a
// fresh Add). The old createdAt is deliberately kept, so a haircut
// already booked for the new cycle still counts when its day comes
// (deleting + re-adding would lose it — same trap as a booking made
// before the member record).
app.post('/api/members/:id/reactivate', requireAdmin, async (req, res) => {
  const today = todayInSalonTz();
  const member = await store.updateMember(req.params.id, {
    active: true, joinedDate: today, nextReminderDate: addDays(today, MEMBERSHIP_REMINDER_DAYS),
    renewalReminderSent: false, priorHaircuts: 0,
  });
  if (!member) return res.status(404).json({ error: 'Member not found.' });
  // One start text for the new membership (fire-and-forget).
  sendMembershipWelcomeEmail(member);
  res.json(member);
});

// Admin correction: set a member's created-at timestamp. The haircut
// count only includes bookings made on/after this moment (bookings
// made before a member was added are covered by priorHaircuts), so
// correcting it fixes which bookings count toward the 3.
app.post('/api/members/:id/created-at', requireAdmin, async (req, res) => {
  const { createdAt } = req.body || {};
  if (!createdAt || isNaN(Date.parse(createdAt))) return res.status(400).json({ error: 'createdAt must be an ISO timestamp.' });
  const member = await store.updateMember(req.params.id, { createdAt: new Date(createdAt).toISOString() });
  if (!member) return res.status(404).json({ error: 'Member not found.' });
  res.json(member);
});

// Renewal reminder: when a membership finishes (3 haircuts used, or
// the month ran out), the member gets ONE text inviting them to join
// the next membership. renewalReminderSent makes sure it never
// repeats. Called ONLY from the daily send-due job (9 AM run) —
// deliberately not from booking creation, so a renewal text can never
// arrive at an odd hour (it once went out at 2:04 AM when another
// client's booking was created). A 3rd haircut finishing the
// membership gets its renewal text the next morning instead.
async function sendRenewalRemindersIfDue() {
  const today = todayInSalonTz();
  const members = await store.listMembers();
  const bookings = await store.list();
  let sent = 0, failed = 0, skipped = 0;
  for (const m of members) {
    if (!m.active) { skipped++; continue; }
    if (!memberFinished(m, bookings, today)) { skipped++; continue; }
    if (m.renewalReminderSent) { skipped++; continue; }
    const ok = await sendMemberEmail(m, {
      subject: `Your ${SALON_NAME} membership has finished`,
      heading: 'Your membership has finished',
      lines: ['Join your next membership — 3 haircuts for $110!'],
    });
    if (ok) {
      await store.updateMember(m.id, { renewalReminderSent: true });
      sent++;
    } else failed++;
  }
  return { sent, failed, skipped };
}

// Next 9-day reminder on a member's own grid (join date + 9 days, +18,
// +27 …), strictly after today. A late (catch-up) send must not push
// the whole schedule later — e.g. a reminder due Nov 15 but sent
// Nov 17 used to set the next one to Nov 26, shoving the member's
// next haircut into the last 10 days of the membership month.
function nextReminderOnGrid(joinedDate, today) {
  let next = addDays(joinedDate, MEMBERSHIP_REMINDER_DAYS);
  while (next <= today) next = addDays(next, MEMBERSHIP_REMINDER_DAYS);
  return next;
}

// The member's latest upcoming haircut booking (confirmed, not
// blocked, date from today) — or null when they have none booked in
// advance. A member with a haircut already coming needs no "book your
// appointment" nudge until after that haircut, so their next reminder
// is the day after this date. Deliberately NOT capped at the
// membership expiry: a booking just after the month ends still means
// the member is already booked, and the one renewal text (not a
// "book your next" nudge) is the right message for the expiry.
function latestUpcomingHaircut(member, bookings, today) {
  const memberPhone = normalizePhone(member.phone);
  const upcomingDates = bookings
    .filter((b) => normalizePhone(b.phone) === memberPhone
      && HAIRCUT_SERVICE_IDS.includes(b.serviceId)
      && b.status !== 'cancelled' && !b.blocked
      && b.date >= today)
    .map((b) => b.date);
  return upcomingDates.length ? upcomingDates.sort().pop() : null;
}

// The date of the member's most recent haircut that is on the books
// (same matching rules as haircutsUsed: by phone, a haircut service,
// not cancelled or blocked, inside the membership month, day already
// arrived, booked after the member was added). Null when the member
// has no such booking — e.g. an old client added with "haircuts
// already done", whose earlier haircuts were never booked here.
function lastHaircutDate(member, bookings, today) {
  const phone = normalizePhone(member.phone);
  if (!phone) return null;
  const since = member.createdAt || member.created_at || '';
  const doneBy = today || todayInSalonTz();
  const dates = bookings.filter((b) =>
    normalizePhone(b.phone) === phone
    && HAIRCUT_SERVICE_IDS.includes(b.serviceId)
    && b.status !== 'cancelled' && !b.blocked
    && b.date >= member.joinedDate
    && b.date <= memberExpiryDate(member)
    && b.date <= doneBy
    && (!since || (b.createdAt || '') >= since)
  ).map((b) => b.date);
  return dates.length ? dates.sort().pop() : null;
}

// The reminder date the member will actually be nudged on. A
// brand-new member (0 haircuts done) is reminded the day before
// their membership starts — that date is stored when the member is
// added (or when the join date is corrected), so the stored value is
// already right. Once a member has had a haircut, the next reminder
// is 9 days after that haircut — the appointment day is what counts,
// not the join date (a member who joined Nov 17 but had their first
// haircut Nov 19 is reminded Nov 28, not Nov 26). If that date has
// already passed, the member was already nudged for this haircut, so
// the stored date stands (it advances 9 days per reminder sent, so
// repeat nudges don't spam). A member with a haircut booked in
// advance is reminded the day after it (the send-due would only skip
// the date and move it anyway). The dashboard list and the send-due
// both use this, so what the owner sees is what will actually go out.
function effectiveNextReminder(member, bookings, today) {
  const stored = member.nextReminderDate;
  if (!member.active || memberFinished(member, bookings, today)) return stored;
  const done = haircutsUsed(member, bookings, today);
  if (done === 0) return stored;
  let next = stored;
  const lastHaircut = lastHaircutDate(member, bookings, today);
  if (lastHaircut) {
    const afterHaircut = addDays(lastHaircut, MEMBERSHIP_REMINDER_DAYS);
    if (afterHaircut > today) next = afterHaircut;
  }
  const latestUpcoming = latestUpcomingHaircut(member, bookings, today);
  if (latestUpcoming && next <= latestUpcoming) return addDays(latestUpcoming, 1);
  return next;
}

// Membership reminders — every 9 days after joining, ONLY to members.
// Admin-only; call once a day from a scheduled job. A member is due
// when active, not finished (3 haircuts used or the month ran out),
// and their next reminder date is today or earlier. After a text goes
// out, the next reminder is the next date on the member's 9-day grid
// from their join date, so a repeat call never double-texts and a late
// send never drifts the schedule. A brand-new member (0 haircuts
// done) is reminded the day BEFORE their membership starts — "your
// membership is starting tomorrow on [date], please book your
// appointment accordingly" — because the join date is the start date
// and it can be in the future. Once they
// book a time, the 3-hour appointment reminder (a different job) and
// the 1-day-before email cover the appointment itself, and the 9-day
// rule only starts after their first haircut. A member who already
// had a haircut and has the next one booked in advance gets NO "book
// your appointment" text — the reminder waits until the day after
// their latest upcoming haircut, so they are nudged to book the one
// after that. The same call also sends the one-time renewal reminder
// to members whose membership has finished.
app.post('/api/members/reminders/send-due', requireReminder, async (req, res) => {
  const today = todayInSalonTz();
  const members = await store.listMembers();
  const bookings = await store.list();
  let sent = 0, failed = 0, skipped = 0, skippedAlreadyBooked = 0;
  for (const m of members) {
    if (!m.active) { skipped++; continue; }
    if (memberFinished(m, bookings, today)) { skipped++; continue; }
    if (effectiveNextReminder(m, bookings, today) > today) { skipped++; continue; }
    const done = haircutsUsed(m, bookings, today);
    if (done === 0) {
      // Brand-new member. If the membership starts in the future,
      // the reminder is the day before it starts ("your membership
      // is starting tomorrow on [date], please book your appointment
      // accordingly"). If the membership already started (join date
      // today or past — e.g. a client who joined while booking
      // online), there is no "starting tomorrow" to announce: if
      // they already have a first appointment booked, wait until 9
      // days after it (the appointment reminders cover the
      // appointment itself, and the 9-day rule starts after their
      // first haircut); if not, nudge them to book it below.
      if (m.joinedDate > today) {
        const ok = await sendMemberEmail(m, {
          subject: `Your ${SALON_NAME} membership starts tomorrow`,
          heading: 'Your membership starts tomorrow',
          lines: [`Your membership is starting tomorrow on ${formatDateShort(m.joinedDate)}. Please book your appointment accordingly.`],
        });
        if (ok) {
          await store.updateMember(m.id, { nextReminderDate: nextReminderOnGrid(m.joinedDate, today) });
          sent++;
        } else failed++;
        continue;
      }
      const latestUpcoming = latestUpcomingHaircut(m, bookings, today);
      if (latestUpcoming) {
        await store.updateMember(m.id, { nextReminderDate: addDays(latestUpcoming, MEMBERSHIP_REMINDER_DAYS) });
        skippedAlreadyBooked++;
        skipped++;
        continue;
      }
      // No appointment booked yet: the usual "book your first
      // haircut" nudge below.
    }
    // A member who already had a haircut and has the next one booked
    // in advance needs no "book your appointment" text — the
    // effective date (see effectiveNextReminder) already waits until
    // the day after that haircut, so by the time they are due the
    // booking is past and the nudge below is for the one after it.
    // 9-day nudge is email only now (owner, 2026-12-17).
    const ok = await sendMemberEmail(m, {
      subject: `Time to book your next ${SALON_NAME} membership haircut`,
      heading: 'Time to book your next haircut',
      lines: ["It's time to book your next membership haircut!"],
    });
    if (ok) {
      await store.updateMember(m.id, { nextReminderDate: nextReminderOnGrid(m.joinedDate, today) });
      sent++;
    } else failed++;
  }
  const renewals = await sendRenewalRemindersIfDue();
  res.json({ date: today, sent, failed, skipped, skippedAlreadyBooked, renewals: renewals.sent, renewalsFailed: renewals.failed, smsConfigured: !!smsClient });
});

// Owner booking dashboard (separate page; the Manage section on the
// main site is unchanged).
app.get('/dashboard', (req, res) => res.sendFile(path.join(__dirname, 'public', 'dashboard.html')));

app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

// Start listening only once storage is ready (Turso schema setup is
// async) — no request can arrive before `store` is assigned.
storeReady.then(() => {
  app.listen(PORT, () => {
    console.log(`${SALON_NAME} booking app listening on port ${PORT} (storage: ${store.kind}, email: ${emailIsConfigured() ? 'configured' : 'not configured'}, sms: ${smsClient ? 'configured' : 'not configured'})`);
  });
});
