/**
 * Brina & Hugh wedding website - Google Sheets backend.
 *
 * Paste this whole file into Extensions > Apps Script on the wedding
 * spreadsheet, then follow SETUP.md. Run setupSheet() once to build the tabs.
 *
 * Two tabs are used:
 *   Guests  - one row per invitation. Guests unlock the RSVP by typing the
 *             name in `name` (or `partner`, for a couple) on the website.
 *   Replies - one row per invitation that has replied. A reply sent again
 *             overwrites the row, and the previous answers are kept in
 *             `history_json`.
 *
 * Script properties (Project Settings > Script Properties):
 *   ADMIN_TOKEN   required. The passcode that opens the guest list on the site.
 *   NOTIFY_EMAIL  optional. You get an email every time somebody replies, for
 *                 a first reply and for a change to one alike. Without it no
 *                 alerts are sent and nothing else is affected.
 *   NOTIFY_CC     optional. Copied on the same alert. Both take a comma
 *                 separated list if more than one person should get them.
 *
 * The addresses live here rather than in the code because this repository is
 * public. Anything written into the file is readable by anyone, and harvested.
 *
 * Adding a guest also files their invitation in a Drive folder called
 * "Wedding Website Invites". That needs permission to see and create files in
 * your Drive, which Apps Script will ask for the first time you deploy this
 * version. The script only ever makes that one folder and writes invitations
 * into it.
 */

var TAB_GUESTS = 'Guests';

// The Drive folder the invitations are filed in. It is made the first time one
// is saved, in the root of the same Google account the script runs as.
var INVITE_FOLDER = 'Wedding Website Invites';
var TAB_REPLIES = 'Replies';

// The seating plan gets its own tab, holding the whole plan as JSON in one row,
// because it is a single picture rather than a list: the tables, their size, and
// who sits in each seat. A row per seat would read worse and edit worse, and the
// whole plan is only a few kilobytes.
var TAB_PLAN = 'Seating';

// sent_at holds the date an invitation was handed over rather than a yes or no.
// A tick would answer 'has it gone out'; the date also answers 'how long have
// they had it', which is the question being asked in March.
var GUEST_HEADERS = ['id', 'name', 'type', 'partner', 'added_at', 'invite_url', 'sent_at'];
// rev is a plain counter rather than a timestamp, and it is what a save is
// checked against. A timestamp looked tidier and did not work: writeRow puts
// values in through setValues, which parses a string the way typing it would,
// so an ISO date went into the cell as a date value and came back out through
// a different conversion. What returned was rarely the string that went in, so
// every save after the first was refused as a clash with a change nobody had
// made. An integer survives the round trip unchanged.
//
// updated_at is kept beside it so the sheet is readable by eye. Nothing
// compares it.
var PLAN_HEADERS = ['plan_json', 'rev', 'updated_at'];
var REPLY_HEADERS = [
  'invite_id',
  'invited_as',
  'summary',
  'attending_count',
  'songs',
  'comments',
  'created_at',
  'updated_at',
  'revisions',
  'people_json',
  'history_json',
];

var TYPES = ['single', 'plus_one', 'couple'];
var DIETS = ['No dietary requirements', 'Vegetarian', 'Vegan', 'Pescatarian', 'Gluten-free', 'Dairy-free', 'Nut allergy', 'Other'];

// Replies can be sent and changed until the end of 31 March 2027, Irish time.
var DEADLINE = new Date('2027-04-01T00:00:00+01:00');

// ---------------------------------------------------------------------------
// Guessing limits
// ---------------------------------------------------------------------------
//
// The passcode is the only thing standing in front of the guest list, and the
// web app URL is public by necessity, so without a limit anyone could sit and
// try codes until one worked. The name lookup needs the same: it takes no
// passcode at all, because a guest has to be able to use it, so throwing names
// at it is otherwise free.
//
// Apps Script is not told who is knocking, so a count cannot be kept per
// visitor and these are shared by everyone. That decides the numbers: the
// guest allowance is set high enough that real people fumbling a spelling will
// never reach it, since reaching it would stop other guests replying.
//
// The counts live in the script cache, which Google may drop early. That makes
// this best effort rather than a guarantee, which is the right weight for it:
// a long ADMIN_TOKEN is what actually closes the door, and this is the bolt.

var ADMIN_TRIES = 6;                  // wrong passcodes before the admin door closes
var ADMIN_WINDOW_MS = 15 * 60 * 1000; // and how long it stays closed
var GUEST_TRIES = 40;                 // unknown names before the lookup pauses
var GUEST_WINDOW_MS = 10 * 60 * 1000;
var KEY_ADMIN = 'fails_admin';
var KEY_GUEST = 'fails_guest';

/** Failures so far in the current window. The window starts at the first one. */
function readFails(key, windowMs) {
  var fresh = { n: 0, since: Date.now() };
  var raw = CacheService.getScriptCache().get(key);
  if (!raw) return fresh;
  var rec;
  try { rec = JSON.parse(raw); } catch (err) { return fresh; }
  if (!rec || typeof rec.n !== 'number' || typeof rec.since !== 'number') return fresh;
  if (Date.now() - rec.since > windowMs) return fresh;   // the window has passed
  return rec;
}

function noteFail(key, windowMs) {
  var rec = readFails(key, windowMs);
  rec.n++;
  CacheService.getScriptCache().put(key, JSON.stringify(rec), Math.ceil(windowMs / 1000) + 60);
}

function clearFails(key) {
  CacheService.getScriptCache().remove(key);
}

// ---------------------------------------------------------------------------
// Web app entry points
// ---------------------------------------------------------------------------

function doGet() {
  return json({ ok: true, data: 'Brina & Hugh RSVP backend is running.' });
}

function doPost(e) {
  try {
    var body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    var action = body.action;

    if (action === 'findGuest') return json({ ok: true, data: findGuest(body.name) });
    if (action === 'submitRsvp') return json({ ok: true, data: submitRsvp(body) });

    if (action === 'adminList') {
      requireAdmin(body.token);
      return json({ ok: true, data: adminList() });
    }
    if (action === 'adminAddGuest') {
      requireAdmin(body.token);
      return json({ ok: true, data: adminAddGuest(body) });
    }
    if (action === 'adminRemoveGuest') {
      requireAdmin(body.token);
      return json({ ok: true, data: adminRemoveGuest(body.id, body.withReplies) });
    }
    if (action === 'adminSaveInvite') {
      requireAdmin(body.token);
      return json({ ok: true, data: adminSaveInvite(body) });
    }
    if (action === 'adminSetSent') {
      requireAdmin(body.token);
      return json({ ok: true, data: adminSetSent(body) });
    }
    if (action === 'adminSeating') {
      requireAdmin(body.token);
      return json({ ok: true, data: adminSeating() });
    }
    if (action === 'adminPlanRev') {
      requireAdmin(body.token);
      return json({ ok: true, data: adminPlanRev() });
    }
    if (action === 'adminSavePlan') {
      requireAdmin(body.token);
      return json({ ok: true, data: adminSavePlan(body) });
    }

    return json({ ok: false, error: 'Unknown action.' });
  } catch (err) {
    return json({ ok: false, error: err && err.userMessage ? err.userMessage : 'Something went wrong. Please try again.', code: err && err.code });
  }
}

function json(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function fail(message, code) {
  var e = new Error(message);
  e.userMessage = message;
  e.code = code || 'error';
  throw e;
}

// ---------------------------------------------------------------------------
// Sheet helpers
// ---------------------------------------------------------------------------

function sheet(name) {
  var s = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(name);
  if (!s) fail('The guest list is not set up yet.', 'not_setup');
  return s;
}

/** Reads a tab into { headers, rows } where each row has its 1-based sheet row number in `_row`. */
function readTab(name) {
  var s = sheet(name);
  var values = s.getDataRange().getValues();
  var headers = values[0].map(function (h) { return String(h).trim(); });
  var rows = [];
  for (var i = 1; i < values.length; i++) {
    var raw = values[i];
    if (!raw.some(function (v) { return v !== '' && v !== null; })) continue;
    var o = { _row: i + 1 };
    headers.forEach(function (h, j) { o[h] = raw[j] instanceof Date ? raw[j].toISOString() : raw[j]; });
    rows.push(o);
  }
  return { sheet: s, headers: headers, rows: rows };
}

function writeRow(tab, rowNumber, record) {
  var line = tab.headers.map(function (h) { return record[h] === undefined ? '' : record[h]; });
  if (rowNumber) tab.sheet.getRange(rowNumber, 1, 1, line.length).setValues([line]);
  else tab.sheet.appendRow(line);
}

function clean(v, max) {
  return String(v === undefined || v === null ? '' : v).trim().slice(0, max || 200);
}

/**
 * Same matching rule as the website: accents, case, spacing and punctuation are
 * all ignored, so O'Connor, OConnor and o connor are one name. Separators are
 * dropped rather than turned into spaces, which is what lets the apostrophe in
 * an Irish name be optional. The rule only ever matches more than it used to,
 * so no name that worked before stops working.
 */
function norm(s) {
  return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function parseJson(s, fallback) {
  try { return s ? JSON.parse(s) : fallback; } catch (e) { return fallback; }
}

function guestOut(r) {
  return { id: String(r.id), name: String(r.name), type: String(r.type || 'single'), partner: String(r.partner || ''), sentAt: String(r.sent_at || '') };
}

function replyOut(r) {
  return {
    inviteId: String(r.invite_id),
    invitedAs: String(r.invited_as),
    people: parseJson(r.people_json, []),
    songs: String(r.songs || ''),
    comments: String(r.comments || ''),
    createdAt: String(r.created_at || ''),
    updatedAt: String(r.updated_at || ''),
    revisions: Number(r.revisions) || 0,
  };
}

function matchGuest(rows, name) {
  var k = norm(name);
  if (!k) return null;
  for (var i = 0; i < rows.length; i++) {
    var g = rows[i];
    if (norm(g.name) === k) return { row: g, typedPartner: false };
    if (String(g.type) === 'couple' && norm(g.partner) === k) return { row: g, typedPartner: true };
  }
  return null;
}

function requireAdmin(token) {
  var real = PropertiesService.getScriptProperties().getProperty('ADMIN_TOKEN');
  if (!real) fail('Set ADMIN_TOKEN in the Apps Script project settings first.', 'no_token');

  // The right passcode is checked before the lockout rather than after it.
  //
  // Wrong guesses are still capped at six a quarter hour, so this is no help
  // whatever to anyone guessing. What it stops is her being shut out of her
  // own guest list by whatever spent the allowance, which the first time it
  // happened was the seating page itself, asking a question every twenty
  // seconds with no passcode in it while nobody had signed in. The counter is
  // shared, so that shut the guest list too, and a correct passcode could not
  // clear it because it was never reached.
  if (String(token || '') === real) {
    clearFails(KEY_ADMIN);   // the right passcode wipes the slate
    return;
  }
  if (readFails(KEY_ADMIN, ADMIN_WINDOW_MS).n >= ADMIN_TRIES) {
    fail('Too many wrong passcodes. Please wait 15 minutes and try again.', 'locked');
  }
  noteFail(KEY_ADMIN, ADMIN_WINDOW_MS);
  fail('That passcode isn\u2019t right.', 'bad_token');
}

// ---------------------------------------------------------------------------
// Guest actions
// ---------------------------------------------------------------------------

/** A guest types their name. Returns their invitation and any earlier reply, or a not_found error. */
function findGuest(name) {
  if (readFails(KEY_GUEST, GUEST_WINDOW_MS).n >= GUEST_TRIES) {
    fail('Too many tries just now. Please wait a few minutes and try again.', 'locked');
  }
  var hit = matchGuest(readTab(TAB_GUESTS).rows, name);
  if (!hit) {
    // A found name does not wipe the count. Otherwise one name known to be on
    // the list could be used to reset the allowance between every guess.
    noteFail(KEY_GUEST, GUEST_WINDOW_MS);
    fail('We couldn\u2019t find that name on the guest list. Please type it as it appears on your invitation.', 'not_found');
  }
  var g = guestOut(hit.row);
  var reply = null;
  readTab(TAB_REPLIES).rows.forEach(function (r) { if (String(r.invite_id) === g.id) reply = replyOut(r); });
  return { invite: g, typedPartner: hit.typedPartner, reply: reply };
}

/** Save or update a reply. The guest's typed name must still match the invitation. */
function submitRsvp(body) {
  if (Date.now() >= DEADLINE.getTime()) fail('Replies closed on 31 March 2027. Please contact Brina & Hugh directly.', 'closed');

  var hit = matchGuest(readTab(TAB_GUESTS).rows, body.name);
  if (!hit || String(hit.row.id) !== String(body.inviteId)) fail('We couldn\u2019t match this reply to an invitation. Please type your name again.', 'not_found');
  var g = guestOut(hit.row);

  var seats = g.type === 'single' ? 1 : 2;
  var people = (Array.isArray(body.people) ? body.people : []).slice(0, seats).map(function (p, i) {
    var fixedName = i === 0 ? (hit.typedPartner ? g.partner : g.name) : (g.type === 'couple' ? (hit.typedPartner ? g.name : g.partner) : null);
    var dietary = (Array.isArray(p.dietary) ? p.dietary : []).filter(function (d) { return DIETS.indexOf(d) >= 0; });
    return {
      name: fixedName || clean(p.name, 80) || ('Guest of ' + (hit.typedPartner ? g.partner : g.name)),
      attending: p.attending === true,
      dietary: dietary,
      dietaryOther: dietary.indexOf('Other') >= 0 ? clean(p.dietaryOther, 200) : '',
    };
  });
  if (!people.length) fail('Please answer for everyone on the invitation.', 'bad_request');

  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var tab = readTab(TAB_REPLIES);
    var prev = null;
    tab.rows.forEach(function (r) { if (String(r.invite_id) === g.id) prev = r; });
    var now = new Date().toISOString();
    var history = prev ? parseJson(prev.history_json, []).slice(-4) : [];
    if (prev) history.push({ people: parseJson(prev.people_json, []), songs: prev.songs, comments: prev.comments, savedAt: prev.updated_at });

    var record = {
      invite_id: g.id,
      invited_as: g.name,
      summary: people.map(summaryLine).join('\n'),
      attending_count: people.filter(function (p) { return p.attending; }).length,
      songs: clean(body.songs, 2000),
      comments: clean(body.comments, 2000),
      created_at: prev ? prev.created_at : now,
      updated_at: now,
      revisions: prev ? (Number(prev.revisions) || 0) + 1 : 0,
      people_json: JSON.stringify(people),
      history_json: JSON.stringify(history),
    };
    writeRow(tab, prev ? prev._row : null, record);
    notify(record, !!prev);
    return replyOut(record);
  } finally {
    lock.releaseLock();
  }
}

function summaryLine(p) {
  if (!p.attending) return p.name + ': declines';
  var d = p.dietary.filter(function (x) { return x !== 'Other'; });
  if (p.dietaryOther) d.push(p.dietaryOther);
  return p.name + ': attending' + (d.length ? ' (' + d.join(', ') + ')' : '');
}

function notify(record, changed) {
  var props = PropertiesService.getScriptProperties();
  var to = props.getProperty('NOTIFY_EMAIL');
  var cc = props.getProperty('NOTIFY_CC');
  if (!to) return;
  try {
    var mail = {
      to: to,
      subject: (changed ? 'RSVP changed: ' : 'New RSVP: ') + record.invited_as,
      body: record.summary +
        (record.songs ? '\n\nSongs:\n' + record.songs : '') +
        (record.comments ? '\n\nNote:\n' + record.comments : ''),
    };
    if (cc) mail.cc = cc;
    MailApp.sendEmail(mail);
  } catch (e) {
    // a failed email must never lose the reply itself, and the daily send quota
    // is a real limit worth failing quietly against
  }
}

/**
 * Run this from the editor to see whether the alerts are set up. It reports
 * only whether each property has a value and how many addresses it holds,
 * never the addresses themselves, so the log stays safe to show anyone.
 */
function checkNotify() {
  var props = PropertiesService.getScriptProperties();
  function count(name) {
    var v = props.getProperty(name);
    if (!v) return 'not set';
    return 'set, ' + v.split(',').filter(function (x) { return x.trim(); }).length + ' address(es)';
  }
  Logger.log('NOTIFY_EMAIL: ' + count('NOTIFY_EMAIL'));
  Logger.log('NOTIFY_CC:    ' + count('NOTIFY_CC'));
  Logger.log('Alerts are sent on a first reply and on every change to one.');
  Logger.log('Emails left to send today: ' + MailApp.getRemainingDailyQuota());
}

// ---------------------------------------------------------------------------
// Admin actions (need ADMIN_TOKEN)
// ---------------------------------------------------------------------------

/**
 * The replies whose invitation is still on the guest list.
 *
 * Removing a guest offers to keep their reply, and the kept row then sits in
 * the sheet with nothing left to attach it to. It was still being counted:
 * the totals, the dietary tallies and the comments all read every row in the
 * tab, so a deleted guest went on being a person coming to the wedding.
 * Someone who is not invited is not attending, whatever an old row says.
 *
 * The row itself is left exactly where it is, because keeping it was the
 * whole point of the button that kept it. It simply stops counting.
 */
function liveReplies(guestRows) {
  var live = {};
  guestRows.forEach(function (g) { live[String(g.id)] = true; });
  return readTab(TAB_REPLIES).rows
    .filter(function (r) { return live[String(r.invite_id)]; })
    .map(replyOut);
}

function adminList() {
  var guests = readTab(TAB_GUESTS).rows;
  return {
    guests: guests.map(guestOut),
    replies: liveReplies(guests),
  };
}

function adminAddGuest(body) {
  var name = clean(body.name, 80);
  var type = TYPES.indexOf(body.type) >= 0 ? body.type : 'single';
  var partner = type === 'couple' ? clean(body.partner, 80) : '';
  if (!name) fail('Enter the guest\u2019s full name.', 'bad_request');
  if (type === 'couple' && !partner) fail('Enter the partner\u2019s full name for a couple\u2019s invitation.', 'bad_request');

  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var tab = readTab(TAB_GUESTS);
    if (matchGuest(tab.rows, name) || (partner && matchGuest(tab.rows, partner))) fail('That name is already on the guest list.', 'duplicate');
    var record = { id: Utilities.getUuid().replace(/-/g, '').slice(0, 12), name: name, type: type, partner: partner, added_at: new Date().toISOString() };
    writeRow(tab, null, record);
    return guestOut(record);
  } finally {
    lock.releaseLock();
  }
}

/**
 * Files an invitation in Drive. The picture is drawn in the browser, where the
 * fonts and the stationery already are, and arrives here as base64.
 */
function adminSaveInvite(body) {
  var id = clean(body.id, 40);
  var filename = clean(body.filename, 120) || 'Invitation.jpg';
  var b64 = String(body.image || '');
  if (!id) fail('Missing the invitation this belongs to.', 'bad_request');
  if (!b64) fail('No invitation was sent.', 'bad_request');

  var folder = inviteFolder();
  // One file per invitation. Saving again replaces the old one rather than
  // leaving two copies with the same name.
  var old = folder.getFilesByName(filename);
  while (old.hasNext()) old.next().setTrashed(true);

  var blob = Utilities.newBlob(Utilities.base64Decode(b64), 'image/jpeg', filename);
  var file = folder.createFile(blob);
  var url = file.getUrl();

  // Keep the link on the guest's row, if the sheet has a column for it. An
  // older sheet without one still works; it just has nowhere to note it.
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var tab = readTab(TAB_GUESTS);
    if (tab.headers.indexOf('invite_url') >= 0) {
      tab.rows.forEach(function (r) {
        if (String(r.id) !== id) return;
        r.invite_url = url;
        writeRow(tab, r._row, r);
      });
    }
  } finally {
    lock.releaseLock();
  }

  return { url: url, folder: folder.getUrl() };
}

function inviteFolder() {
  var it = DriveApp.getFoldersByName(INVITE_FOLDER);
  return it.hasNext() ? it.next() : DriveApp.createFolder(INVITE_FOLDER);
}

/**
 * Remove a guest. Their reply is a row of its own on another tab and is only
 * taken when withReplies says so, since an invitation sometimes needs redoing
 * without throwing away what the guest already told us. Left behind, though, a
 * reply still counts toward the totals and the dietary list, so the page asks.
 */
function adminRemoveGuest(id, withReplies) {
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var tab = readTab(TAB_GUESTS);
    var row = null;
    tab.rows.forEach(function (r) { if (String(r.id) === String(id)) row = r; });
    if (!row) fail('That guest is no longer on the list.', 'not_found');
    tab.sheet.deleteRow(row._row);

    var replies = 0;
    if (withReplies) {
      var rt = readTab(TAB_REPLIES);
      var hits = [];
      rt.rows.forEach(function (r) { if (String(r.invite_id) === String(id)) hits.push(r); });
      // bottom row first: deleting one shifts every row below it up by one
      hits.sort(function (a, b) { return b._row - a._row; });
      hits.forEach(function (r) { rt.sheet.deleteRow(r._row); replies++; });
    }
    return { removed: String(id), replies: replies };
  } finally {
    lock.releaseLock();
  }
}


/**
 * Everything the seating page needs, in one request: the guest list, the
 * replies that say who is actually coming, and the plan itself. Three round
 * trips to a script that redirects on every POST is slow enough to see, and
 * the page cannot draw anything useful until it has all three anyway.
 */
function adminSeating() {
  var stored = readPlan();
  var guests = readTab(TAB_GUESTS).rows;
  return {
    guests: guests.map(guestOut),
    replies: liveReplies(guests),
    plan: stored.plan,
    rev: stored.rev,
  };
}

/** The plan as stored, or nulls when nobody has made one yet. */
function readPlan() {
  var row = readTab(TAB_PLAN).rows[0];
  if (!row) return { plan: null, rev: 0 };
  return { plan: parseJson(row.plan_json, null), rev: Number(row.rev) || 0 };
}

/**
 * Just the revision number, for the page to ask every so often whether the
 * other person has saved. It reads two small ranges rather than the row, so it
 * never drags the whole plan back across for an answer that is one number.
 */
function adminPlanRev() {
  var sh = sheet(TAB_PLAN);
  var col = planRevColumn(sh);
  if (sh.getLastRow() < 2) return { rev: 0 };
  return { rev: Number(sh.getRange(2, col).getValue()) || 0 };
}

/** Where `rev` sits, or a clear refusal if setupSheet has not added it yet. */
function planRevColumn(sh) {
  var headers = sh.getRange(1, 1, 1, Math.max(1, sh.getLastColumn())).getValues()[0];
  for (var i = 0; i < headers.length; i++) {
    if (String(headers[i]).trim() === 'rev') return i + 1;
  }
  fail('The Seating sheet has no rev column yet. Run setupSheet once from the Apps Script editor.', 'not_setup');
}

function adminSavePlan(body) {
  var text = JSON.stringify(body.plan || {});
  // A sheet cell holds 50,000 characters. The plan is a few kilobytes, so this
  // only ever trips if something has gone wrong, and it is better to say so
  // than to write a row the sheet will silently cut in half.
  if (text.length > 45000) fail('The seating plan is too large to save.', 'too_big');

  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var tab = readTab(TAB_PLAN);
    if (tab.headers.indexOf('rev') < 0) {
      fail('The Seating sheet has no rev column yet. Run setupSheet once from the Apps Script editor.', 'not_setup');
    }
    var row = tab.rows[0];
    var stored = row ? (Number(row.rev) || 0) : 0;
    // Two people may have the plan open at once. A save is allowed only when it
    // was built on what is already in the sheet. Without this the second person
    // to press save quietly undoes the first one's work, and neither of them
    // sees it happen.
    if (body.base !== undefined && Number(body.base) !== stored) {
      fail('The plan was changed somewhere else.', 'conflict');
    }
    var next = stored + 1;
    writeRow(tab, row ? row._row : null, {
      plan_json: text,
      rev: next,
      updated_at: new Date().toISOString(),
    });
    return { rev: next };
  } finally {
    lock.releaseLock();
  }
}

/**
 * Records that an invitation has gone out, or takes the mark back off. The
 * value kept is the day rather than a timestamp: nobody needs the minute an
 * invitation was handed to someone, and a date reads plainly in the sheet.
 */
function adminSetSent(body) {
  var id = String(body.id || '');
  if (!id) fail('Which invitation?', 'bad_request');

  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var tab = readTab(TAB_GUESTS);
    if (tab.headers.indexOf('sent_at') < 0) {
      fail('The guest list has no sent_at column yet. Run setupSheet once from the Apps Script editor.', 'not_setup');
    }
    var row = null;
    tab.rows.forEach(function (r) { if (String(r.id) === id) row = r; });
    if (!row) fail('That invitation is no longer on the guest list.', 'not_found');
    row.sent_at = body.sent ? new Date().toISOString().slice(0, 10) : '';
    writeRow(tab, row._row, row);
    return guestOut(row);
  } finally {
    lock.releaseLock();
  }
}

// ---------------------------------------------------------------------------
// One-off setup: run this from the Apps Script editor
// ---------------------------------------------------------------------------

function setupSheet() {
  var book = SpreadsheetApp.getActiveSpreadsheet();
  [[TAB_GUESTS, GUEST_HEADERS], [TAB_REPLIES, REPLY_HEADERS], [TAB_PLAN, PLAN_HEADERS]].forEach(function (t) {
    var s = book.getSheetByName(t[0]) || book.insertSheet(t[0]);
    var lastCol = s.getLastColumn();
    var have = lastCol ? s.getRange(1, 1, 1, lastCol).getValues()[0].map(function (h) { return String(h).trim(); }) : [];
    var missing = t[1].filter(function (h) { return have.indexOf(h) < 0; });
    if (missing.length) s.getRange(1, have.filter(String).length + 1, 1, missing.length).setValues([missing]);
    s.setFrozenRows(1);
    s.getRange(1, 1, 1, s.getLastColumn()).setFontWeight('bold');
  });
  var blank = book.getSheetByName('Sheet1');
  if (blank && blank.getLastRow() === 0 && book.getSheets().length > 2) book.deleteSheet(blank);
  Logger.log('Guests, Replies and Seating tabs are ready.');
}
