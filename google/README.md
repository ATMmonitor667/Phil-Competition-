# Client Inquiries: setup and deployment

The inquiry forms on all three service pages (College Essay Editing, Ethics Bowl
Tutoring, Math Tutoring) send submissions to one Google Apps Script web app,
`inquiry-form.gs`. For each inquiry it:

- adds one row to the master sheet **Client Inquiries** (tab "Inquiries"):
  Inquiry ID, Date and time submitted, Name, Email, Service requested,
  What would you like help with?, Uploaded PDFs, Client status, Last contacted,
  Next follow up, Notes,
- saves any PDFs to a private Drive folder, **Client Inquiries - Uploads**, in
  a subfolder for that inquiry (`INQ-0042 - Jane Doe - Math Tutoring`), and
  links the subfolder in the row,
- emails a notification with the name, email, service, message and links.
  Replying to the email replies to the client.

The service is taken from the page the form is on. Visitors never choose it.

## How it stays secure

- The script runs on Google's servers as the owner ("Execute as: Me"). No API
  key, token or service-account key exists in the repo, in Vercel or in the
  browser. The only value the website knows is the web app URL.
- The endpoint can only **add** inquiries. It never lists, reads back or
  returns anyone's data; a response contains only the caller's own Inquiry ID.
- The sheet and uploads folder are private. The script never shares anything,
  and refuses to save PDFs (and emails you) if the uploads folder is ever
  shared by link.
- Every field and file is re-checked on the server: required fields, lengths,
  a strict email format, the service must be one of the three pages, at most
  5 PDFs and 10 MB total, and each file must really be a PDF (its content is
  checked, not its name). Text that looks like a spreadsheet formula is stored
  as plain text.
- Duplicates are blocked: the website sends a one-time key per form, so retries
  and double-clicks save once, and identical content sent twice within 15
  minutes is saved once.
- Bots are filtered by a hidden field and a minimum fill time; floods are
  limited to 3 inquiries per email address and 20 site-wide per 10 minutes.
- If saving to the sheet fails, the PDFs saved for that inquiry are trashed,
  so nothing is half-written. If only the email fails, the inquiry is still
  saved and the Inquiry ID cell gets a note.

## One-time setup (about 10 minutes; do it signed in as the owner)

The account that does this owns the sheet, the uploads folder and the script.

1. Go to <https://script.google.com> → **New project**. Name it
   "Client Inquiries API". (To upgrade the existing "Website inquiry form"
   project instead, open it; the web app URL then stays the same.)
2. **Project Settings** (gear icon) → tick **Show "appsscript.json" manifest
   file in editor**.
3. In the editor, replace the contents of `appsscript.json` with
   `google/appsscript.json`, and the contents of `Code.gs` with
   `google/inquiry-form.gs`. Save.
4. Optional: **Project Settings → Script properties → Add**
   `NOTIFY_EMAIL` = the address that should get notifications. Without it,
   notifications go to ji7445@princeton.edu.
5. Choose **setup** in the function menu and click **Run**. Approve the
   permissions (Sheets, Drive, send email as you). The log prints links to the
   new spreadsheet and uploads folder. Running `setup` again later is safe; it
   never touches data rows.
6. **Deploy → New deployment** → type **Web app**:
   - Execute as: **Me**
   - Who has access: **Anyone**

   Click **Deploy** and copy the **Web app URL** (ends in `/exec`).
   (Upgrading an existing deployment: **Deploy → Manage deployments → Edit →
   Version: New version**. The URL stays the same.)
7. In Vercel, **Settings → Environment Variables**, set
   `NEXT_PUBLIC_INQUIRY_ENDPOINT` to that URL and redeploy.

Until the variable is set, **Send inquiry** opens the visitor's email app with
their message filled in (PDFs can't be attached that way).

### Staging first (recommended)

Do steps 1–6 twice: once in a project named "Client Inquiries API - STAGING"
(it creates its own sheet and folder), once for production. In Vercel, give
**Production** the production URL and **Preview/Development** the staging URL,
so preview deployments never write to the real sheet. Put the staging URL in
`.env.local` for local testing.

## Moving over old inquiries

If the old "Website inquiries" sheet has real inquiries and you are upgrading
the same Apps Script project (so it still has the old `SPREADSHEET_ID`
property): after `setup`, run **migrateLegacyDryRun** and check the log, then
run **migrateLegacy**. It imports the old rows in date order with new Inquiry
IDs, moves their PDFs into per-inquiry folders, and renames the old sheet to
"(archived)". It can only run once.

## Using the sheet

- **Client status** is a dropdown: New, Contacted, Consultation Scheduled,
  Active Client, Inactive Client, Declined. New inquiries start as New.
- **Next follow up** starts at the submission date + 2 days. Overdue follow-ups
  turn the row red (the date cell bold red); follow-ups due today turn it amber.
  The highlight disappears when you move the date or set the status to
  Inactive Client or Declined (those rows turn gray).
- **Data → Filter views** has saved views for each service, plus
  "Follow-ups due" and "Open pipeline", each sorted newest first. The filter
  buttons in the header row filter or sort any column.
- The header row is frozen; the message and notes columns wrap; email
  addresses and PDF folder links are clickable. PDF links only open for the
  owner (or people the folder is explicitly shared with).
- Re-running `setup` resets the conditional formatting to the rules above.

Where to look if something goes wrong: **script.google.com → project →
Executions** (logs contain Inquiry IDs and error types, never client details),
and notes on the Inquiry ID cell for failed notification emails.

Limits: notification emails are capped by Google at 100/day on a personal
account (1,500/day on Workspace); inquiries keep saving past the cap.

## Changing services or statuses

Edit `SERVICES` or `STATUSES` at the top of `inquiry-form.gs`, paste it into
the project, run `setup` again, and deploy a new version. The dropdown, colors
and filter views update. A new service page must also be added to
`content/site.ts`.

## Tests

`node google/test/run-tests.mjs` runs the backend test suite against an
in-memory emulation of Apps Script (Sheets, Drive, Mail, Cache, Lock,
Properties), using the real `inquiry-form.gs`.

To try the website form end to end without Google:

```sh
node google/test/serve.mjs                                   # mock web app on :8787
NEXT_PUBLIC_INQUIRY_ENDPOINT=http://localhost:8787 npm run dev
```

Submit on any service page, then open <http://localhost:8787/__state> to see
the rows, folders and emails that would have been created.

The emulation is not Google. Before going live, also run the checks in
section 14 of `CLIENT_INQUIRIES_INTEGRATION_PLAN.txt` against the staging
deployment: real Drive links blocked in an incognito window, filter views,
conditional formatting and date pickers in the real sheet, and email delivery.
