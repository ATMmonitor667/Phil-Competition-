/**
 * Website Service Inquiries — backend for the inquiry forms on joelibabao.com.
 *
 * One Google Apps Script web app receives submissions from the three service
 * pages (College Essay Editing, Ethics Bowl Tutoring, Math Tutoring). It runs
 * on Google's servers as the account that deployed it ("Execute as: Me"), so
 * no API key, token or service-account secret exists anywhere else: the
 * browser talks to this handler, and only this handler talks to Google.
 *
 * For each valid inquiry it:
 *   1. validates every field and every PDF on the server,
 *   2. blocks bots, floods and duplicate submissions,
 *   3. saves any PDFs into a private Drive subfolder for that inquiry,
 *   4. appends ONE row to the "Inquiries" tab of "Website Service Inquiries"
 *      with spreadsheets.values.append (RAW, INSERT_ROWS), columns A-H:
 *        Submitted At | Inquiry ID | Service | Name | Email | Message | PDF Count | Status
 *   5. emails a notification to Joel (Reply-To = the visitor).
 *
 * The endpoint can only ADD inquiries. It never reads back, lists or returns
 * anyone's data; the only thing it returns is the caller's own Inquiry ID.
 *
 * Setup and deployment steps: google/README.md
 */

// ---------------------------------------------------------------------------
// CONFIG (nothing in here is secret)
// ---------------------------------------------------------------------------

const CONFIG = {
  SPREADSHEET_NAME: "Website Service Inquiries",
  SHEET_NAME: "Inquiries",
  APPEND_RANGE: "Inquiries!A1:H",
  ROOT_FOLDER_NAME: "Website Service Inquiries - Uploads",
  TIMEZONE: "America/New_York",

  // Public address shown to visitors in error messages and used for
  // notifications unless the NOTIFY_EMAIL Script Property overrides it.
  PUBLIC_EMAIL: "ji7445@princeton.edu",

  // Page slug -> Service column value. The website sends the slug of the page
  // the form is on (there is no service selector), and anything else is rejected.
  SERVICES: {
    "college-essay-editing": "College Essay Editing",
    "ethics-bowl-tutoring": "Ethics Bowl Tutoring",
    "math-tutoring": "Math Tutoring",
  },

  // Exact column order, A-H.
  HEADERS: ["Submitted At", "Inquiry ID", "Service", "Name", "Email", "Message", "PDF Count", "Status"],
  COLUMN_WIDTHS: [180, 290, 170, 160, 220, 420, 90, 100],
  NEW_STATUS: "New",

  MAX_FILES: 5,
  MAX_TOTAL_BYTES: 10 * 1024 * 1024, // 10 MB, the same limit the website shows and enforces
  MAX_BODY_CHARS: Math.ceil(14.5 * 1024 * 1024), // 10 MB as base64 + text margin
  MAX_TEXT: { name: 200, email: 320, message: 5000, fileName: 120, folderName: 100 },

  MIN_FILL_MS: 3000, // forms submitted faster than this are bots
  RATE_WINDOW_SECONDS: 600, // 10 minutes
  RATE_LIMIT_PER_EMAIL: 3,
  RATE_LIMIT_GLOBAL: 20,
  DEDUPE_SUBMISSION_SECONDS: 21600, // 6 h (CacheService maximum)
  DEDUPE_FINGERPRINT_SECONDS: 900, // 15 min
  LOCK_WAIT_MS: 30000,
};

// Script Property names (Project Settings -> Script properties).
const PROP = {
  // ID of the target spreadsheet. Set it yourself to use an existing
  // spreadsheet (a dedicated "Inquiries" tab is added there); otherwise
  // setup() creates "Website Service Inquiries" and stores its ID here.
  SPREADSHEET_ID: "GOOGLE_SHEETS_SPREADSHEET_ID",
  ROOT_FOLDER_ID: "INQUIRY_UPLOADS_FOLDER_ID",
  NOTIFY_EMAIL: "NOTIFY_EMAIL",
  MIGRATED: "INQ_MIGRATED",
  // The original "Website inquiries" sheet (one tab per service), if any.
  LEGACY_SPREADSHEET_ID: "SPREADSHEET_ID",
};

const COL = { SUBMITTED: 1, ID: 2, SERVICE: 3, NAME: 4, EMAIL: 5, MESSAGE: 6, PDFS: 7, STATUS: 8 };
const NUM_COLS = CONFIG.HEADERS.length;

/** Error whose message is safe to show to a visitor. */
function UserError(message) {
  this.message = message;
}

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------

/**
 * Run once from the editor (and again after changing CONFIG). Idempotent:
 * creates or reuses the spreadsheet and its "Inquiries" tab, writes the
 * header row, freezes it, turns on the filter and creates the private
 * uploads folder. Never touches existing data rows.
 */
function setup() {
  const ss = getSpreadsheet_();
  const sheet = getSheet_(ss);
  formatSheet_(sheet);

  const folder = getRootFolder_();
  assertPrivate_(folder);

  Logger.log("Spreadsheet: " + ss.getUrl());
  Logger.log("Spreadsheet ID (" + PROP.SPREADSHEET_ID + "): " + ss.getId());
  Logger.log("Uploads folder (private): " + folder.getUrl());
  Logger.log("Notifications go to: " + notifyEmail_());
}

function doGet() {
  return json_({ ok: true });
}

function doPost(e) {
  const ctx = { id: "" };
  try {
    return json_(handleInquiry_(e, ctx));
  } catch (err) {
    if (err instanceof UserError) return json_({ ok: false, error: err.message });
    // Inquiry ID and error category only. Never names, emails, messages or files.
    console.error("inquiry " + (ctx.id || "-") + " failed: " + errorType_(err));
    return json_({ ok: false, error: saveFailedMessage_() });
  }
}

// ---------------------------------------------------------------------------
// Pipeline
// ---------------------------------------------------------------------------

function handleInquiry_(e, ctx) {
  // 1. Size guard before parsing, so oversized bodies are cheap to refuse.
  const post = e && e.postData;
  const raw = post && typeof post.contents === "string" ? post.contents : "";
  if (!raw) throw new UserError(saveFailedMessage_());
  if (raw.length > CONFIG.MAX_BODY_CHARS) throw new UserError("Attachments must total 10 MB or less.");

  let data;
  try {
    data = JSON.parse(raw);
  } catch (parseErr) {
    throw new UserError(saveFailedMessage_());
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new UserError(saveFailedMessage_());

  // 2. Spam checks (existing behaviour): the hidden "website" field and a
  //    minimum fill time. Pretend success and store nothing, so bots learn nothing.
  if (data.website) return { ok: true };
  if (typeof data.elapsedMs === "number" && data.elapsedMs >= 0 && data.elapsedMs < CONFIG.MIN_FILL_MS) return { ok: true };

  // 3. Validate fields (the server is the source of truth).
  const inquiry = validateFields_(data);
  ctx.id = inquiry.id;

  // A retry of a submission that was already saved gets its ID back without
  // counting against the rate limit.
  if (inquiry.fromClient && CacheService.getScriptCache().get("sub:" + inquiry.id)) {
    return { ok: true, inquiryId: inquiry.id, duplicate: true };
  }

  // 4. Rate limits (per email address and site-wide).
  enforceRateLimits_(inquiry.email);

  // 5. Validate files completely before anything is written anywhere.
  const files = validateFiles_(data.files);
  inquiry.fingerprint = fingerprint_(inquiry, files);

  // 6. Everything that reads-then-writes shared state happens under the lock,
  //    so two requests carrying the same Inquiry ID can never both append.
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(CONFIG.LOCK_WAIT_MS)) throw new UserError(saveFailedMessage_());
  let saved;
  try {
    const ss = getSpreadsheet_();
    const existing = findDuplicate_(ss, inquiry);
    if (existing) return { ok: true, inquiryId: existing, duplicate: true };

    saved = saveInquiry_(ss, inquiry, files);
    rememberDedupeKeys_(inquiry);
  } finally {
    lock.releaseLock();
  }

  // 7. Notify. The inquiry IS saved, so a failure here is recorded separately
  //    and never reported to the visitor (who would otherwise submit again).
  try {
    sendNotification_(saved);
  } catch (mailErr) {
    console.error("inquiry " + saved.id + " notification failed: " + errorType_(mailErr));
    flagRow_(saved, "Notification email failed " + now_() + ": " + errorType_(mailErr));
  }

  return { ok: true, inquiryId: saved.id };
}

function validateFields_(data) {
  const service = CONFIG.SERVICES.hasOwnProperty(String(data.service)) ? String(data.service) : "";
  if (!service) throw new UserError("Unknown service.");

  const name = cleanLine_(data.name, CONFIG.MAX_TEXT.name);
  const email = cleanLine_(data.email, CONFIG.MAX_TEXT.email);
  const message = cleanMessage_(data.message, CONFIG.MAX_TEXT.message);
  if (!name || !message) throw new UserError("Please fill in your name and message.");
  if (!isValidEmail_(email)) throw new UserError("Please enter a valid email.");

  // The website creates one ID per filled-in form and resends it on every
  // retry, so the Inquiry ID is stable across retries of the same submission.
  let id = "";
  if (data.submissionId != null && data.submissionId !== "") {
    id = String(data.submissionId).toLowerCase();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)) {
      throw new UserError(saveFailedMessage_());
    }
  }

  return {
    id: id || Utilities.getUuid().toLowerCase(),
    fromClient: !!id,
    service: service,
    serviceName: CONFIG.SERVICES[service],
    name: name,
    email: email,
    message: message,
  };
}

/** Returns [{ name, bytes }] of verified PDFs, or throws a UserError. */
function validateFiles_(input) {
  if (input == null) return [];
  if (!Array.isArray(input)) throw new UserError("Only PDF files can be uploaded.");
  if (input.length > CONFIG.MAX_FILES) throw new UserError("Please attach at most " + CONFIG.MAX_FILES + " PDFs.");

  // Estimate decoded size from the base64 length before decoding anything.
  let estimated = 0;
  const encoded = input.map(function (f) {
    if (!f || typeof f !== "object" || typeof f.data !== "string") throw new UserError("Only PDF files can be uploaded.");
    const data = f.data.replace(/\s+/g, "");
    if (!data || data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
      throw new UserError("Only PDF files can be uploaded.");
    }
    estimated += (data.length / 4) * 3 - (data.match(/=+$/) || [""])[0].length;
    return { name: f.name, data: data };
  });
  if (estimated > CONFIG.MAX_TOTAL_BYTES) throw new UserError("Attachments must total 10 MB or less.");

  let total = 0;
  const usedNames = {};
  return encoded.map(function (f) {
    const bytes = Utilities.base64Decode(f.data);
    total += bytes.length;
    if (bytes.length === 0) throw new UserError("Only PDF files can be uploaded.");
    if (total > CONFIG.MAX_TOTAL_BYTES) throw new UserError("Attachments must total 10 MB or less.");
    // File extension and browser MIME type are not trusted; the content must be a PDF.
    if (!hasPdfSignature_(bytes)) throw new UserError("Only PDF files can be uploaded.");
    return { name: uniqueName_(sanitizeFileName_(f.name), usedNames), bytes: bytes };
  });
}

/** Caller must hold the lock. */
function saveInquiry_(ss, inquiry, files) {
  const submittedAt = isoUtc_(new Date());

  // Drive: one private subfolder per inquiry, only when PDFs were attached.
  let folder = null;
  const savedFiles = [];
  if (files.length) {
    const root = getRootFolder_();
    assertPrivate_(root);
    folder = root.createFolder(sanitizeFolderName_(
      submittedAt.slice(0, 10) + " - " + inquiry.name + " - " + inquiry.serviceName + " - " + inquiry.id.slice(0, 8)
    ));
    try {
      folder.setDescription("Inquiry " + inquiry.id + ", submitted " + submittedAt);
      files.forEach(function (f) {
        // Files inherit the root folder's private sharing. Nothing is ever shared.
        const file = folder.createFile(Utilities.newBlob(f.bytes, "application/pdf", f.name));
        savedFiles.push({ name: f.name, url: file.getUrl() });
      });
    } catch (driveErr) {
      trashQuietly_(folder);
      throw driveErr;
    }
  }

  // Sheet: one row, A-H. On failure, roll back the Drive folder so nothing is orphaned.
  let row;
  try {
    row = appendRow_(ss, inquiry.id, [
      submittedAt,
      inquiry.id,
      inquiry.serviceName,
      inquiry.name,
      inquiry.email,
      inquiry.message,
      savedFiles.length,
      CONFIG.NEW_STATUS,
    ]);
  } catch (sheetErr) {
    if (folder) trashQuietly_(folder);
    throw sheetErr;
  }

  return {
    id: inquiry.id,
    row: row,
    spreadsheet: ss,
    submittedAt: submittedAt,
    inquiry: inquiry,
    folderUrl: folder ? folder.getUrl() : "",
    files: savedFiles,
  };
}

/**
 * Appends exactly one row with spreadsheets.values.append and returns its row
 * number. RAW keeps visitor text literal, even a message that starts with "=".
 * If the outcome is unknown (an exception, or a response that does not report
 * one updated row), the sheet is checked for the Inquiry ID before giving up,
 * so a write that did land is never reported as a failure.
 */
function appendRow_(ss, id, values) {
  let response = null;
  let writeErr = null;
  try {
    response = Sheets.Spreadsheets.Values.append(
      { majorDimension: "ROWS", values: [values] },
      ss.getId(),
      CONFIG.APPEND_RANGE,
      { valueInputOption: "RAW", insertDataOption: "INSERT_ROWS" }
    );
  } catch (err) {
    writeErr = err;
  }

  const updates = response && response.updates;
  if (updates && updates.updatedRows === 1) {
    const m = /![A-Z]+(\d+)/.exec(String(updates.updatedRange || ""));
    return m ? Number(m[1]) : findRowById_(ss, id);
  }

  const row = findRowById_(ss, id);
  if (row) return row;
  throw writeErr || new Error("Append did not report exactly one updated row");
}

/** Row number holding this Inquiry ID in column B, or 0. */
function findRowById_(ss, id) {
  const res = Sheets.Spreadsheets.Values.get(ss.getId(), CONFIG.SHEET_NAME + "!B:B", { majorDimension: "COLUMNS" });
  const column = (res && res.values && res.values[0]) || [];
  for (let i = 1; i < column.length; i++) {
    if (String(column[i]).toLowerCase() === id) return i + 1;
  }
  return 0;
}

// ---------------------------------------------------------------------------
// Duplicates and rate limits
// ---------------------------------------------------------------------------

/** Returns the Inquiry ID of an already-saved copy of this inquiry, or "". Caller must hold the lock. */
function findDuplicate_(ss, inquiry) {
  const cache = CacheService.getScriptCache();
  if (inquiry.fromClient) {
    if (cache.get("sub:" + inquiry.id)) return inquiry.id;
    // Durable check: the cache can be evicted, the sheet cannot.
    if (findRowById_(ss, inquiry.id)) {
      cache.put("sub:" + inquiry.id, "1", CONFIG.DEDUPE_SUBMISSION_SECONDS);
      return inquiry.id;
    }
  }
  return cache.get("fp:" + inquiry.fingerprint) || "";
}

function rememberDedupeKeys_(inquiry) {
  const cache = CacheService.getScriptCache();
  if (inquiry.fromClient) cache.put("sub:" + inquiry.id, "1", CONFIG.DEDUPE_SUBMISSION_SECONDS);
  cache.put("fp:" + inquiry.fingerprint, inquiry.id, CONFIG.DEDUPE_FINGERPRINT_SECONDS);
}

/** Same service + email + message + attachment sizes = the same inquiry. */
function fingerprint_(inquiry, files) {
  const sizes = files.map(function (f) { return f.bytes.length; }).sort(function (a, b) { return a - b; });
  const normalized = inquiry.message.replace(/\s+/g, " ").trim().toLowerCase();
  return sha256_([inquiry.service, inquiry.email.toLowerCase(), normalized, sizes.join(",")].join("|"));
}

function enforceRateLimits_(email) {
  const cache = CacheService.getScriptCache();
  const bucket = Math.floor(Date.now() / (CONFIG.RATE_WINDOW_SECONDS * 1000));
  const emailKey = "rl:e:" + bucket + ":" + sha256_(email.toLowerCase()).slice(0, 32);
  const globalKey = "rl:g:" + bucket;
  const counts = cache.getAll([emailKey, globalKey]);
  const perEmail = Number(counts[emailKey] || 0);
  const global = Number(counts[globalKey] || 0);
  if (perEmail >= CONFIG.RATE_LIMIT_PER_EMAIL || global >= CONFIG.RATE_LIMIT_GLOBAL) {
    throw new UserError("Too many inquiries right now. Please try again in a few minutes or email " + CONFIG.PUBLIC_EMAIL + ".");
  }
  // Best effort (not under the lock). Good enough for a low-volume flood guard.
  const ttl = CONFIG.RATE_WINDOW_SECONDS + 60;
  cache.putAll({ [emailKey]: String(perEmail + 1), [globalKey]: String(global + 1) }, ttl);
}

// ---------------------------------------------------------------------------
// Email notification (existing delivery, kept)
// ---------------------------------------------------------------------------

function sendNotification_(saved) {
  if (MailApp.getRemainingDailyQuota() < 1) throw new Error("Daily email quota used up");

  const q = saved.inquiry;
  const sheet = saved.spreadsheet.getSheetByName(CONFIG.SHEET_NAME);
  const rowUrl = saved.spreadsheet.getUrl() + "#gid=" + sheet.getSheetId() + "&range=A" + saved.row;
  const count = saved.files.length;
  const shortId = saved.id.slice(0, 8);
  const subject = oneLine_("New inquiry: " + q.serviceName + " - " + q.name + " (" + shortId + ")").slice(0, 200);

  const text = [
    "New inquiry " + saved.id,
    "Submitted: " + saved.submittedAt + " (UTC)",
    "",
    "Name:     " + q.name,
    "Email:    " + q.email,
    "Service:  " + q.serviceName,
    "",
    "What would you like help with?",
    q.message,
    "",
    count
      ? ["Attachments (" + count + (count === 1 ? " PDF" : " PDFs") + "):", "  Folder: " + saved.folderUrl]
          .concat(saved.files.map(function (f) { return "  - " + f.name + "  " + f.url; }))
          .join("\n")
      : "Attachments: none",
    "",
    "Open this row in Website Service Inquiries: " + rowUrl,
  ].join("\n");

  const h = escapeHtml_;
  const html =
    '<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.5;color:#202124">' +
    "<p><strong>New inquiry</strong> " + h(saved.id) + "<br>Submitted: " + h(saved.submittedAt) + " (UTC)</p>" +
    '<table style="border-collapse:collapse">' +
    "<tr><td style=\"padding:2px 12px 2px 0;color:#5f6368\">Name</td><td>" + h(q.name) + "</td></tr>" +
    "<tr><td style=\"padding:2px 12px 2px 0;color:#5f6368\">Email</td><td><a href=\"mailto:" + h(q.email) + "\">" + h(q.email) + "</a></td></tr>" +
    "<tr><td style=\"padding:2px 12px 2px 0;color:#5f6368\">Service</td><td>" + h(q.serviceName) + "</td></tr>" +
    "</table>" +
    "<p><strong>What would you like help with?</strong></p>" +
    '<p style="white-space:pre-wrap">' + h(q.message) + "</p>" +
    (count
      ? "<p><strong>Attachments (" + count + (count === 1 ? " PDF" : " PDFs") + ")</strong><br>" +
        '<a href="' + h(saved.folderUrl) + '">Open folder</a></p><ul>' +
        saved.files.map(function (f) { return '<li><a href="' + h(f.url) + '">' + h(f.name) + "</a></li>"; }).join("") +
        "</ul>"
      : "<p>Attachments: none</p>") +
    '<p><a href="' + h(rowUrl) + '">Open this row in Website Service Inquiries</a></p>' +
    "</div>";

  MailApp.sendEmail({
    to: notifyEmail_(),
    replyTo: q.email, // validated by isValidEmail_, so no header injection
    name: "joelibabao.com",
    subject: subject,
    body: text,
    htmlBody: html,
  });
}

/** Records a notification failure as a note on the row's Inquiry ID cell. */
function flagRow_(saved, note) {
  try {
    const cell = saved.spreadsheet.getSheetByName(CONFIG.SHEET_NAME).getRange(saved.row, COL.ID);
    const prev = cell.getNote();
    cell.setNote(prev ? prev + "\n" + note : note);
  } catch (ignored) {}
}

// ---------------------------------------------------------------------------
// Spreadsheet: creation and formatting
// ---------------------------------------------------------------------------

function getSpreadsheet_() {
  const props = PropertiesService.getScriptProperties();
  const id = String(props.getProperty(PROP.SPREADSHEET_ID) || "").trim();
  if (id) return SpreadsheetApp.openById(id);
  const ss = SpreadsheetApp.create(CONFIG.SPREADSHEET_NAME);
  ss.getSheets()[0].setName(CONFIG.SHEET_NAME);
  props.setProperty(PROP.SPREADSHEET_ID, ss.getId());
  return ss;
}

function getSheet_(ss) {
  let sheet = ss.getSheetByName(CONFIG.SHEET_NAME);
  if (!sheet) sheet = ss.insertSheet(CONFIG.SHEET_NAME, 0);

  const current = sheet.getRange(1, 1, 1, NUM_COLS).getValues()[0].map(String);
  const blank = current.every(function (v) { return v === ""; });
  const matches = current.join("|") === CONFIG.HEADERS.join("|");
  if (!blank && !matches) {
    // Never overwrite someone else's data in a supplied spreadsheet.
    throw new Error('The "' + CONFIG.SHEET_NAME + '" tab already has different headers. ' +
      "Rename that tab (or point " + PROP.SPREADSHEET_ID + " at another spreadsheet) and run setup again.");
  }
  if (blank) sheet.getRange(1, 1, 1, NUM_COLS).setValues([CONFIG.HEADERS]);
  return sheet;
}

function formatSheet_(sheet) {
  sheet.getRange(1, 1, 1, NUM_COLS).setFontWeight("bold").setBackground("#F1F3F4");
  sheet.setFrozenRows(1);
  CONFIG.COLUMN_WIDTHS.forEach(function (w, i) { sheet.setColumnWidth(i + 1, w); });

  // Whole-column formats, so rows inserted by values.append pick them up.
  const rows = sheet.getMaxRows() - 1;
  if (rows > 0) {
    sheet.getRange(2, 1, rows, NUM_COLS).setVerticalAlignment("top");
    sheet.getRange(2, COL.MESSAGE, rows, 1).setWrapStrategy(SpreadsheetApp.WrapStrategy.WRAP);
  }

  // A filter over the header and every row; appended rows fall inside it.
  const existing = sheet.getFilter();
  if (existing && existing.getRange().getNumRows() < sheet.getMaxRows()) existing.remove();
  if (!sheet.getFilter()) sheet.getRange(1, 1, sheet.getMaxRows(), NUM_COLS).createFilter();
}

// ---------------------------------------------------------------------------
// Drive (PDF storage)
// ---------------------------------------------------------------------------

function getRootFolder_() {
  const props = PropertiesService.getScriptProperties();
  const id = props.getProperty(PROP.ROOT_FOLDER_ID);
  if (id) return DriveApp.getFolderById(id);
  const folder = DriveApp.createFolder(CONFIG.ROOT_FOLDER_NAME);
  folder.setDescription("Private. PDFs uploaded with inquiries from joelibabao.com, one subfolder per inquiry.");
  props.setProperty(PROP.ROOT_FOLDER_ID, folder.getId());
  return folder;
}

/**
 * Tripwire: refuse to store client files if the uploads folder has been shared
 * by link or publicly. The script itself never shares anything.
 */
function assertPrivate_(folder) {
  const access = folder.getSharingAccess();
  if (access === DriveApp.Access.PRIVATE) return;
  const cache = CacheService.getScriptCache();
  if (!cache.get("warned:sharing")) {
    cache.put("warned:sharing", "1", 3600);
    try {
      MailApp.sendEmail(notifyEmail_(), "Action needed: inquiry uploads folder is shared",
        "The Drive folder \"" + CONFIG.ROOT_FOLDER_NAME + "\" is no longer private (" + access + ").\n" +
        "New inquiries with PDFs are being refused until it is set back to Restricted:\n" + folder.getUrl());
    } catch (ignored) {}
  }
  throw new Error("Uploads folder is not private");
}

function trashQuietly_(folder) {
  try {
    folder.setTrashed(true);
  } catch (ignored) {}
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function notifyEmail_() {
  const configured = PropertiesService.getScriptProperties().getProperty(PROP.NOTIFY_EMAIL);
  return configured && configured.trim() ? configured.trim() : CONFIG.PUBLIC_EMAIL;
}

/** Shown whenever an inquiry could not be saved. The website keeps the visitor's entries. */
function saveFailedMessage_() {
  return "We couldn’t submit your inquiry. Your entries are still here. Please try again.";
}

/** Single-line text: trims, removes control characters, caps length. */
function cleanLine_(value, max) {
  return String(value == null ? "" : value).replace(/[\u0000-\u001F\u007F]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

/** Multi-line text: keeps line breaks and tabs, removes other control characters. */
function cleanMessage_(value, max) {
  return String(value == null ? "" : value)
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, "")
    .trim()
    .slice(0, max);
}

function isValidEmail_(email) {
  return email.length <= CONFIG.MAX_TEXT.email &&
    /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/.test(email);
}

/** "%PDF-" must appear in the first 1024 bytes (the PDF spec allows a short preamble). */
function hasPdfSignature_(bytes) {
  const sig = [0x25, 0x50, 0x44, 0x46, 0x2d];
  const end = Math.min(bytes.length - sig.length, 1024 - sig.length);
  for (let i = 0; i <= end; i++) {
    let match = true;
    for (let j = 0; j < sig.length; j++) {
      if ((bytes[i + j] & 0xff) !== sig[j]) { match = false; break; }
    }
    if (match) return true;
  }
  return false;
}

function sanitizeFileName_(name) {
  let base = String(name == null ? "" : name).split(/[\\/]/).pop();
  base = base.replace(/[\u0000-\u001F\u007F]/g, "").replace(/[\\/:*?"<>|]+/g, "_").replace(/\s+/g, " ").trim();
  base = base.replace(/\.pdf$/i, "").replace(/^\.+/, "").trim();
  if (!base) base = "upload";
  return base.slice(0, CONFIG.MAX_TEXT.fileName - 4) + ".pdf";
}

function uniqueName_(name, used) {
  let candidate = name;
  let n = 2;
  while (used[candidate.toLowerCase()]) candidate = name.replace(/\.pdf$/, "") + " (" + n++ + ").pdf";
  used[candidate.toLowerCase()] = true;
  return candidate;
}

function sanitizeFolderName_(name) {
  return name.replace(/[\u0000-\u001F\u007F]/g, "").replace(/[\\/:*?"<>|]+/g, "_").replace(/\s+/g, " ").trim()
    .slice(0, CONFIG.MAX_TEXT.folderName);
}

function oneLine_(s) {
  return String(s).replace(/[\r\n]+/g, " ");
}

function escapeHtml_(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function sha256_(s) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, s, Utilities.Charset.UTF_8)
    .map(function (b) { return ((b & 0xff) + 0x100).toString(16).slice(1); })
    .join("");
}

/** ISO 8601 in UTC, to the second: 2026-12-06T18:47:03Z */
function isoUtc_(date) {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

function now_() {
  return isoUtc_(new Date());
}

/** The error's category for logs, never client data. */
function errorType_(err) {
  return err && err.name ? err.name + ": " + String(err.message || "").slice(0, 120) : String(err).slice(0, 120);
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

// ---------------------------------------------------------------------------
// One-time migration from the original "Website inquiries" spreadsheet
// ---------------------------------------------------------------------------

/**
 * Imports rows from the old "Website inquiries" spreadsheet (one tab per
 * service; columns Submitted, Name, Email, Message, PDFs) into the Inquiries
 * tab in chronological order, and MOVES their PDFs into per-inquiry
 * subfolders. Run setup() first. Run migrateLegacyDryRun() to preview.
 * Can only run once.
 */
function migrateLegacyDryRun() {
  migrateLegacy(true);
}

function migrateLegacy(dryRun) {
  dryRun = dryRun !== false;
  const props = PropertiesService.getScriptProperties();
  if (props.getProperty(PROP.MIGRATED)) throw new Error("Migration already ran.");
  const legacyId = props.getProperty(PROP.LEGACY_SPREADSHEET_ID);
  if (!legacyId) throw new Error("No legacy spreadsheet (Script Property SPREADSHEET_ID) found. Nothing to migrate.");

  const legacy = SpreadsheetApp.openById(legacyId);
  const rows = [];
  Object.keys(CONFIG.SERVICES).forEach(function (slug) {
    const tab = legacy.getSheetByName(CONFIG.SERVICES[slug]);
    if (!tab || tab.getLastRow() < 2) return;
    tab.getRange(2, 1, tab.getLastRow() - 1, 5).getValues().forEach(function (v) {
      if (!v[0] && !v[1] && !v[2]) return;
      rows.push({
        submitted: v[0] instanceof Date ? v[0] : new Date(v[0]),
        name: cleanLine_(v[1], CONFIG.MAX_TEXT.name),
        email: cleanLine_(v[2], CONFIG.MAX_TEXT.email),
        message: cleanMessage_(v[3], CONFIG.MAX_TEXT.message),
        serviceName: CONFIG.SERVICES[slug],
        fileIds: String(v[4] || "").split(/\s+/).map(driveIdFromUrl_).filter(Boolean),
      });
    });
  });
  rows.sort(function (a, b) { return a.submitted - b.submitted; });

  const fileCount = rows.reduce(function (n, r) { return n + r.fileIds.length; }, 0);
  Logger.log((dryRun ? "[DRY RUN] Would import " : "Importing ") + rows.length + " inquiries with " + fileCount + " PDFs.");
  if (dryRun || !rows.length) return;

  const lock = LockService.getScriptLock();
  lock.waitLock(CONFIG.LOCK_WAIT_MS);
  try {
    const ss = getSpreadsheet_();
    getSheet_(ss);
    const root = getRootFolder_();
    assertPrivate_(root);

    rows.forEach(function (r) {
      const id = Utilities.getUuid().toLowerCase();
      const submittedAt = isNaN(r.submitted.getTime()) ? "" : isoUtc_(r.submitted);
      let moved = 0;
      if (r.fileIds.length) {
        const folder = root.createFolder(sanitizeFolderName_(
          submittedAt.slice(0, 10) + " - " + r.name + " - " + r.serviceName + " - " + id.slice(0, 8)
        ));
        folder.setDescription("Inquiry " + id + ", submitted " + submittedAt + " (imported)");
        r.fileIds.forEach(function (fid) {
          try {
            DriveApp.getFileById(fid).moveTo(folder);
            moved++;
          } catch (err) {
            Logger.log("inquiry " + id + ": could not move one file (" + errorType_(err) + ")");
          }
        });
      }
      appendRow_(ss, id, [submittedAt, id, r.serviceName, r.name, r.email, r.message, moved, CONFIG.NEW_STATUS]);
    });
    props.setProperty(PROP.MIGRATED, now_());
    legacy.rename(legacy.getName() + " (archived)");
    Logger.log("Done. Imported " + rows.length + " inquiries. Legacy sheet renamed to \"" + legacy.getName() + "\".");
  } finally {
    lock.releaseLock();
  }
}

function driveIdFromUrl_(url) {
  const m = /\/d\/([A-Za-z0-9_-]{20,})/.exec(url) || /[?&]id=([A-Za-z0-9_-]{20,})/.exec(url);
  return m ? m[1] : "";
}
