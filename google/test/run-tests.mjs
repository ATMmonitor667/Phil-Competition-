// Backend tests for google/inquiry-form.gs, run against an in-memory emulation
// of Apps Script (see harness.mjs). Usage:  node google/test/run-tests.mjs

process.env.TZ = "America/New_York";
const { createEnv, pdfBase64 } = await import("./harness.mjs");
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

const SERVICES = {
  "college-essay-editing": "College Essay Editing",
  "ethics-bowl-tutoring": "Ethics Bowl Tutoring",
  "math-tutoring": "Math Tutoring",
};
const RESPONSE_KEYS = new Set(["ok", "inquiryId", "duplicate", "error"]);

let passed = 0;
const failures = [];
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ok   ${name}`);
  } catch (err) {
    failures.push(name);
    console.log(`  FAIL ${name}\n       ${String(err && err.stack || err).split("\n").slice(0, 4).join("\n       ")}`);
  }
}

function ready() {
  const env = createEnv();
  env.sandbox.setup();
  return env;
}
const inquiry = (over = {}) => ({
  v: 1,
  submissionId: randomUUID(),
  service: "math-tutoring",
  name: "Jane Doe",
  email: "jane@example.com",
  message: "My son needs help with AP Calc BC.",
  website: "",
  elapsedMs: 15000,
  files: [],
  ...over,
});
const send = (env, over) => {
  const res = env.post(inquiry(over));
  for (const k of Object.keys(res)) assert.ok(RESPONSE_KEYS.has(k), `unexpected response key ${k}`);
  return res;
};
const nothingWritten = (env) => {
  assert.equal(env.rows().length, 0, "no rows");
  assert.equal(env.subfolders().length, 0, "no folders");
  assert.equal(env.state.mail.length, 0, "no mail");
};
const SAVE_FAILED = "We couldn\u2019t submit your inquiry. Your entries are still here. Please try again.";
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const values = (env) => env.rows().map((r) => r.map((c) => c.value));

console.log("\nSetup and spreadsheet");

test("setup creates Website Service Inquiries > Inquiries with the exact A-H headers", () => {
  const env = ready();
  const ss = env.ss();
  assert.equal(ss.getName(), "Website Service Inquiries");
  assert.equal(ss.getSheets().length, 1);
  const sheet = env.sheet()._raw;
  assert.deepEqual(sheet.cells[0].map((c) => c.value), [
    "Submitted At", "Inquiry ID", "Service", "Name", "Email", "Message", "PDF Count", "Status",
  ]);
  assert.equal(sheet.frozen, 1, "row 1 frozen");
  assert.ok(sheet.filter && sheet.filter.numCols === 8 && sheet.filter.numRows === sheet.maxRows, "filter on");
  assert.equal(env.rootFolder().name, "Website Service Inquiries - Uploads");
  assert.equal(env.rootFolder().access, "PRIVATE");
  assert.equal(env.state.props.GOOGLE_SHEETS_SPREADSHEET_ID, ss.getId());
});

test("setup is idempotent and never touches data rows", () => {
  const env = ready();
  send(env, {});
  env.sandbox.setup();
  env.sandbox.setup();
  assert.equal(env.rows().length, 1);
  assert.equal(env.state.spreadsheets.size, 1);
});

test("A spreadsheet Joel supplies gets a dedicated Inquiries tab; his other tabs are untouched", () => {
  const env = createEnv();
  const his = env.makeSpreadsheet("Joel's tracker");
  his.getSheets()[0].getRange(1, 1, 1, 2).setValues([["Student", "Notes"]]);
  env.state.props.GOOGLE_SHEETS_SPREADSHEET_ID = his.getId();
  env.sandbox.setup();
  assert.equal(env.state.spreadsheets.size, 1, "no new spreadsheet created");
  assert.deepEqual(his.getSheets().map((s) => s.getName()), ["Inquiries", "Sheet1"]);
  assert.equal(his.getSheetByName("Sheet1")._raw.cells[0][0].value, "Student");
  assert.equal(send(env, {}).ok, true);
  assert.equal(env.rows().length, 1);
});

test("An existing Inquiries tab with different headers is never overwritten", () => {
  const env = createEnv();
  const his = env.makeSpreadsheet("Joel's tracker");
  his.insertSheet("Inquiries", 0).getRange(1, 1, 1, 2).setValues([["Something", "Else"]]);
  env.state.props.GOOGLE_SHEETS_SPREADSHEET_ID = his.getId();
  assert.throws(() => env.sandbox.setup(), /already has different headers/);
  assert.equal(his.getSheetByName("Inquiries")._raw.cells[0][0].value, "Something");
});

console.log("\nEvery service page");

for (const [slug, title] of Object.entries(SERVICES)) {
  test(`${slug}: inquiry without PDFs -> one row A-H, service from the page, status New`, () => {
    const env = ready();
    const id = randomUUID();
    const res = send(env, { service: slug, submissionId: id, message: "Line one\nLine two\n\nLine four" });
    assert.deepEqual(res, { ok: true, inquiryId: id });
    const rows = values(env);
    assert.equal(rows.length, 1);
    const [submittedAt, inquiryId, service, name, email, message, pdfCount, status] = rows[0];
    assert.match(submittedAt, ISO_UTC, "server timestamp, ISO 8601 UTC");
    assert.ok(Math.abs(Date.parse(submittedAt) - Date.now()) < 5000);
    assert.equal(inquiryId, id, "Inquiry ID is the submission's stable ID");
    assert.equal(service, title);
    assert.equal(name, "Jane Doe");
    assert.equal(email, "jane@example.com");
    assert.equal(message, "Line one\nLine two\n\nLine four", "full message, line breaks kept");
    assert.equal(pdfCount, 0);
    assert.equal(status, "New");
    assert.equal(env.subfolders().length, 0);

    const [m] = env.state.mail;
    assert.equal(m.to, "ji7445@princeton.edu");
    assert.equal(m.replyTo, "jane@example.com", "reply goes to the visitor");
    assert.equal(m.subject, `New inquiry: ${title} - Jane Doe (${id.slice(0, 8)})`);
    for (const s of ["Jane Doe", "jane@example.com", title, "Line two", "Attachments: none"]) assert.ok(m.body.includes(s), s);
  });

  test(`${slug}: inquiry with a PDF -> PDF Count 1, PDF stored privately and linked in the email`, () => {
    const env = ready();
    const res = send(env, { service: slug, files: [{ name: "practice-test.pdf", data: pdfBase64(5000) }] });
    assert.equal(res.ok, true);
    const [folder] = env.subfolders();
    assert.ok(folder.name.includes(`Jane Doe - ${title}`));
    const [file] = env.filesIn(folder);
    assert.equal(file.name, "practice-test.pdf");
    assert.equal(file.mime, "application/pdf");
    assert.equal(file.size, 5000);
    assert.equal(values(env)[0][6], 1, "PDF Count");
    assert.ok(!values(env)[0].some((v) => String(v).includes("drive.google")), "the sheet holds the count only, no links");
    const m = env.state.mail[0];
    assert.ok(m.body.includes(folder.getUrl()) && m.body.includes(file.getUrl()));
    assert.ok(m.htmlBody.includes(folder.getUrl()) && m.htmlBody.includes(file.getUrl()));
  });
}

test("Rows are written with spreadsheets.values.append exactly as specified", () => {
  const env = ready();
  send(env, {});
  const [call] = env.state.appends;
  assert.equal(call.range, "Inquiries!A1:H");
  assert.deepEqual(call.opts, { valueInputOption: "RAW", insertDataOption: "INSERT_ROWS" });
  assert.equal(call.body.majorDimension, "ROWS");
  assert.equal(call.body.values.length, 1, "one row");
  assert.equal(call.body.values[0].length, 8, "eight values");
});

test("Inquiries from all three pages land in ONE tab, one row each, in order", () => {
  const env = ready();
  Object.keys(SERVICES).forEach((slug, i) => send(env, { service: slug, message: "msg " + i }));
  assert.deepEqual(values(env).map((r) => [r[2], r[5]]), [
    ["College Essay Editing", "msg 0"], ["Ethics Bowl Tutoring", "msg 1"], ["Math Tutoring", "msg 2"],
  ]);
});

console.log("\nFile validation");

test("T-03 five PDFs totalling ~9.9 MB -> accepted", () => {
  const env = ready();
  const size = Math.floor((9.9 * 1024 * 1024) / 5);
  const res = send(env, { files: Array.from({ length: 5 }, (_, i) => ({ name: `f${i}.pdf`, data: pdfBase64(size) })) });
  assert.equal(res.ok, true);
  assert.equal(env.filesIn(env.subfolders()[0]).length, 5);
  assert.equal(env.rows()[0][6].value, 5, "PDF Count");
});

test("T-03b exactly 10 MB total -> accepted", () => {
  const env = ready();
  const res = send(env, { files: [{ name: "a.pdf", data: pdfBase64(5 * 1024 * 1024) }, { name: "b.pdf", data: pdfBase64(5 * 1024 * 1024) }] });
  assert.equal(res.ok, true);
});

test("T-04 six PDFs -> rejected, nothing written", () => {
  const env = ready();
  const res = send(env, { files: Array.from({ length: 6 }, () => ({ name: "x.pdf", data: pdfBase64() })) });
  assert.deepEqual(res, { ok: false, error: "Please attach at most 5 PDFs." });
  nothingWritten(env);
});

test("T-05 over 10 MB total -> rejected, nothing written", () => {
  const env = ready();
  const res = send(env, { files: [{ name: "a.pdf", data: pdfBase64(6 * 1024 * 1024) }, { name: "b.pdf", data: pdfBase64(5 * 1024 * 1024) }] });
  assert.deepEqual(res, { ok: false, error: "Attachments must total 10 MB or less." });
  nothingWritten(env);
});

test("T-06 a text file renamed to .pdf -> rejected, nothing written", () => {
  const env = ready();
  const res = send(env, { files: [{ name: "fake.pdf", data: Buffer.from("hello world, not a pdf").toString("base64") }] });
  assert.deepEqual(res, { ok: false, error: "Only PDF files can be uploaded." });
  nothingWritten(env);
});

test("T-06b a bad file after a good one -> rejected, no partial folder", () => {
  const env = ready();
  const res = send(env, { files: [{ name: "ok.pdf", data: pdfBase64() }, { name: "evil.pdf", data: Buffer.from("MZ\x90\x00").toString("base64") }] });
  assert.equal(res.ok, false);
  nothingWritten(env);
});

test("T-07 empty file / malformed base64 / non-array -> rejected", () => {
  const env = ready();
  assert.equal(send(env, { files: [{ name: "e.pdf", data: "" }] }).ok, false);
  assert.equal(send(env, { files: [{ name: "e.pdf", data: "%%%not-base64%%%" }] }).ok, false);
  assert.equal(send(env, { files: "x" }).ok, false);
  assert.equal(send(env, { files: [null] }).ok, false);
  nothingWritten(env);
});

test("PDF with a short preamble before %PDF- is accepted", () => {
  const env = ready();
  assert.equal(send(env, { files: [{ name: "p.pdf", data: pdfBase64(2000, { prefix: "\n\n%PDF-1.4\n" }) }] }).ok, true);
});

test("File names are sanitized, forced to .pdf and de-duplicated", () => {
  const env = ready();
  send(env, {
    files: [
      { name: "../../etc/passwd.pdf", data: pdfBase64() },
      { name: "C:\\Users\\x\\essay draft.PDF", data: pdfBase64() },
      { name: "essay draft.pdf", data: pdfBase64() },
      { name: 'we<ird>:"name"?.exe', data: pdfBase64() },
      { name: "", data: pdfBase64() },
    ],
  });
  const names = env.filesIn(env.subfolders()[0]).map((f) => f.name);
  assert.deepEqual(names, ["passwd.pdf", "essay draft.pdf", "essay draft (2).pdf", "we_ird_name_.exe.pdf", "upload.pdf"]);
});

console.log("\nInput safety");

test("A message starting with = is stored as literal text, not a formula", () => {
  const env = ready();
  send(env, { name: '=HYPERLINK("http://evil","x")', message: "=SUM(A1:A9)\nthanks" });
  const [r] = env.rows();
  assert.equal(r[3].value, '=HYPERLINK("http://evil","x")');
  assert.equal(r[5].value, "=SUM(A1:A9)\nthanks");
  assert.ok(!r[3].formula && !r[5].formula, "RAW: never evaluated");
});

test("5,000-character message kept in full; longer is capped", () => {
  const env = ready();
  const msg = ("Line of text.\n").repeat(400).slice(0, 5000);
  send(env, { message: msg + "EXTRA" });
  assert.equal(values(env)[0][5].length, 5000);
  assert.ok(env.state.mail[0].body.includes(msg.trim()));
});

test("Unicode name and plus-address email", () => {
  const env = ready();
  send(env, { name: "José 王小明", email: "jane+test@example.co.uk" });
  assert.deepEqual(values(env)[0].slice(3, 5), ["José 王小明", "jane+test@example.co.uk"]);
});

test("Missing required fields and invalid emails create no rows", () => {
  const env = ready();
  assert.equal(send(env, { name: "  " }).error, "Please fill in your name and message.");
  assert.equal(send(env, { message: "" }).error, "Please fill in your name and message.");
  assert.equal(send(env, { email: "" }).error, "Please enter a valid email.");
  for (const email of ["nope", "a@b", "a@b.com\nBcc: victim@example.com", "a b@c.com", "<a@b.com>"]) {
    assert.equal(send(env, { email }).error, "Please enter a valid email.", email);
  }
  nothingWritten(env);
  assert.equal(env.state.appends.length, 0);
});

test("HTML in visitor text is escaped in the notification email", () => {
  const env = ready();
  send(env, { name: "<img src=x onerror=alert(1)>", message: "<script>alert(1)</script>" });
  const html = env.state.mail[0].htmlBody;
  assert.ok(!html.includes("<script>") && !html.includes("<img"));
  assert.ok(html.includes("&lt;script&gt;"));
});

test("Subject line cannot carry injected headers", () => {
  const env = ready();
  send(env, { name: "Eve\r\nBcc: victim@example.com" });
  assert.ok(!/[\r\n]/.test(env.state.mail[0].subject));
});

console.log("\nDuplicates, retries and failures");

test("Double click / retries of the same submission -> one row, same Inquiry ID", () => {
  const env = ready();
  const body = inquiry({ files: [{ name: "a.pdf", data: pdfBase64() }] });
  const first = env.post(body);
  const second = env.post(body);
  const third = env.post(body);
  assert.deepEqual(first, { ok: true, inquiryId: body.submissionId });
  assert.deepEqual(second, { ok: true, inquiryId: body.submissionId, duplicate: true });
  assert.deepEqual(third, second);
  assert.equal(env.rows().length, 1);
  assert.equal(env.subfolders().length, 1);
  assert.equal(env.state.mail.length, 1);
});

test("Retry after the cache is lost -> the sheet is checked for the Inquiry ID first", () => {
  const env = ready();
  const body = inquiry();
  env.post(body);
  env.state.cache.clear();
  assert.deepEqual(env.post(body), { ok: true, inquiryId: body.submissionId, duplicate: true });
  assert.equal(env.rows().length, 1);
});

test("Unknown outcome (row written, response lost) -> success, one row; a retry adds nothing", () => {
  const env = ready();
  const body = inquiry({ files: [{ name: "a.pdf", data: pdfBase64() }] });
  env.state.appendFailure = "lostResponse";
  assert.deepEqual(env.post(body), { ok: true, inquiryId: body.submissionId });
  env.state.appendFailure = null;
  env.state.cache.clear();
  assert.equal(env.post(body).duplicate, true);
  assert.equal(env.rows().length, 1);
  assert.equal(env.subfolders().filter((f) => !f.trashed).length, 1, "PDFs kept");
});

test("Response not reporting one updated row -> confirmed by looking the ID up", () => {
  const env = ready();
  env.state.appendFailure = "zeroRows";
  assert.equal(send(env, {}).ok, true);
  assert.equal(env.rows().length, 1);
});

test("Simulated Sheets failure -> Joel's error copy, PDFs rolled back, no email; retry keeps the ID", () => {
  const env = ready();
  const body = inquiry({ files: [{ name: "a.pdf", data: pdfBase64() }] });
  env.state.appendFailure = "throw";
  assert.deepEqual(env.post(body), { ok: false, error: SAVE_FAILED });
  assert.equal(env.rows().length, 0);
  assert.ok(env.subfolders().every((f) => f.trashed), "folder trashed");
  assert.equal(env.state.mail.length, 0);
  assert.ok(env.state.errors.some((e) => e.includes(body.submissionId)), "error log carries the Inquiry ID");

  env.state.appendFailure = null;
  assert.deepEqual(env.post(body), { ok: true, inquiryId: body.submissionId }, "retry is saved, not treated as duplicate");
  assert.equal(env.rows().length, 1);
});

test("Same content from a second tab (new ID) within 15 minutes -> one row", () => {
  const env = ready();
  const first = send(env, {});
  const res = send(env, { message: "  my son needs help   with AP Calc BC.  " });
  assert.deepEqual(res, { ok: true, inquiryId: first.inquiryId, duplicate: true });
  assert.equal(env.rows().length, 1);
});

test("Same person, different message -> two rows", () => {
  const env = ready();
  send(env, {});
  send(env, { message: "Actually, also SAT math." });
  assert.equal(env.rows().length, 2);
});

test("Same message on a different service page -> two rows", () => {
  const env = ready();
  send(env, { service: "math-tutoring" });
  send(env, { service: "ethics-bowl-tutoring" });
  assert.equal(env.rows().length, 2);
});

test("Many distinct submissions -> unique IDs, nothing overwritten, filter grows with the sheet", () => {
  const env = ready();
  const ids = [];
  for (let i = 0; i < 15; i++) ids.push(send(env, { email: `p${i}@example.com`, message: `m${i}` }).inquiryId);
  assert.deepEqual(values(env).map((r) => r[1]), ids);
  assert.deepEqual(values(env).map((r) => r[4]), Array.from({ length: 15 }, (_, i) => `p${i}@example.com`));
  const raw = env.sheet()._raw;
  assert.equal(raw.filter.numRows, raw.maxRows);
});

test("Busy lock -> Joel's error copy, nothing written", () => {
  const env = ready();
  env.state.lockAvailable = false;
  assert.deepEqual(send(env, {}), { ok: false, error: SAVE_FAILED });
  nothingWritten(env);
});

console.log("\nSecurity and abuse");

test("GET returns only {ok:true}; unknown service rejected", () => {
  const env = ready();
  send(env, {});
  assert.deepEqual(env.get(), { ok: true });
  assert.deepEqual(send(env, { service: "admin" }), { ok: false, error: "Unknown service." });
  assert.deepEqual(send(env, { service: "__proto__" }), { ok: false, error: "Unknown service." });
  assert.deepEqual(send(env, { service: "hasOwnProperty" }), { ok: false, error: "Unknown service." });
});

test("Responses never contain other inquiries' data", () => {
  const env = ready();
  send(env, { name: "Secret Person", email: "secret@example.com", message: "private details" });
  const outputs = [
    send(env, { email: "x@example.com", message: "hi" }),
    send(env, { email: "secret@example.com", message: "private details" }),
    env.get(),
    env.post("not json"),
    env.post("[]"),
  ];
  const all = JSON.stringify(outputs);
  for (const s of ["Secret", "secret@", "private details", "drive.google", "docs.google"]) assert.ok(!all.includes(s), s);
});

test("Spam trap (website field) filled -> silent ok, nothing stored", () => {
  const env = ready();
  assert.deepEqual(send(env, { website: "http://spam" }), { ok: true });
  nothingWritten(env);
});

test("Submitted in under 3 seconds -> silent ok, nothing stored", () => {
  const env = ready();
  assert.deepEqual(send(env, { elapsedMs: 800 }), { ok: true });
  nothingWritten(env);
});

test("4th inquiry from one email within 10 minutes -> rate limited", () => {
  const env = ready();
  for (let i = 0; i < 3; i++) assert.equal(send(env, { message: `msg ${i}` }).ok, true);
  const res = send(env, { message: "msg 4", email: "JANE@example.com" });
  assert.equal(res.ok, false);
  assert.match(res.error, /Too many inquiries/);
  assert.equal(env.rows().length, 3);
});

test("Site-wide limit: 21st inquiry within 10 minutes -> rate limited", () => {
  const env = ready();
  for (let i = 0; i < 20; i++) assert.equal(send(env, { email: `u${i}@example.com`, message: `m${i}` }).ok, true);
  assert.match(send(env, { email: "late@example.com" }).error, /Too many inquiries/);
});

test("Uploads folder shared by link -> PDFs refused, owner warned once", () => {
  const env = ready();
  env.rootFolder().access = "ANYONE_WITH_LINK";
  assert.equal(send(env, { files: [{ name: "a.pdf", data: pdfBase64() }] }).ok, false);
  send(env, { files: [{ name: "b.pdf", data: pdfBase64() }], message: "again" });
  assert.equal(env.rows().length, 0);
  assert.equal(env.subfolders().length, 0);
  assert.equal(env.state.mail.length, 1);
  assert.match(env.state.mail[0].subject, /uploads folder is shared/);
});

test("Oversized body, malformed JSON and bad IDs are refused cheaply", () => {
  const env = ready();
  assert.equal(env.post("x".repeat(Math.ceil(14.5 * 1024 * 1024) + 1)).ok, false);
  assert.equal(env.post("{bad json").ok, false);
  assert.equal(env.post("").ok, false);
  assert.equal(send(env, { submissionId: "not-a-uuid" }).ok, false);
  nothingWritten(env);
});

test("Logs never contain names, emails or messages", () => {
  const env = ready();
  env.state.failMail = true;
  send(env, { name: "Logged Name", email: "logged@example.com", message: "logged message" });
  env.state.appendFailure = "throw";
  send(env, { name: "Logged Name", email: "logged@example.com", message: "another logged message" });
  const logs = env.state.logs.concat(env.state.errors).join("\n");
  assert.ok(env.state.errors.length >= 2);
  for (const s of ["Logged Name", "logged@example.com", "logged message"]) assert.ok(!logs.includes(s), s);
});

test("Spreadsheet and uploads folder are never shared by the script", () => {
  const env = ready();
  send(env, { files: [{ name: "a.pdf", data: pdfBase64() }] });
  assert.ok([...env.state.folders.values()].every((f) => f.access === "PRIVATE"));
  const src = readFileSync(new URL("../inquiry-form.gs", import.meta.url), "utf8");
  assert.ok(!/setSharing|addViewer|addEditor|addCommenter|setPublic/.test(src), "no sharing calls in the script");
});

console.log("\nNotifications");

test("Notification failure -> inquiry still succeeds, failure recorded on the row", () => {
  const env = ready();
  env.state.failMail = true;
  const res = send(env, {});
  assert.equal(res.ok, true);
  assert.equal(res.error, undefined);
  assert.match(env.rows()[0][1].note, /Notification email failed/);
});

test("Email quota exhausted -> still saved, row flagged", () => {
  const env = ready();
  env.state.mailQuota = 0;
  assert.equal(send(env, {}).ok, true);
  assert.match(env.rows()[0][1].note, /quota/);
});

test("NOTIFY_EMAIL Script Property overrides the default recipient", () => {
  const env = ready();
  env.state.props.NOTIFY_EMAIL = "owner@example.com";
  send(env, {});
  assert.equal(env.state.mail[0].to, "owner@example.com");
});

test("Email links straight to the new row", () => {
  const env = ready();
  send(env, {});
  send(env, { message: "second" });
  assert.match(env.state.mail[1].body, /#gid=\d+&range=A3/);
});

console.log("\nCompatibility and migration");

test("Payload without a submissionId still works and gets a server-made UUID", () => {
  const env = ready();
  const payload = { service: "ethics-bowl-tutoring", name: "Old Site", email: "old@example.com", message: "hi", website: "", files: [] };
  const res = env.post(payload);
  assert.equal(res.ok, true);
  assert.match(res.inquiryId, UUID);
  assert.equal(values(env)[0][1], res.inquiryId);
  assert.equal(env.post(payload).duplicate, true, "same content again is caught by the content check");
});

test("migrateLegacy: dry run writes nothing; real run imports in date order and moves PDFs", () => {
  const env = createEnv();
  const legacy = env.makeSpreadsheet("Website inquiries");
  env.state.props.SPREADSHEET_ID = legacy.getId();
  const oldFolder = env.makeFolder("Website inquiry uploads");
  const f1 = env.makeFile({ getName: () => "old.pdf", mime: "application/pdf", bytes: [1] }, oldFolder);
  const math = legacy.insertSheet("Math Tutoring");
  math.getRange(1, 1, 1, 5).setValues([["Submitted", "Name", "Email", "Message", "PDFs"]]);
  math.getRange(2, 1, 1, 5).setValues([[new Date("2026-10-02T10:00:00Z"), "Later", "later@example.com", "second", ""]]);
  const essay = legacy.insertSheet("College Essay Editing");
  essay.getRange(1, 1, 1, 5).setValues([["Submitted", "Name", "Email", "Message", "PDFs"]]);
  essay.getRange(2, 1, 1, 5).setValues([[new Date("2026-09-01T10:00:00Z"), "Earlier", "earlier@example.com", "=first", f1.getUrl()]]);

  env.sandbox.setup();
  env.sandbox.migrateLegacyDryRun();
  assert.equal(env.rows().length, 0);
  env.sandbox.migrateLegacy(false);
  const rows = values(env);
  assert.deepEqual(rows.map((r) => [r[0], r[2], r[3], r[5], r[6], r[7]]), [
    ["2026-09-01T10:00:00Z", "College Essay Editing", "Earlier", "=first", 1, "New"],
    ["2026-10-02T10:00:00Z", "Math Tutoring", "Later", "second", 0, "New"],
  ]);
  assert.match(rows[0][1], UUID);
  assert.ok(f1.folder.name.includes("Earlier - College Essay Editing"));
  assert.equal(legacy.getName(), "Website inquiries (archived)");
  assert.throws(() => env.sandbox.migrateLegacy(false), /already ran/);
  assert.equal(send(env, {}).ok, true);
  assert.equal(env.rows().length, 3);
});

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) process.exit(1);
