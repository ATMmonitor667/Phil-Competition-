# Website Service Inquiries: setup and deployment

The inquiry forms on the three service pages send submissions to one Google
Apps Script web app, `inquiry-form.gs`. Every successful inquiry becomes
**one new row** in the private Google Sheet **Website Service Inquiries**, tab
**Inquiries**:

| Column | Header      | Value |
|--------|-------------|-------|
| A | Submitted At | Server-generated timestamp in UTC, ISO 8601 (`2026-12-06T18:47:03Z`) |
| B | Inquiry ID   | Stable unique ID for the submission (a UUID the form creates once and reuses on every retry) |
| C | Service      | College Essay Editing, Ethics Bowl Tutoring, or Math Tutoring |
| D | Name         | Validated name |
| E | Email        | Validated email |
| F | Message      | Validated message, line breaks preserved |
| G | PDF Count    | Number of PDFs accepted, 0 when there are none |
| H | Status       | `New`. Update it by hand. |

The row is written with `spreadsheets.values.append` on range
`Inquiries!A1:H`, `majorDimension: "ROWS"`, `valueInputOption: "RAW"` and
`insertDataOption: "INSERT_ROWS"`, one array of eight values. The response
must report one updated row. RAW keeps visitor text literal, so a message
that starts with `=` is stored as text.

Unchanged from before:

- PDFs (up to 5, 10 MB total, the same on all three pages) are saved to a
  private Drive folder, **Website Service Inquiries - Uploads**, one
  subfolder per inquiry. The sheet records only the count.
- Joel gets an email for each inquiry with the message and links to the PDFs
  and the row. Replying to that email replies to the visitor.
- The page decides the service. There is no service selector, and the server
  only accepts the three service slugs.
- The hidden `website` field is a spam trap. If it is filled in, the server
  reports success and stores nothing. It is never written to the sheet.

## Where the code is

| What | File |
|------|------|
| The form (all three pages) | `components/site/InquiryForm.tsx`, used by `components/site/ServicePage.tsx` |
| Page → service | `content/site.ts` (`services[].slug`) |
| Server handler, validation, Sheets write, Drive, email | `google/inquiry-form.gs` |
| Apps Script manifest (scopes, Sheets API) | `google/appsscript.json` |
| Tests | `google/test/run-tests.mjs` (backend), `google/test/serve.mjs` (local mock web app) |

## How it stays private

- **Credentials.** The script runs as its owner ("Execute as: Me"), which is
  Apps Script's built-in identity. No service-account key, API key or token
  exists in the repo, in Vercel or in the browser. The browser talks to the
  web app, and only the web app talks to Google. A dedicated service account
  is not needed with this setup.
- **Access.** The endpoint can only add rows. It never lists or returns
  anyone's data; a response contains only the caller's own Inquiry ID.
- **Sharing.** The spreadsheet and the uploads folder stay **Restricted**.
  The script never shares anything, and it refuses to save PDFs (and emails
  you) if the uploads folder is ever shared by link.
- **Logs** (script.google.com → project → Executions) contain only the
  Inquiry ID and the error category, never names, emails, messages or files.

## Success, failure and duplicates

| Situation | What happens |
|-----------|--------------|
| Valid inquiry | Success is shown only after the append is confirmed. |
| Saving fails | The visitor sees "We couldn’t submit your inquiry. Your entries are still here. Please try again." Their entries and selected PDFs stay in the form, and any PDFs saved for that attempt are trashed. |
| Email notification fails after the row is saved | The inquiry still succeeds. The failure is recorded as a note on the row's Inquiry ID cell. |
| Double click, or a retry after a timeout | The button is disabled while sending. A retry sends the same Inquiry ID. Under a script lock, the server checks the cache and then column B for that ID before writing, so the inquiry is saved once and the retry is told it succeeded. |
| Append outcome unknown (error, or a response that doesn't report one row) | The server looks the Inquiry ID up in column B. If the row is there, it counts as saved. |
| The same content sent again from another tab within 15 minutes | Saved once. |

Remaining limitation: every write goes through one script lock, so two
requests with the same ID cannot both append. The only remaining gap is when
Google fails on both the append and the follow-up lookup. The visitor then
sees the error, and their retry (same ID) finds the row if the write did land.
A row added to the sheet by hand is not covered by the lock.

## Environment variables and properties

| Where | Name | Value |
|-------|------|-------|
| Vercel → Settings → Environment Variables (**Production**) | `NEXT_PUBLIC_INQUIRY_ENDPOINT` | `https://script.google.com/macros/s/PRODUCTION_DEPLOYMENT_ID/exec` |
| Vercel (**Preview** and **Development**), and `.env.local` | `NEXT_PUBLIC_INQUIRY_ENDPOINT` | `https://script.google.com/macros/s/STAGING_DEPLOYMENT_ID/exec` |
| Apps Script → Project Settings → Script properties | `GOOGLE_SHEETS_SPREADSHEET_ID` | `PLACEHOLDER_SPREADSHEET_ID`. Optional: set it to use a spreadsheet you already have. Leave it unset and `setup` creates one and fills it in. |
| Apps Script → Script properties | `NOTIFY_EMAIL` | Optional. Defaults to `ji7445@princeton.edu`. |

The web app URL is not a secret; it can only add inquiries. Until
`NEXT_PUBLIC_INQUIRY_ENDPOINT` is set, **Send inquiry** opens the visitor's
email app with their message filled in (PDFs can't be attached that way).

## One-time setup (about 10 minutes, signed in as Joel)

Do this twice: once for **staging** (test spreadsheet) and once for
**production**, so test inquiries never reach the real sheet.

1. Go to <https://script.google.com> → **New project**. Name it
   "Website Service Inquiries" (or "... - STAGING"). To upgrade the existing
   inquiry project instead, open it; its web app URL then stays the same.
2. **Project Settings** (gear icon) → tick **Show "appsscript.json" manifest
   file in editor**.
3. Replace `appsscript.json` with `google/appsscript.json`, and `Code.gs` with
   `google/inquiry-form.gs`. Save. (The manifest turns on the Google Sheets
   API advanced service.)
4. Optional: in **Script properties**, set `GOOGLE_SHEETS_SPREADSHEET_ID` to
   an existing spreadsheet's ID (the part of its URL between `/d/` and
   `/edit`). A dedicated **Inquiries** tab is added there.
5. Choose **setup** in the function menu → **Run**, and approve the
   permissions (Sheets, Drive, send email as you). The log prints the
   spreadsheet link and ID and the uploads folder link. `setup` writes the
   header row, freezes row 1, turns on the filter, and is safe to run again.
6. **Deploy → New deployment** → **Web app**. Execute as: **Me**. Who has
   access: **Anyone**. Copy the **Web app URL** (ends in `/exec`). To upgrade
   an existing deployment, use **Deploy → Manage deployments → Edit →
   Version: New version**; the URL stays the same.
7. Put the URLs in Vercel as in the table above and redeploy.
8. Check that the spreadsheet's **Share → General access** says
   **Restricted**.

### Older inquiries

If the original "Website inquiries" sheet (one tab per service) has real
inquiries and you are upgrading that same project, it still has the
`SPREADSHEET_ID` property. After `setup`, run **migrateLegacyDryRun**, check
the log, then run **migrateLegacy**. It imports the old rows in date order
into the new layout, moves their PDFs into per-inquiry folders, and renames
the old sheet "(archived)". It runs only once.

An 11-column "Client Inquiries" spreadsheet made by the previous version of
this script is left alone; the new version writes to its own spreadsheet.

## Tests

```sh
node google/test/run-tests.mjs
```

This runs the real `inquiry-form.gs` against an in-memory emulation of Apps
Script and the Sheets API. It covers all three service pages, inquiries with
and without PDFs, missing fields, invalid email, disallowed uploads, a
message starting with `=`, double submits, retries with an unknown outcome,
a simulated Sheets failure, and notification failures.

To try the website form end to end without Google:

```sh
node google/test/serve.mjs                                   # mock web app on :8787
NEXT_PUBLIC_INQUIRY_ENDPOINT=http://localhost:8787 npm run dev
```

Submit on any service page, then open <http://localhost:8787/__state> to see
the rows, folders and emails that would have been created.

### Still to check on real Google (staging), before production

The emulation is not Google. On the staging deployment:

1. Submit one inquiry from each service page, one with PDFs and one without.
   Each should add one row with the right service, email, full message, PDF
   count and status New.
2. Submit a message starting with `=`. Column F should show it as text.
3. Confirm the notification emails arrive and their PDF links open for Joel
   but not in a signed-out (incognito) window.
4. Confirm the filter covers new rows and row 1 stays frozen.
