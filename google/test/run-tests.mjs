// Backend tests for google/inquiry-form.gs, run against an in-memory emulation
// of Apps Script (see harness.mjs). Usage:  node google/test/run-tests.mjs
// Test IDs match section 14 of CLIENT_INQUIRIES_INTEGRATION_PLAN.txt where they overlap.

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
const ymd = (d) => `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;

console.log("\nSetup and spreadsheet");

test("setup creates the Client Inquiries sheet with all features", () => {
  const env = ready();
  const ss = env.ss();
  assert.equal(ss.getName(), "Client Inquiries");
  assert.equal(ss.tz, "America/New_York");
  const sheet = env.sheet()._raw;
  assert.deepEqual(sheet.cells[0].map((c) => c.value), [
    "Inquiry ID", "Date and time submitted", "Name", "Email", "Service requested",
    "What would you like help with?", "Uploaded PDFs", "Client status", "Last contacted", "Next follow up", "Notes",
  ]);
  assert.equal(ss.getSheets().length, 1, "one master sheet");
  assert.equal(sheet.frozen, 1, "header frozen");
  assert.equal(sheet.maxCols, 11);
  assert.ok(sheet.filter && sheet.filter.numCols === 11 && sheet.filter.numRows === sheet.maxRows, "basic filter on every column");

  const status = sheet.validations.find((v) => v.col === 8);
  assert.deepEqual([...status.requireValueInList[0]], ["New", "Contacted", "Consultation Scheduled", "Active Client", "Inactive Client", "Declined"]);
  assert.equal(status.setAllowInvalid, false, "invalid statuses rejected");
  assert.ok(sheet.validations.find((v) => v.col === 9 && "requireDate" in v), "Last contacted is a date");
  assert.ok(sheet.validations.find((v) => v.col === 10 && "requireDate" in v), "Next follow up is a date");

  const formulas = sheet.cfRules.map((r) => r.whenFormulaSatisfied).filter(Boolean);
  assert.ok(formulas.some((f) => f.includes("$J2<TODAY()")), "overdue follow-up highlight");
  assert.ok(formulas.some((f) => f.includes("$J2=TODAY()")), "due-today highlight");
  assert.equal(sheet.cfRules.filter((r) => r.whenTextEqualTo).length, 6, "status colours");

  const views = sheet.filterViews.map((v) => v.title).sort();
  assert.deepEqual(views, ["College Essay Editing", "Ethics Bowl Tutoring", "Follow-ups due", "Math Tutoring", "Open pipeline"]);
  const math = sheet.filterViews.find((v) => v.title === "Math Tutoring");
  assert.equal(math.filterSpecs[0].columnIndex, 4);
  assert.equal(math.filterSpecs[0].filterCriteria.condition.values[0].userEnteredValue, "Math Tutoring");
  assert.equal(math.sortSpecs[0].sortOrder, "DESCENDING");

  assert.equal(env.rootFolder().name, "Client Inquiries - Uploads");
  assert.equal(env.rootFolder().access, "PRIVATE");
});

test("setup is idempotent (re-run keeps one set of filter views and data)", () => {
  const env = ready();
  send(env, {});
  env.sandbox.setup();
  env.sandbox.setup();
  assert.equal(env.sheet()._raw.filterViews.length, 5);
  assert.equal(env.rows().length, 1);
  assert.equal(env.state.spreadsheets.size, 1);
  assert.equal(env.state.props.INQ_NEXT_SEQ, "2");
});

console.log("\nEvery service page");

for (const [slug, title] of Object.entries(SERVICES)) {
  test(`T-01 ${slug}: text-only inquiry -> row, service from page, no folder, email`, () => {
    const env = ready();
    const res = send(env, { service: slug });
    assert.deepEqual(res, { ok: true, inquiryId: "INQ-0001" });
    const [r] = env.rows();
    assert.equal(r[0].value, "INQ-0001");
    assert.ok(r[1].value instanceof Date);
    assert.equal(r[2].value, "Jane Doe");
    assert.deepEqual(r[3].rich, { text: "jane@example.com", link: "mailto:jane@example.com" }, "clickable email");
    assert.equal(r[4].value, title, "service derived from the page slug");
    assert.equal(r[5].value, "My son needs help with AP Calc BC.");
    assert.equal(r[6].value, "", "no PDFs -> blank");
    assert.equal(r[7].value, "New");
    assert.equal(r[8].value, "");
    const due = new Date(); due.setDate(due.getDate() + 2);
    assert.equal(ymd(r[9].value), ymd(due), "follow up = +2 days");
    assert.equal(r[10].value, "");
    assert.equal(env.subfolders().length, 0);

    const [m] = env.state.mail;
    assert.equal(m.to, "ji7445@princeton.edu");
    assert.equal(m.replyTo, "jane@example.com", "T-11 reply goes to client");
    assert.equal(m.subject, `New inquiry: ${title} - Jane Doe (INQ-0001)`);
    for (const s of ["Jane Doe", "jane@example.com", title, "AP Calc BC", "Attachments: none"]) assert.ok(m.body.includes(s), s);
  });

  test(`T-02 ${slug}: one PDF -> private subfolder + folder link + email links`, () => {
    const env = ready();
    const res = send(env, { service: slug, files: [{ name: "practice-test.pdf", data: pdfBase64(5000) }] });
    assert.equal(res.ok, true);
    const [folder] = env.subfolders();
    assert.equal(folder.name, `INQ-0001 - Jane Doe - ${title}`);
    const [file] = env.filesIn(folder);
    assert.equal(file.name, "practice-test.pdf");
    assert.equal(file.mime, "application/pdf");
    assert.equal(file.size, 5000);
    const [r] = env.rows();
    assert.deepEqual(r[6].rich, { text: "1 PDF", link: folder.getUrl() }, "clickable folder link");
    const m = env.state.mail[0];
    assert.ok(m.body.includes(folder.getUrl()) && m.body.includes(file.getUrl()));
    assert.ok(m.htmlBody.includes(folder.getUrl()) && m.htmlBody.includes(file.getUrl()));
  });
}

test("Inquiries from all three pages land in ONE sheet with sequential IDs", () => {
  const env = ready();
  Object.keys(SERVICES).forEach((slug, i) => send(env, { service: slug, message: "msg " + i }));
  assert.deepEqual(env.rows().map((r) => [r[0].value, r[4].value]), [
    ["INQ-0001", "College Essay Editing"], ["INQ-0002", "Ethics Bowl Tutoring"], ["INQ-0003", "Math Tutoring"],
  ]);
});

console.log("\nFile validation");

test("T-03 five PDFs totalling ~9.9 MB -> accepted", () => {
  const env = ready();
  const size = Math.floor((9.9 * 1024 * 1024) / 5);
  const res = send(env, { files: Array.from({ length: 5 }, (_, i) => ({ name: `f${i}.pdf`, data: pdfBase64(size) })) });
  assert.equal(res.ok, true);
  assert.equal(env.filesIn(env.subfolders()[0]).length, 5);
  assert.equal(env.rows()[0][6].rich.text, "5 PDFs");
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

test("T-08 formula injection is stored as literal text", () => {
  const env = ready();
  send(env, { name: '=HYPERLINK("http://evil","x")', message: "+1 555 0100" });
  send(env, { name: "@x", message: "-cmd", email: "other@example.com" });
  const [a, b] = env.rows();
  assert.equal(a[2].value, `'=HYPERLINK("http://evil","x")`);
  assert.equal(a[5].value, "'+1 555 0100");
  assert.equal(b[2].value, "'@x");
  assert.equal(b[5].value, "'-cmd");
});

test("T-09 5,000-character message with line breaks kept in full; longer is capped", () => {
  const env = ready();
  const msg = ("Line of text.\n").repeat(400).slice(0, 5000);
  send(env, { message: msg + "EXTRA" });
  assert.equal(env.rows()[0][5].value.length, 5000);
  assert.ok(env.rows()[0][5].value.includes("\n"));
  assert.ok(env.state.mail[0].body.includes(msg.trim()));
});

test("T-10 Unicode name and plus-address email", () => {
  const env = ready();
  send(env, { name: "José 王小明", email: "jane+test@example.co.uk" });
  const [r] = env.rows();
  assert.equal(r[2].value, "José 王小明");
  assert.equal(r[3].rich.link, "mailto:jane+test@example.co.uk");
  assert.ok(env.subfolders().length === 0);
});

test("Missing name/message and invalid emails are rejected", () => {
  const env = ready();
  assert.equal(send(env, { name: "  " }).error, "Please fill in your name and message.");
  assert.equal(send(env, { message: "" }).error, "Please fill in your name and message.");
  for (const email of ["nope", "a@b", "a@b.com\nBcc: victim@example.com", "a b@c.com", "<a@b.com>"]) {
    assert.equal(send(env, { email }).error, "Please enter a valid email.", email);
  }
  nothingWritten(env);
});

test("HTML in client text is escaped in the notification email", () => {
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

console.log("\nDuplicates and reliability");

test("T-12/T-13 the same submission sent again -> one row, original ID returned", () => {
  const env = ready();
  const body = inquiry({ files: [{ name: "a.pdf", data: pdfBase64() }] });
  const first = env.post(body);
  const second = env.post(body);
  const third = env.post(body);
  assert.deepEqual(first, { ok: true, inquiryId: "INQ-0001" });
  assert.deepEqual(second, { ok: true, inquiryId: "INQ-0001", duplicate: true });
  assert.deepEqual(third, second);
  assert.equal(env.rows().length, 1);
  assert.equal(env.subfolders().length, 1);
  assert.equal(env.state.mail.length, 1);
});

test("T-13b retries of a saved submission never hit the rate limit", () => {
  const env = ready();
  const body = inquiry();
  for (let i = 0; i < 10; i++) assert.equal(env.post(body).ok, true);
  assert.equal(env.rows().length, 1);
});

test("T-14 same content from a second tab (new submissionId) -> one row", () => {
  const env = ready();
  send(env, {});
  const res = send(env, { message: "  my son needs help   with AP Calc BC.  " });
  assert.equal(res.duplicate, true);
  assert.equal(env.rows().length, 1);
});

test("T-15 same person, different message -> two rows", () => {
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

test("T-16 many distinct submissions -> unique sequential IDs, nothing overwritten", () => {
  const env = ready();
  for (let i = 0; i < 15; i++) send(env, { email: `p${i}@example.com`, message: `m${i}` });
  assert.deepEqual(env.rows().map((r) => r[0].value), Array.from({ length: 15 }, (_, i) => `INQ-${String(i + 1).padStart(4, "0")}`));
  assert.deepEqual(env.rows().map((r) => r[3].value), Array.from({ length: 15 }, (_, i) => `p${i}@example.com`));
});

test("T-17 sheet write failure -> error, PDF subfolder rolled back (trashed)", () => {
  const env = ready();
  env.state.failSheetWrite = true;
  const res = send(env, { files: [{ name: "a.pdf", data: pdfBase64() }] });
  assert.equal(res.ok, false);
  assert.match(res.error, /Something went wrong/);
  assert.ok(env.subfolders().every((f) => f.trashed), "folder trashed");
  assert.equal(env.state.mail.length, 0);
  env.state.failSheetWrite = false;
  assert.equal(send(env, { files: [{ name: "a.pdf", data: pdfBase64() }] }).ok, true, "retry after failure is not treated as duplicate");
});

test("Busy lock -> friendly error, nothing written", () => {
  const env = ready();
  env.state.lockAvailable = false;
  assert.equal(send(env, {}).ok, false);
  nothingWritten(env);
});

test("Inquiry ID counter recovers from the sheet if the property is lost", () => {
  const env = ready();
  send(env, {});
  send(env, { message: "two" });
  delete env.state.props.INQ_NEXT_SEQ;
  assert.equal(send(env, { message: "three" }).inquiryId, "INQ-0003");
});

test("Sheet grows past its initial size and keeps filter range in step", () => {
  const env = ready();
  const raw = env.sheet()._raw;
  // Pretend the sheet is nearly full.
  for (let i = 2; i < raw.maxRows; i++) (raw.cells[i - 1] ??= [])[0] = { value: "INQ-OLD" };
  const res = send(env, {});
  assert.equal(res.ok, true);
  assert.ok(raw.maxRows > 1000);
  assert.equal(raw.filter.numRows, raw.maxRows);
});

console.log("\nSecurity and abuse");

test("T-19 GET returns only {ok:true}; unknown service rejected", () => {
  const env = ready();
  send(env, {});
  assert.deepEqual(env.get(), { ok: true });
  assert.deepEqual(send(env, { service: "admin" }), { ok: false, error: "Unknown service." });
  assert.deepEqual(send(env, { service: "__proto__" }), { ok: false, error: "Unknown service." });
  assert.deepEqual(send(env, { service: "hasOwnProperty" }), { ok: false, error: "Unknown service." });
});

test("T-19b responses never contain other inquiries' data", () => {
  const env = ready();
  send(env, { name: "Secret Person", email: "secret@example.com", message: "private details" });
  const outputs = [
    send(env, { email: "x@example.com", message: "hi" }),
    send(env, { email: "secret@example.com", message: "private details" }), // fingerprint duplicate
    env.get(),
    env.post("not json"),
    env.post("[]"),
  ];
  const all = JSON.stringify(outputs);
  for (const s of ["Secret", "secret@", "private details", "drive.google", "docs.google"]) assert.ok(!all.includes(s), s);
});

test("T-20 honeypot filled -> silent ok, nothing stored, no email", () => {
  const env = ready();
  assert.deepEqual(send(env, { website: "http://spam" }), { ok: true });
  nothingWritten(env);
});

test("T-21 submitted in under 3 seconds -> silent ok, nothing stored", () => {
  const env = ready();
  assert.deepEqual(send(env, { elapsedMs: 800 }), { ok: true });
  nothingWritten(env);
});

test("T-22 4th inquiry from one email within 10 minutes -> rate limited", () => {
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

test("T-24 uploads folder shared by link -> PDFs refused, owner warned once", () => {
  const env = ready();
  env.rootFolder().access = "ANYONE_WITH_LINK";
  const res = send(env, { files: [{ name: "a.pdf", data: pdfBase64() }] });
  assert.equal(res.ok, false);
  send(env, { files: [{ name: "b.pdf", data: pdfBase64() }], message: "again" });
  assert.equal(env.rows().length, 0);
  assert.equal(env.subfolders().length, 0);
  assert.equal(env.state.mail.length, 1);
  assert.match(env.state.mail[0].subject, /uploads folder is shared/);
});

test("Oversized body and malformed JSON are refused cheaply", () => {
  const env = ready();
  assert.equal(env.post("x".repeat(Math.ceil(14.5 * 1024 * 1024) + 1)).ok, false);
  assert.equal(env.post("{bad json").ok, false);
  assert.equal(env.post("").ok, false);
  assert.equal(send(env, { submissionId: "not-a-uuid" }).ok, false);
  nothingWritten(env);
});

test("Logs never contain client data", () => {
  const env = ready();
  env.state.failMail = true;
  send(env, { name: "Logged Name", email: "logged@example.com", message: "logged message" });
  const logs = env.state.logs.concat(env.state.errors).join("\n");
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

test("T-31 email failure -> visitor still succeeds, row flagged with a note", () => {
  const env = ready();
  env.state.failMail = true;
  const res = send(env, {});
  assert.deepEqual(res, { ok: true, inquiryId: "INQ-0001" });
  const [r] = env.rows();
  assert.match(r[0].note, /Notification email failed/);
});

test("Email quota exhausted -> still saved, row flagged", () => {
  const env = ready();
  env.state.mailQuota = 0;
  assert.equal(send(env, {}).ok, true);
  assert.match(env.rows()[0][0].note, /quota/);
});

test("NOTIFY_EMAIL Script Property overrides the default recipient", () => {
  const env = ready();
  env.state.props.NOTIFY_EMAIL = "owner@example.com";
  send(env, {});
  assert.equal(env.state.mail[0].to, "owner@example.com");
});

test("Email includes a direct link to the spreadsheet row", () => {
  const env = ready();
  send(env, {});
  assert.match(env.state.mail[0].body, /#gid=\d+&range=A2/);
});

console.log("\nCompatibility and migration");

test("Legacy payload (current website, no v/submissionId/elapsedMs) still works", () => {
  const env = ready();
  const res = env.post({ service: "ethics-bowl-tutoring", name: "Old Site", email: "old@example.com", message: "hi", website: "", files: [] });
  assert.deepEqual(res, { ok: true, inquiryId: "INQ-0001" });
  assert.equal(env.post({ service: "ethics-bowl-tutoring", name: "Old Site", email: "old@example.com", message: "hi", website: "", files: [] }).duplicate, true);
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
  const rows = env.rows();
  assert.deepEqual(rows.map((r) => [r[0].value, r[2].value, r[4].value]), [
    ["INQ-0001", "Earlier", "College Essay Editing"],
    ["INQ-0002", "Later", "Math Tutoring"],
  ]);
  assert.equal(rows[0][5].value, "'=first");
  assert.equal(rows[0][6].rich.text, "1 PDF");
  assert.equal(f1.folder.name, "INQ-0001 - Earlier - College Essay Editing");
  assert.equal(legacy.getName(), "Website inquiries (archived)");
  assert.throws(() => env.sandbox.migrateLegacy(false), /already ran/);
  assert.equal(send(env, {}).inquiryId, "INQ-0003", "live inquiries continue the sequence");
});

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) process.exit(1);
