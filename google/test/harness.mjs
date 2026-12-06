// In-memory emulation of the Google Apps Script services used by inquiry-form.gs.
// Loads the real script into a fresh sandbox, so tests exercise the actual code.
// Only the behaviour the script relies on is emulated; it is not a full Apps Script.

import { readFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const SCRIPT = readFileSync(fileURLToPath(new URL("../inquiry-form.gs", import.meta.url)), "utf8");
const toSigned = (buf) => Array.from(buf, (b) => (b > 127 ? b - 256 : b));

function formatDate(date, tz, fmt) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: tz, year: "numeric", month: "numeric", day: "numeric",
      hour: "numeric", minute: "2-digit", hour12: true,
    }).formatToParts(date).map((x) => [x.type, x.value]),
  );
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return fmt.replace(/yyyy|MMM|M|d|h|mm|a/g, (t) => ({
    yyyy: p.year, MMM: months[p.month - 1], M: p.month, d: p.day, h: p.hour, mm: p.minute, a: p.dayPeriod,
  })[t]);
}

export function createEnv(opts = {}) {
  let ids = 0;
  const newId = (prefix) => `${prefix}${String(++ids).padStart(24, "0")}`;
  const state = {
    props: {}, cache: new Map(), mail: [], logs: [], errors: [],
    spreadsheets: new Map(), folders: new Map(), files: new Map(),
    mailQuota: 100, failMail: false, lockAvailable: true,
    // Sheets API failure modes: "throw" (nothing written), "lostResponse" (written, then an
    // error, so the outcome looks unknown), "zeroRows" (written, response reports 0 rows).
    appendFailure: null, appends: [],
  };
  const chain = (obj) => new Proxy(obj, { get: (t, k) => (k in t ? t[k] : () => chain(obj)) });

  // ---- Spreadsheet ---------------------------------------------------------
  function makeSheet(ss, name) {
    const sheet = {
      name, id: ++ids, cells: [], maxRows: 1000, maxCols: 26, frozen: 0, widths: {},
      cfRules: [], validations: [], filter: null, filterViews: [],
    };
    const cell = (r, c) => {
      while (sheet.cells.length < r) sheet.cells.push([]);
      const row = sheet.cells[r - 1];
      return (row[c - 1] ??= { value: "" });
    };
    const isEmpty = (r) => !(sheet.cells[r - 1] || []).some((c) => c && (c.value !== "" || c.rich));
    const api = {
      _raw: sheet,
      getName: () => sheet.name,
      setName: (n) => { sheet.name = n; return api; },
      getSheetId: () => sheet.id,
      getLastRow: () => { for (let r = sheet.cells.length; r > 0; r--) if (!isEmpty(r)) return r; return 0; },
      getMaxRows: () => sheet.maxRows,
      getMaxColumns: () => sheet.maxCols,
      deleteColumns: (_s, n) => { sheet.maxCols -= n; },
      insertRowsAfter: (_a, n) => { sheet.maxRows += n; },
      insertRowsBefore: (before, n) => {
        if (!isEmpty(before) || before <= api.getLastRow()) throw new Error("test harness: would shift data rows");
        sheet.maxRows += n;
        if (sheet.filter) sheet.filter.numRows += n;
      },
      setFrozenRows: (n) => { sheet.frozen = n; },
      setColumnWidth: (c, w) => { sheet.widths[c] = w; },
      setConditionalFormatRules: (rules) => { sheet.cfRules = rules; },
      getFilter: () => sheet.filter && {
        getRange: () => ({ getNumRows: () => sheet.filter.numRows }),
        remove: () => { sheet.filter = null; },
      },
      getRange: (r, c, nr = 1, nc = 1) => {
        if (r + nr - 1 > sheet.maxRows) throw new Error("Range out of bounds");
        let proxied;
        const range = {
          setValues: (vals) => {
            vals.forEach((row, i) => row.forEach((v, j) => { const x = cell(r + i, c + j); x.value = v; delete x.rich; }));
            return proxied;
          },
          getValues: () => Array.from({ length: nr }, (_, i) => Array.from({ length: nc }, (_, j) => cell(r + i, c + j).value)),
          setRichTextValue: (rv) => { const x = cell(r, c); x.value = rv.text; x.rich = rv; return proxied; },
          getNote: () => cell(r, c).note || "",
          setNote: (n) => { cell(r, c).note = n; return proxied; },
          setDataValidation: (v) => { sheet.validations.push({ col: c, rows: nr, ...v }); return proxied; },
          createFilter: () => { sheet.filter = { numRows: nr, numCols: nc }; return {}; },
          getNumRows: () => nr,
        };
        proxied = chain(range);
        return proxied;
      },
    };
    return api;
  }

  function makeSpreadsheet(name) {
    const id = newId("ss");
    const ss = {
      id, name, tz: null, sheets: [],
      getId: () => id,
      getName: () => ss.name,
      rename: (n) => { ss.name = n; },
      getUrl: () => `https://docs.google.com/spreadsheets/d/${id}/edit`,
      getSheets: () => ss.sheets,
      getSheetByName: (n) => ss.sheets.find((s) => s.getName() === n) || null,
      insertSheet: (n, i = ss.sheets.length) => { const s = makeSheet(ss, n); ss.sheets.splice(i, 0, s); return s; },
      setSpreadsheetTimeZone: (tz) => { ss.tz = tz; },
    };
    ss.sheets.push(makeSheet(ss, "Sheet1"));
    state.spreadsheets.set(id, ss);
    return ss;
  }

  const builder = (kind) => {
    const spec = { kind };
    const b = new Proxy({}, {
      get: (_t, k) => (k === "build" ? () => ({ ...spec }) : (...args) => { spec[k] = args.length > 1 ? args : args[0]; return b; }),
    });
    return b;
  };

  const SpreadsheetApp = {
    create: (n) => makeSpreadsheet(n),
    openById: (id) => { const s = state.spreadsheets.get(id); if (!s) throw new Error("not found"); return s; },
    flush: () => {},
    newRichTextValue: () => {
      const rv = {};
      const b = { setText: (t) => { rv.text = t; return b; }, setLinkUrl: (u) => { rv.link = u; return b; }, build: () => rv };
      return b;
    },
    newDataValidation: () => builder("validation"),
    newConditionalFormatRule: () => builder("cf"),
    WrapStrategy: { WRAP: "WRAP", CLIP: "CLIP", OVERFLOW: "OVERFLOW" },
  };

  // ---- Drive ---------------------------------------------------------------
  const Access = { PRIVATE: "PRIVATE", ANYONE_WITH_LINK: "ANYONE_WITH_LINK" };
  function makeFolder(name, parent = null) {
    const id = newId("fo");
    const f = {
      id, name, parent, description: "", trashed: false, access: Access.PRIVATE,
      getId: () => id,
      getName: () => f.name,
      getUrl: () => `https://drive.google.com/drive/folders/${id}`,
      setDescription: (d) => { f.description = d; return f; },
      setTrashed: (t) => { f.trashed = t; return f; },
      getSharingAccess: () => f.access,
      createFolder: (n) => makeFolder(n, f),
      createFile: (blob) => makeFile(blob, f),
    };
    state.folders.set(id, f);
    return f;
  }
  function makeFile(blob, folder) {
    const id = newId("fi");
    const file = {
      id, name: blob.getName(), mime: blob.mime, size: blob.bytes.length, folder,
      getUrl: () => `https://drive.google.com/file/d/${id}/view`,
      moveTo: (to) => { file.folder = to; },
    };
    state.files.set(id, file);
    return file;
  }
  const DriveApp = {
    Access,
    createFolder: (n) => makeFolder(n),
    getFolderById: (id) => { const f = state.folders.get(id); if (!f) throw new Error("no folder"); return f; },
    getFileById: (id) => { const f = state.files.get(id); if (!f) throw new Error("no file"); return f; },
  };

  // ---- Everything else -----------------------------------------------------
  const Utilities = {
    DigestAlgorithm: { SHA_256: "sha256" },
    Charset: { UTF_8: "utf8" },
    computeDigest: (alg, s) => toSigned(createHash(alg).update(s, "utf8").digest()),
    base64Decode: (s) => toSigned(Buffer.from(s, "base64")),
    newBlob: (bytes, mime, name) => {
      const blob = { bytes, mime, name, getName: () => blob.name, setName: (n) => { blob.name = n; return blob; } };
      return blob;
    },
    formatDate,
    getUuid: () => randomUUID(),
  };

  const cacheApi = {
    get: (k) => state.cache.get(k) ?? null,
    put: (k, v) => { state.cache.set(k, String(v)); },
    getAll: (keys) => Object.fromEntries(keys.filter((k) => state.cache.has(k)).map((k) => [k, state.cache.get(k)])),
    putAll: (obj) => { Object.entries(obj).forEach(([k, v]) => state.cache.set(k, String(v))); },
  };

  const sandbox = {
    SpreadsheetApp, DriveApp, Utilities,
    CacheService: { getScriptCache: () => cacheApi },
    LockService: { getScriptLock: () => ({ tryLock: () => state.lockAvailable, waitLock: () => {}, releaseLock: () => {} }) },
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: (k) => state.props[k] ?? null,
        setProperty: (k, v) => { state.props[k] = String(v); },
      }),
    },
    MailApp: {
      getRemainingDailyQuota: () => state.mailQuota,
      sendEmail: (...args) => {
        if (state.failMail) throw new Error("Invalid email: simulated");
        const msg = typeof args[0] === "object" ? args[0] : { to: args[0], subject: args[1], body: args[2] };
        state.mail.push(msg);
        state.mailQuota--;
      },
    },
    ContentService: {
      MimeType: { JSON: "JSON" },
      createTextOutput: (s) => ({ content: s, setMimeType() { return this; }, getContent() { return s; } }),
    },
    Sheets: {
      Spreadsheets: {
        Values: {
          append: (body, id, range, opts) => {
            const ss = state.spreadsheets.get(id);
            const [sheetName] = range.split("!");
            const sheet = ss.getSheetByName(sheetName);
            if (!sheet) throw new Error(`Unable to parse range: ${range}`);
            state.appends.push({ body: JSON.parse(JSON.stringify(body)), range, opts: { ...opts } });
            const failure = state.appendFailure;
            if (failure === "throw") throw new Error("Simulated Sheets failure");
            const raw = sheet._raw;
            const row = sheet.getLastRow() + 1;
            // INSERT_ROWS: a new row is inserted, so the sheet (and a filter covering it) grows.
            if (opts.insertDataOption === "INSERT_ROWS") {
              raw.cells.splice(row - 1, 0, []);
              raw.maxRows += 1;
              if (raw.filter && raw.filter.numRows >= row - 1) raw.filter.numRows += 1;
            }
            body.values[0].forEach((v, j) => {
              const cell = ((raw.cells[row - 1] ??= [])[j] = { value: v });
              // USER_ENTERED would evaluate "=..." as a formula; RAW keeps it literal.
              if (opts.valueInputOption !== "RAW" && typeof v === "string" && v.startsWith("=")) cell.formula = true;
            });
            if (failure === "lostResponse") throw new Error("Simulated timeout after write");
            const updatedRange = `${sheetName}!A${row}:H${row}`;
            return { updates: { updatedRange, updatedRows: failure === "zeroRows" ? 0 : 1 } };
          },
          get: (id, range) => {
            const ss = state.spreadsheets.get(id);
            const sheet = ss.getSheetByName(range.split("!")[0]);
            const last = sheet.getLastRow();
            const col = sheet._raw.cells.slice(0, last).map((r) => (r[1] ? r[1].value : ""));
            while (col.length && col[col.length - 1] === "") col.pop();
            return col.length ? { values: [col.map(String)] } : {};
          },
        },
      },
    },
    Logger: { log: (m) => state.logs.push(String(m)) },
    console: { log: (m) => state.logs.push(String(m)), error: (m) => state.errors.push(String(m)) },
    Date,
  };
  vm.createContext(sandbox);
  vm.runInContext(SCRIPT, sandbox, { filename: "inquiry-form.gs" });

  const post = (body) => {
    const contents = typeof body === "string" ? body : JSON.stringify(body);
    return JSON.parse(sandbox.doPost({ postData: { contents, length: contents.length, type: "text/plain" } }).getContent());
  };
  const get = () => JSON.parse(sandbox.doGet({ parameter: {} }).getContent());
  const ss = () => state.spreadsheets.get(state.props.GOOGLE_SHEETS_SPREADSHEET_ID);
  const sheet = () => ss().getSheetByName("Inquiries");
  const rows = () => {
    const s = sheet();
    const last = s.getLastRow();
    return last < 2 ? [] : s._raw.cells.slice(1, last).map((r) => Array.from({ length: 8 }, (_, i) => r[i] || { value: "" }));
  };
  const rootFolder = () => state.folders.get(state.props.INQUIRY_UPLOADS_FOLDER_ID);
  const subfolders = () => [...state.folders.values()].filter((f) => f.parent && f.parent === rootFolder());
  const filesIn = (folder) => [...state.files.values()].filter((f) => f.folder === folder);

  return { sandbox, state, post, get, ss, sheet, rows, rootFolder, subfolders, filesIn, makeSpreadsheet, makeFolder, makeFile };
}

/** A tiny valid-looking PDF of roughly `size` bytes, as base64. */
export function pdfBase64(size = 1200, { prefix = "%PDF-1.7\n" } = {}) {
  const head = Buffer.from(prefix, "latin1");
  const body = Buffer.alloc(Math.max(0, size - head.length), 0x20);
  return Buffer.concat([head, body]).toString("base64");
}
