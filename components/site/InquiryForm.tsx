"use client";

import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { motion, useReducedMotion } from "motion/react";
import { Arrow } from "@/components/ui/ArrowLink";

const ENDPOINT = process.env.NEXT_PUBLIC_INQUIRY_ENDPOINT ?? "";
const MAX_FILES = 5;
const MAX_TOTAL_BYTES = 10 * 1024 * 1024;
const TIMEOUT_MS = 90_000;
const SAVE_FAILED = "We couldn’t submit your inquiry. Your entries are still here. Please try again.";

type Props = {
  service: string;
  serviceTitle: string;
  /** Label of the button that reveals the form. */
  cta: string;
  uploadHint: string;
  email: string;
};

type Status =
  | { kind: "idle" }
  | { kind: "sending" }
  | { kind: "sent" }
  | { kind: "error"; message: string };

function toBase64(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

/** Idempotency key: one per filled-in form, reused on every retry so the server saves it once. */
function newSubmissionId() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function formatSize(bytes: number) {
  return bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function InquiryForm({ service, serviceTitle, cta, uploadHint, email }: Props) {
  const id = useId();
  const reduce = useReducedMotion();
  const formRef = useRef<HTMLFormElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [focusOnOpen, setFocusOnOpen] = useState(false);
  const [files, setFiles] = useState<File[]>([]);
  const [fileError, setFileError] = useState<string | null>(null);
  const sendingRef = useRef(false);
  const [status, setStatus] = useState<Status>({ kind: "idle" });
  const submissionId = useRef<string | null>(null);
  const openedAt = useRef(0);

  useEffect(() => {
    if (open && focusOnOpen) {
      document.getElementById(`${id}-name`)?.focus({ preventScroll: true });
      setFocusOnOpen(false);
    }
  }, [open, focusOnOpen, id]);

  function onFiles(list: FileList | null) {
    const picked = Array.from(list ?? []);
    const notPdf = picked.find((f) => f.type !== "application/pdf" && !f.name.toLowerCase().endsWith(".pdf"));
    const total = picked.reduce((n, f) => n + f.size, 0);
    if (notPdf) setFileError(`“${notPdf.name}” isn’t a PDF.`);
    else if (picked.length > MAX_FILES) setFileError(`Please attach at most ${MAX_FILES} PDFs.`);
    else if (total > MAX_TOTAL_BYTES) setFileError("Attachments must total 10 MB or less.");
    else setFileError(null);
    setFiles(picked);
  }

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (sendingRef.current) return; // ignore double clicks
    const form = new FormData(e.currentTarget);
    const name = String(form.get("name") ?? "").trim();
    const from = String(form.get("email") ?? "").trim();
    const message = String(form.get("message") ?? "").trim();

    if (fileError) return; // fix the attachment problem first; its message is on screen

    // Not connected yet: fall back to the visitor's email app.
    if (!ENDPOINT) {
      const q = new URLSearchParams({
        subject: `${serviceTitle} inquiry from ${name}`,
        body: `${message}\n\n${name}\n${from}`,
      })
        .toString()
        .replace(/\+/g, "%20");
      window.location.href = `mailto:${email}?${q}`;
      return;
    }

    sendingRef.current = true;
    setStatus({ kind: "sending" });
    submissionId.current ??= newSubmissionId();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const payload = {
        v: 1,
        submissionId: submissionId.current,
        elapsedMs: openedAt.current ? Date.now() - openedAt.current : undefined,
        service,
        name,
        email: from,
        message,
        website: String(form.get("website") ?? ""),
        files: await Promise.all(files.map(async (f) => ({ name: f.name, data: await toBase64(f) }))),
      };
      // text/plain keeps this a "simple" request, which Apps Script accepts cross-origin.
      const res = await fetch(ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      let result: { ok?: boolean; error?: string } | null = null;
      try {
        result = (await res.json()) as { ok?: boolean; error?: string };
      } catch {
        result = null;
      }
      if (!result || result.ok !== true) throw new Error(result?.error || "");
      submissionId.current = null; // the next inquiry gets a new key
      formRef.current?.reset();
      setFiles([]);
      setStatus({ kind: "sent" });
    } catch (err) {
      // Entries and selected PDFs stay in the form; a retry reuses the same
      // submission ID, so the server never saves the inquiry twice.
      setStatus({
        kind: "error",
        message:
          err instanceof Error && err.message && err.message !== "Failed to fetch" && err.name !== "AbortError"
            ? err.message
            : SAVE_FAILED,
      });
    } finally {
      clearTimeout(timer);
      sendingRef.current = false;
    }
  }

  if (status.kind === "sent") {
    return (
      <div className="inquiry inquiry--sent" role="status">
        <p className="inquiry__thanks" tabIndex={-1} ref={(el) => el?.focus({ preventScroll: true })}>
          Thank you, your inquiry has been sent.
        </p>
        <p className="meta">Joel will reply by email, usually within a few days.</p>
        <button
          type="button"
          className="inquiry__again"
          onClick={() => {
            openedAt.current = Date.now();
            setStatus({ kind: "idle" });
          }}
        >
          Send another inquiry
        </button>
      </div>
    );
  }

  const sending = status.kind === "sending";

  // The form stays hidden behind one button until the visitor asks for it.
  if (!open) {
    return (
      <button
        ref={toggleRef}
        type="button"
        className="button inquiry__toggle"
        aria-expanded="false"
        aria-controls={`${id}-form`}
        onClick={() => {
          if (!openedAt.current) openedAt.current = Date.now();
          setOpen(true);
          setFocusOnOpen(true);
        }}
      >
        {cta}
        <Arrow direction="down-right" />
      </button>
    );
  }

  return (
    <motion.div
      className="inquiry__reveal"
      initial={reduce ? false : { opacity: 0, height: 0 }}
      animate={{ opacity: 1, height: "auto", transition: { duration: 0.45, ease: [0.22, 1, 0.36, 1] } }}
    >
    <form ref={formRef} id={`${id}-form`} className="inquiry" onSubmit={onSubmit} aria-busy={sending}>
      <div className="inquiry__head">
        <p className="inquiry__heading">{cta}</p>
        <button
          type="button"
          className="inquiry__close"
          aria-expanded="true"
          aria-controls={`${id}-form`}
          onClick={() => {
            setOpen(false);
            requestAnimationFrame(() => toggleRef.current?.focus());
          }}
        >
          Close
        </button>
      </div>

      <div className="inquiry__field">
        <label htmlFor={`${id}-name`}>Name</label>
        <input id={`${id}-name`} name="name" type="text" autoComplete="name" required maxLength={200} />
      </div>

      <div className="inquiry__field">
        <label htmlFor={`${id}-email`}>Email</label>
        <input id={`${id}-email`} name="email" type="email" autoComplete="email" required maxLength={320} />
      </div>

      <div className="inquiry__field">
        <label htmlFor={`${id}-message`}>What would you like help with?</label>
        <textarea id={`${id}-message`} name="message" rows={5} required maxLength={5000} />
      </div>

      <div className="inquiry__field">
        <label htmlFor={`${id}-files`}>
          Upload PDFs <span className="inquiry__optional">(optional)</span>
        </label>
        <p className="inquiry__hint" id={`${id}-files-hint`}>
          {uploadHint} Up to {MAX_FILES} files, 10 MB total.
        </p>
        <input
          id={`${id}-files`}
          name="files"
          type="file"
          accept="application/pdf,.pdf"
          multiple
          aria-describedby={`${id}-files-hint`}
          onChange={(e) => onFiles(e.currentTarget.files)}
        />
        {files.length > 0 && (
          <ul className="inquiry__files">
            {files.map((f) => (
              <li key={f.name + f.size}>
                {f.name} <span>· {formatSize(f.size)}</span>
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* Honeypot for bots; hidden from people and screen readers. */}
      <div className="inquiry__trap" aria-hidden="true">
        <label>
          Website
          <input name="website" type="text" tabIndex={-1} autoComplete="off" />
        </label>
      </div>

      {(fileError || status.kind === "error") && (
        <p className="inquiry__error" role="alert">
          {fileError ?? (status.kind === "error" ? status.message : "")}
        </p>
      )}

      <button type="submit" className="button" disabled={sending}>
        {sending ? "Sending…" : "Send inquiry"}
        {!sending && <Arrow />}
      </button>
    </form>
    </motion.div>
  );
}
