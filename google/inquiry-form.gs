/**
 * Client Inquiries API — backend for the inquiry forms on joelibabao.com.
 *
 * One Google Apps Script web app receives submissions from every service page.
 * It runs on Google's servers as the account that deployed it ("Execute as: Me"),
 * so no API key, token or service-account secret exists anywhere else.
 *
 * For each inquiry it:
 *   1. validates every field and every PDF server-side,
 *   2. blocks bots, floods and duplicate submissions,
 *   3. assigns an Inquiry ID (INQ-0001, INQ-0002, ...),
 *   4. saves PDFs into a private Drive subfolder for that inquiry,
 *   5. appends one row to the master sheet "Client Inquiries",
 *   6. emails a notification with links (Reply-To = the client).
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
  SPREADSHEET_NAME: "Client Inquiries",
  SHEET_NAME: "Inquiries",
  ROOT_FOLDER_NAME: "Client Inquiries - Uploads",
  TIMEZONE: "America/New_York",

  // Public address shown to visitors in error messages and used for notifications
  // unless the NOTIFY_EMAIL Script Property overrides it.
  PUBLIC_EMAIL: "ji7445@princeton.edu",

  // Page slug -> "Service requested". The website sends the slug of the page the
  // form is on, so visitors never choose a service. Anything else is rejected.
  SERVICES: {
    "college-essay-editing": "College Essay Editing",
    "ethics-bowl-tutoring": "Ethics Bowl Tutoring",
    "math-tutoring": "Math Tutoring",
  },

  HEADERS: [
    "Inquiry ID",
    "Date and time submitted",
    "Name",
    "Email",
    "Service requested",
    "What would you like help with?",
    "Uploaded PDFs",
    "Client status",
    "Last contacted",
    "Next follow up",
    "Notes",
  ],
  COLUMN_WIDTHS: [90, 160, 160, 220, 170, 420, 110, 190, 120, 120, 320],

  STATUSES: ["New", "Contacted", "Consultation Scheduled", "Active Client", "Inactive Client", "Declined"],
  CLOSED_STATUSES: ["Inactive Client", "Declined"],
  OPEN_PIPELINE_STATUSES: ["New", "Contacted", "Consultation Scheduled"],
  STATUS_COLORS: {
    "New": { bg: "#E8F0FE", fg: "#1A56DB" },
    "Contacted": { bg: "#FEF7E0", fg: "#8A5A00" },
    "Consultation Scheduled": { bg: "#F3E8FD", fg: "#6B21A8" },
    "Active Client": { bg: "#E6F4EA", fg: "#137333" },
    "Inactive Client": { bg: "#F1F3F4", fg: "#5F6368" },
    "Declined": { bg: "#F1F3F4", fg: "#5F6368" },
  },

  // "Next follow up" for a new inquiry = submitted date + N days. 0 = leave blank.
  DEFAULT_FOLLOW_UP_DAYS: 2,

  MAX_FILES: 5,
  MAX_TOTAL_BYTES: 10 * 1024 * 1024, // 10 MB, same limit as the website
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

// Script Property names. Distinct from the legacy SPREADSHEET_ID / FOLDER_ID so
// the old "Website inquiries" sheet is never touched by mistake.
const PROP = {
  NOTIFY_EMAIL: "NOTIFY_EMAIL",
  SPREADSHEET_ID: "INQ_SPREADSHEET_ID",
  ROOT_FOLDER_ID: "INQ_ROOT_FOLDER_ID",
  NEXT_SEQ: "INQ_NEXT_SEQ",
  MIGRATED: "INQ_MIGRATED",
  LEGACY_SPREADSHEET_ID: "SPREADSHEET_ID",
  LEGACY_FOLDER_ID: "FOLDER_ID",
};

const COL = { ID: 1, SUBMITTED: 2, NAME: 3, EMAIL: 4, SERVICE: 5, MESSAGE: 6, PDFS: 7, STATUS: 8, LAST: 9, NEXT: 10, NOTES: 11 };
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
 * creates or updates the spreadsheet, formatting, dropdown, conditional
 * formatting, filters, filter views and the private uploads folder.
 * Never touches existing data rows.
 */
function setup() {
  const ss = getSpreadsheet_();
  ss.setSpreadsheetTimeZone(CONFIG.TIMEZONE);
  const sheet = getSheet_(ss);
  formatSheet_(sheet);
  applyConditionalFormatting_(sheet);
  applyFilters_(ss, sheet);

  const folder = getRootFolder_();
  assertPrivate_(folder);

  syncNextSeq_(sheet);

  Logger.log("Spreadsheet: " + ss.getUrl());
  Logger.log("Uploads folder (private): " + folder.getUrl());
  Logger.log("Notifications go to: " + notifyEmail_());
}

function doGet() {
  return json_({ ok: true });
}

function doPost(e) {
  try {
    return json_(handleInquiry_(e));
  } catch (err) {
    if (err instanceof UserError) return json_({ ok: false, error: err.message });
    console.error("doPost failed: " + errorType_(err));
    return json_({ ok: false, error: genericError_() });
  }
}

// ---------------------------------------------------------------------------
// Pipeline
// ---------------------------------------------------------------------------

function handleInquiry_(e) {
  // 1. Size guard before parsing, so oversized bodies are cheap to refuse.
  const post = e && e.postData;
  const raw = post && typeof post.contents === "string" ? post.contents : "";
  if (!raw) throw new UserError(genericError_());
  if (raw.length > CONFIG.MAX_BODY_CHARS) throw new UserError("Attachments must total 10 MB or less.");

  let data;
  try {
    data = JSON.parse(raw);
  } catch (parseErr) {
    throw new UserError(genericError_());
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new UserError(genericError_());

  // 2. Bot checks: pretend success, store nothing, so bots learn nothing.
  if (data.website) return { ok: true };
  if (typeof data.elapsedMs === "number" && data.elapsedMs >= 0 && data.elapsedMs < CONFIG.MIN_FILL_MS) return { ok: true };

  // 3. Validate fields (the server is the source of truth).
  const inquiry = validateFields_(data);

  // A retry of an inquiry that was already saved gets its original ID back
  // without counting against the rate limit.
  if (inquiry.submissionId) {
    const seen = CacheService.getScriptCache().get("sub:" + inquiry.submissionId);
    if (seen) return { ok: true, inquiryId: seen, duplicate: true };
  }

  // 4. Rate limits (per email address and site-wide).
  enforceRateLimits_(inquiry.email);

  // 5. Validate files completely before anything is written anywhere.
  const files = validateFiles_(data.files);
  inquiry.fingerprint = fingerprint_(inquiry, files);

  // 6-12. Everything that reads-then-writes shared state happens under the lock.
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(CONFIG.LOCK_WAIT_MS)) throw new UserError(genericError_());
  let saved;
  try {
    const existing = findDuplicate_(inquiry);
    if (existing) return { ok: true, inquiryId: existing, duplicate: true };

    saved = saveInquiry_(inquiry, files);
    rememberDedupeKeys_(inquiry, saved.id);
  } finally {
    lock.releaseLock();
  }

  // 13. Notify. A failure here must not fail the submission: the inquiry IS saved,
  //     and reporting an error would make the visitor resubmit.
  try {
    sendNotification_(saved);
  } catch (mailErr) {
    console.error(saved.id + " notify failed: " + errorType_(mailErr));
    flagRow_(saved, "Notification email failed " + now_() + ": " + String(mailErr && mailErr.message || mailErr).slice(0, 200));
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

  let submissionId = "";
  if (data.submissionId != null && data.submissionId !== "") {
    submissionId = String(data.submissionId).toLowerCase();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(submissionId)) {
      throw new UserError(genericError_());
    }
  }

  return {
    service: service,
    serviceName: CONFIG.SERVICES[service],
    name: name,
    email: email,
    message: message,
    submissionId: submissionId,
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

function saveInquiry_(inquiry, files) {
  const ss = getSpreadsheet_();
  const sheet = getSheet_(ss);
  const id = nextInquiryId_(sheet);
  const submitted = new Date();

  // Drive: one private subfolder per inquiry, only when PDFs were attached.
  let folder = null;
  const savedFiles = [];
  if (files.length) {
    const root = getRootFolder_();
    assertPrivate_(root);
    const folderName = sanitizeFolderName_(id + " - " + inquiry.name + " - " + inquiry.serviceName);
    folder = root.createFolder(folderName);
    try {
      folder.setDescription("Inquiry " + id + ", submitted " + formatStamp_(submitted));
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

  // Sheet: write the row. On failure, roll back the Drive folder so nothing is orphaned.
  let row;
  try {
    row = writeRow_(sheet, {
      id: id,
      submitted: submitted,
      name: inquiry.name,
      email: inquiry.email,
      serviceName: inquiry.serviceName,
      message: inquiry.message,
      fileCount: savedFiles.length,
      folderUrl: folder ? folder.getUrl() : "",
      status: "New",
      nextFollowUp: CONFIG.DEFAULT_FOLLOW_UP_DAYS > 0 ? addDays_(submitted, CONFIG.DEFAULT_FOLLOW_UP_DAYS) : "",
    });
  } catch (sheetErr) {
    if (folder) trashQuietly_(folder);
    throw sheetErr;
  }

  return {
    id: id,
    row: row,
    sheet: sheet,
    spreadsheet: ss,
    submitted: submitted,
    inquiry: inquiry,
    folderUrl: folder ? folder.getUrl() : "",
    files: savedFiles,
  };
}

/** Appends one inquiry row. Returns its row number. Caller must hold the lock. */
function writeRow_(sheet, r) {
  const row = Math.max(sheet.getLastRow(), 1) + 1;
  // Keep the last row empty and grow the sheet from inside, so the filter,
  // dropdown, date validation and conditional formatting ranges grow with it.
  if (row >= sheet.getMaxRows()) sheet.insertRowsBefore(sheet.getMaxRows(), 500);

  sheet.getRange(row, 1, 1, NUM_COLS).setValues([[
    r.id,
    r.submitted,
    guardFormula_(r.name),
    "", // email: rich text below
    r.serviceName,
    guardFormula_(r.message),
    "", // PDFs: rich text below
    r.status || "New",
    r.lastContacted || "",
    r.nextFollowUp || "",
    r.notes ? guardFormula_(r.notes) : "",
  ]]);

  // Rich-text links (not =HYPERLINK formulas), so no formula is ever built from client input.
  if (r.email) {
    sheet.getRange(row, COL.EMAIL).setRichTextValue(
      SpreadsheetApp.newRichTextValue().setText(r.email).setLinkUrl("mailto:" + r.email).build()
    );
  }
  if (r.fileCount > 0 && r.folderUrl) {
    const label = r.fileCount === 1 ? "1 PDF" : r.fileCount + " PDFs";
    sheet.getRange(row, COL.PDFS).setRichTextValue(
      SpreadsheetApp.newRichTextValue().setText(label).setLinkUrl(r.folderUrl).build()
    );
  }
  SpreadsheetApp.flush();
  return row;
}

// ---------------------------------------------------------------------------
// Duplicates, rate limits, IDs
// ---------------------------------------------------------------------------

function findDuplicate_(inquiry) {
  const cache = CacheService.getScriptCache();
  if (inquiry.submissionId) {
    const bySubmission = cache.get("sub:" + inquiry.submissionId);
    if (bySubmission) return bySubmission;
  }
  return cache.get("fp:" + inquiry.fingerprint);
}

function rememberDedupeKeys_(inquiry, id) {
  const cache = CacheService.getScriptCache();
  if (inquiry.submissionId) cache.put("sub:" + inquiry.submissionId, id, CONFIG.DEDUPE_SUBMISSION_SECONDS);
  cache.put("fp:" + inquiry.fingerprint, id, CONFIG.DEDUPE_FINGERPRINT_SECONDS);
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

/** Next "INQ-0042". Caller must hold the lock. */
function nextInquiryId_(sheet) {
  const props = PropertiesService.getScriptProperties();
  let seq = Number(props.getProperty(PROP.NEXT_SEQ));
  if (!seq || seq < 1) seq = highestSeqInSheet_(sheet) + 1;
  props.setProperty(PROP.NEXT_SEQ, String(seq + 1));
  return "INQ-" + String(seq).padStart(4, "0");
}

function syncNextSeq_(sheet) {
  const props = PropertiesService.getScriptProperties();
  const fromSheet = highestSeqInSheet_(sheet) + 1;
  const current = Number(props.getProperty(PROP.NEXT_SEQ)) || 0;
  if (current < fromSheet) props.setProperty(PROP.NEXT_SEQ, String(fromSheet));
}

function highestSeqInSheet_(sheet) {
  const last = sheet.getLastRow();
  if (last < 2) return 0;
  return sheet.getRange(2, COL.ID, last - 1, 1).getValues().reduce(function (max, r) {
    const m = /^INQ-(\d+)$/.exec(String(r[0]));
    return m ? Math.max(max, Number(m[1])) : max;
  }, 0);
}

// ---------------------------------------------------------------------------
// Email notification
// ---------------------------------------------------------------------------

function sendNotification_(saved) {
  if (MailApp.getRemainingDailyQuota() < 1) throw new Error("Daily email quota used up");

  const q = saved.inquiry;
  const rowUrl = saved.spreadsheet.getUrl() + "#gid=" + saved.sheet.getSheetId() + "&range=A" + saved.row;
  const received = formatStamp_(saved.submitted) + " (" + CONFIG.TIMEZONE + ")";
  const count = saved.files.length;
  const subject = oneLine_("New inquiry: " + q.serviceName + " - " + q.name + " (" + saved.id + ")").slice(0, 200);

  const text = [
    "New inquiry " + saved.id,
    "Received: " + received,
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
    "Open this row in Client Inquiries: " + rowUrl,
  ].join("\n");

  const h = escapeHtml_;
  const html =
    '<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.5;color:#202124">' +
    "<p><strong>New inquiry " + h(saved.id) + "</strong><br>Received: " + h(received) + "</p>" +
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
    '<p><a href="' + h(rowUrl) + '">Open this row in Client Inquiries</a></p>' +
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

function flagRow_(saved, note) {
  try {
    const cell = saved.sheet.getRange(saved.row, COL.ID);
    const prev = cell.getNote();
    cell.setNote(prev ? prev + "\n" + note : note);
  } catch (ignored) {}
}

// ---------------------------------------------------------------------------
// Spreadsheet: creation and formatting
// ---------------------------------------------------------------------------

function getSpreadsheet_() {
  const props = PropertiesService.getScriptProperties();
  const id = props.getProperty(PROP.SPREADSHEET_ID);
  if (id) return SpreadsheetApp.openById(id);
  const ss = SpreadsheetApp.create(CONFIG.SPREADSHEET_NAME);
  ss.getSheets()[0].setName(CONFIG.SHEET_NAME);
  props.setProperty(PROP.SPREADSHEET_ID, ss.getId());
  return ss;
}

function getSheet_(ss) {
  let sheet = ss.getSheetByName(CONFIG.SHEET_NAME);
  if (!sheet) sheet = ss.insertSheet(CONFIG.SHEET_NAME, 0);
  if (sheet.getLastRow() === 0) {
    sheet.getRange(1, 1, 1, NUM_COLS).setValues([CONFIG.HEADERS]);
  }
  return sheet;
}

function formatSheet_(sheet) {
  if (sheet.getMaxColumns() > NUM_COLS) sheet.deleteColumns(NUM_COLS + 1, sheet.getMaxColumns() - NUM_COLS);
  if (sheet.getMaxRows() < 1000) sheet.insertRowsAfter(sheet.getMaxRows(), 1000 - sheet.getMaxRows());

  const header = sheet.getRange(1, 1, 1, NUM_COLS);
  header.setValues([CONFIG.HEADERS])
    .setFontWeight("bold")
    .setBackground("#F1F3F4")
    .setVerticalAlignment("middle")
    .setWrapStrategy(SpreadsheetApp.WrapStrategy.WRAP);
  sheet.setFrozenRows(1);
  CONFIG.COLUMN_WIDTHS.forEach(function (w, i) { sheet.setColumnWidth(i + 1, w); });

  const rows = sheet.getMaxRows() - 1;
  const col = function (c) { return sheet.getRange(2, c, rows, 1); };

  sheet.getRange(2, 1, rows, NUM_COLS)
    .setVerticalAlignment("top")
    .setWrapStrategy(SpreadsheetApp.WrapStrategy.CLIP);
  col(COL.MESSAGE).setWrapStrategy(SpreadsheetApp.WrapStrategy.WRAP);
  col(COL.NOTES).setWrapStrategy(SpreadsheetApp.WrapStrategy.WRAP);

  col(COL.ID).setNumberFormat("@");
  col(COL.SUBMITTED).setNumberFormat("mmm d, yyyy h:mm am/pm");
  col(COL.LAST).setNumberFormat("mmm d, yyyy");
  col(COL.NEXT).setNumberFormat("mmm d, yyyy");

  col(COL.STATUS).setDataValidation(
    SpreadsheetApp.newDataValidation()
      .requireValueInList(CONFIG.STATUSES, true)
      .setAllowInvalid(false)
      .setHelpText("Choose a status from the list.")
      .build()
  );
  const dateRule = SpreadsheetApp.newDataValidation()
    .requireDate()
    .setAllowInvalid(false)
    .setHelpText("Enter a date (double-click for a date picker).")
    .build();
  col(COL.LAST).setDataValidation(dateRule);
  col(COL.NEXT).setDataValidation(dateRule);
}

function applyConditionalFormatting_(sheet) {
  const rows = sheet.getMaxRows() - 1;
  const range = function (c1, c2) { return sheet.getRange(2, c1, rows, c2 - c1 + 1); };
  const open = 'AND($H2<>"' + CONFIG.CLOSED_STATUSES.join('",$H2<>"') + '")';
  const overdue = '=AND($J2<>"",$J2<TODAY(),' + open + ")";
  const dueToday = '=AND($J2<>"",$J2=TODAY(),' + open + ")";
  const closed = '=OR($H2="' + CONFIG.CLOSED_STATUSES.join('",$H2="') + '")';
  const rowWithoutStatus = [range(COL.ID, COL.PDFS), range(COL.LAST, COL.NOTES)];

  // Order matters: for each cell, the first matching rule wins.
  const rules = [];
  CONFIG.STATUSES.forEach(function (s) {
    const c = CONFIG.STATUS_COLORS[s];
    rules.push(SpreadsheetApp.newConditionalFormatRule().whenTextEqualTo(s)
      .setBackground(c.bg).setFontColor(c.fg).setRanges([range(COL.STATUS, COL.STATUS)]).build());
  });
  rules.push(SpreadsheetApp.newConditionalFormatRule().whenFormulaSatisfied(overdue)
    .setBackground("#FCE8E6").setFontColor("#B3261E").setBold(true).setRanges([range(COL.NEXT, COL.NEXT)]).build());
  rules.push(SpreadsheetApp.newConditionalFormatRule().whenFormulaSatisfied(overdue)
    .setBackground("#FCE8E6").setRanges(rowWithoutStatus).build());
  rules.push(SpreadsheetApp.newConditionalFormatRule().whenFormulaSatisfied(dueToday)
    .setBackground("#FEF7E0").setRanges(rowWithoutStatus).build());
  rules.push(SpreadsheetApp.newConditionalFormatRule().whenFormulaSatisfied(closed)
    .setFontColor("#9AA0A6").setRanges(rowWithoutStatus).build());

  sheet.setConditionalFormatRules(rules);
}

/** A basic filter on every column, plus saved filter views per service. */
function applyFilters_(ss, sheet) {
  const existing = sheet.getFilter();
  if (existing && existing.getRange().getNumRows() < sheet.getMaxRows()) existing.remove();
  if (!sheet.getFilter()) sheet.getRange(1, 1, sheet.getMaxRows(), NUM_COLS).createFilter();

  const sheetId = sheet.getSheetId();
  const ourTitles = Object.keys(CONFIG.SERVICES).map(function (k) { return CONFIG.SERVICES[k]; })
    .concat(["Follow-ups due", "Open pipeline"]);

  // Replace only the filter views this script owns.
  const meta = Sheets.Spreadsheets.get(ss.getId(), { fields: "sheets(properties.sheetId,filterViews(filterViewId,title))" });
  const requests = [];
  (meta.sheets || []).forEach(function (s) {
    if (s.properties.sheetId !== sheetId) return;
    (s.filterViews || []).forEach(function (fv) {
      if (ourTitles.indexOf(fv.title) !== -1) requests.push({ deleteFilterView: { filterId: fv.filterViewId } });
    });
  });

  const view = function (title, columnIndex, condition) {
    return {
      addFilterView: {
        filter: {
          title: title,
          range: { sheetId: sheetId, startRowIndex: 0, startColumnIndex: 0, endColumnIndex: NUM_COLS },
          sortSpecs: [{ dimensionIndex: COL.SUBMITTED - 1, sortOrder: "DESCENDING" }],
          filterSpecs: [{ columnIndex: columnIndex, filterCriteria: { condition: condition } }],
        },
      },
    };
  };
  Object.keys(CONFIG.SERVICES).forEach(function (slug) {
    requests.push(view(CONFIG.SERVICES[slug], COL.SERVICE - 1,
      { type: "TEXT_EQ", values: [{ userEnteredValue: CONFIG.SERVICES[slug] }] }));
  });
  const notClosed = 'H2<>"' + CONFIG.CLOSED_STATUSES.join('",H2<>"') + '"';
  requests.push(view("Follow-ups due", COL.NEXT - 1,
    { type: "CUSTOM_FORMULA", values: [{ userEnteredValue: '=AND(J2<>"",J2<=TODAY(),' + notClosed + ")" }] }));
  requests.push(view("Open pipeline", COL.STATUS - 1,
    { type: "CUSTOM_FORMULA", values: [{ userEnteredValue: '=OR(H2="' + CONFIG.OPEN_PIPELINE_STATUSES.join('",H2="') + '")' }] }));

  Sheets.Spreadsheets.batchUpdate({ requests: requests }, ss.getId());
}

// ---------------------------------------------------------------------------
// Drive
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

function genericError_() {
  return "Something went wrong. Please email " + CONFIG.PUBLIC_EMAIL + " instead.";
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

/** Stops spreadsheet formula injection: values starting with = + - @ tab or CR stay text. */
function guardFormula_(value) {
  return /^[=+\-@\t\r]/.test(value) ? "'" + value : value;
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

/** Midnight (script timezone) N days after the given date. */
function addDays_(date, days) {
  const parts = Utilities.formatDate(date, CONFIG.TIMEZONE, "yyyy-M-d").split("-").map(Number);
  return new Date(parts[0], parts[1] - 1, parts[2] + days);
}

function formatStamp_(date) {
  return Utilities.formatDate(date, CONFIG.TIMEZONE, "MMM d, yyyy h:mm a");
}

function now_() {
  return formatStamp_(new Date());
}

/** Logs only the error type, never client data. */
function errorType_(err) {
  return err && err.name ? err.name + ": " + String(err.message || "").slice(0, 120) : String(err).slice(0, 120);
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

// ---------------------------------------------------------------------------
// One-time migration from the legacy "Website inquiries" spreadsheet
// ---------------------------------------------------------------------------

/**
 * Imports rows from the old "Website inquiries" spreadsheet (one tab per
 * service; columns Submitted, Name, Email, Message, PDFs) into Client
 * Inquiries in chronological order, and MOVES their PDFs into per-inquiry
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
    const sheet = getSheet_(ss);
    if (sheet.getLastRow() > 1) Logger.log("Note: Client Inquiries already has rows; imported rows are appended after them.");
    const root = getRootFolder_();
    assertPrivate_(root);

    rows.forEach(function (r) {
      const id = nextInquiryId_(sheet);
      let folderUrl = "";
      let moved = 0;
      if (r.fileIds.length) {
        const folder = root.createFolder(sanitizeFolderName_(id + " - " + r.name + " - " + r.serviceName));
        folder.setDescription("Inquiry " + id + ", submitted " + formatStamp_(r.submitted) + " (imported)");
        r.fileIds.forEach(function (fid) {
          try {
            DriveApp.getFileById(fid).moveTo(folder);
            moved++;
          } catch (err) {
            Logger.log(id + ": could not move one file (" + errorType_(err) + ")");
          }
        });
        folderUrl = folder.getUrl();
      }
      writeRow_(sheet, {
        id: id,
        submitted: r.submitted,
        name: r.name,
        email: r.email,
        serviceName: r.serviceName,
        message: r.message,
        fileCount: moved,
        folderUrl: folderUrl,
        status: "New",
        nextFollowUp: "",
      });
    });
    props.setProperty(PROP.MIGRATED, new Date().toISOString());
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
