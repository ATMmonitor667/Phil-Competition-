// Local stand-in for the deployed web app, running the real inquiry-form.gs
// against the in-memory emulation. For testing the website form end to end:
//
//   node google/test/serve.mjs                      (listens on :8787)
//   NEXT_PUBLIC_INQUIRY_ENDPOINT=http://localhost:8787 npm run dev
//
// GET /__state shows what would have been written to Sheets, Drive and Gmail.

process.env.TZ = "America/New_York";
const { createEnv } = await import("./harness.mjs");
import http from "node:http";

const PORT = Number(process.env.PORT || 8787);
const env = createEnv();
env.sandbox.setup();

const send = (res, status, body) => {
  res.writeHead(status, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
  res.end(JSON.stringify(body, null, 2));
};

http.createServer((req, res) => {
  if (req.method === "GET" && req.url === "/__state") {
    return send(res, 200, {
      rows: env.rows().map((r) => r.map((c) => (c.rich ? { text: c.rich.text, link: c.rich.link } : c.value instanceof Date ? c.value.toISOString() : c.value))),
      folders: env.subfolders().map((f) => ({ name: f.name, trashed: f.trashed, files: env.filesIn(f).map((x) => `${x.name} (${x.size} B)`) })),
      mail: env.state.mail.map((m) => ({ to: m.to, replyTo: m.replyTo, subject: m.subject, body: m.body })),
    });
  }
  if (req.method === "GET") return send(res, 200, env.get());
  if (req.method !== "POST") return send(res, 405, { ok: false });
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => send(res, 200, env.post(Buffer.concat(chunks).toString("utf8"))));
}).listen(PORT, () => console.log(`Mock Website Service Inquiries API on http://localhost:${PORT}`));
