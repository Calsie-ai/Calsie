"use client";
import { useEffect, useRef, useState } from "react";
import { getSupabaseClient } from "../../lib/supabaseClient";
import css from "./mail.module.css";

type Job = {
  id: string;
  title: string;
  company: string;
  stage: string;
  time: string;
  code: string;
};
type Resume = {
  path: string;
  filename: string;
  name: string;
  url: string;
  pdfHash: string;
};
type Ticket = { sender: string; ticket: string };
const labels: Record<string, string> = {
  sent: "Sent",
  approved: "Preparing",
  dispatch: "Sending",
  unknown: "Delivery unknown — check Gmail Sent",
  rejected: "Rejected",
  retryable: "Failed — review before retrying",
};

async function request<T>(action: string, payload: object): Promise<T> {
  const { data } = await getSupabaseClient().auth.getSession();
  if (!data.session) throw new Error("Sign in again.");
  const res = await fetch("/api/applix/application-mail", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + data.session.access_token,
    },
    body: JSON.stringify({ action, ...payload }),
    signal: AbortSignal.timeout(65000),
  });
  const result = await res.json();
  if (!res.ok) throw new Error(result.error || "Check the tracker again.");
  return result;
}

export default function ApplicationMail({ agent }: { agent: string }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [id, setId] = useState("");
  const [file, setFile] = useState<Resume>();
  const [to, setTo] = useState("");
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [ticket, setTicket] = useState<Ticket>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const job = jobs.find((j) => j.id === id);
  async function refresh() {
    const rows = await request<Job[]>("list", { agent });
    setJobs(rows);
    setId((prev) =>
      rows.some((j) => j.id === prev) ? prev : rows[0]?.id || "",
    );
  }
  useEffect(() => {
    void refresh().catch(() =>
      setError("Could not load application status. Refresh to try again."),
    );
  }, [agent]);
  useEffect(
    () => () => {
      if (file) URL.revokeObjectURL(file.url);
    },
    [file],
  );
  async function run(fn: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Try again.");
    } finally {
      setBusy(false);
    }
  }
  async function compose() {
    if (!job) return;
    const info = await request<Resume>("prepare", {});
    const { data } = await getSupabaseClient()
      .storage.from("resumes")
      .download(info.path);
    if (
      !data ||
      data.size > 6291456 ||
      (await data.slice(0, 5).text()) !== "%PDF-"
    )
      throw new Error("Select a valid PDF up to 6 MB in Update Resume.");
    const bytes = await crypto.subtle.digest(
      "SHA-256",
      await data.arrayBuffer(),
    );
    const pdfHash = Array.from(new Uint8Array(bytes), (b) =>
      b.toString(16).padStart(2, "0"),
    ).join("");
    setFile({
      ...info,
      pdfHash,
      url: URL.createObjectURL(data.slice(0, data.size, "application/pdf")),
    });
    setTo("");
    setTicket(undefined);
    setSubject("Application for " + (job.title || "open position"));
    setBody(
      "Dear Hiring Manager,\n\nI’m applying for " +
        (job.title || "the advertised position") +
        (job.company ? " at " + job.company : "") +
        ". I’ve attached my resume and would welcome the opportunity to discuss my experience with you.\n\nThank you for your consideration.\n\nKind regards,\n" +
        (info.name || ""),
    );
    dialog.current?.showModal();
  }
  async function send() {
    if (!ticket) return;
    try {
      await request("send", { approved: true, ticket: ticket.ticket });
      dialog.current?.close();
      await refresh();
    } catch (e) {
      setTicket(undefined);
      await refresh().catch(() => {});
      throw new Error(
        (e instanceof Error ? e.message : "") +
          " Check tracker status and Gmail Sent before retrying.",
      );
    }
  }
  const alert = error && <p role="alert">{error}</p>;
  return (
    <div className={css.bar}>
      <label>
        Application email
        <select
          value={id}
          disabled={busy}
          onChange={(e) => {
            setId(e.target.value);
            setError("");
          }}
        >
          {jobs.map((j) => (
            <option value={j.id} key={j.id}>
              {j.title} · {j.company} — {labels[j.stage] || "Unsent"}
            </option>
          ))}
        </select>
      </label>
      <button
        disabled={
          busy ||
          !job ||
          (!!job.stage && !["retryable", "rejected"].includes(job.stage))
        }
        onClick={() => void run(compose)}
      >
        Prepare email
      </button>
      <button disabled={busy} onClick={() => void run(refresh)}>
        Refresh status
      </button>
      {job?.stage && (
        <span role="status">
          {labels[job.stage]} · {new Date(job.time).toLocaleString()} {job.code}
        </span>
      )}
      {alert}
      <dialog
        ref={dialog}
        className={css.modal}
        aria-label="Application email"
        onCancel={(e) => {
          if (busy) e.preventDefault();
        }}
        onClose={() => {
          setFile(undefined);
          setTicket(undefined);
        }}
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!ticket && file)
              void run(async () =>
                setTicket(
                  await request<Ticket>("preview", {
                    id,
                    to,
                    subject,
                    body,
                    path: file.path,
                    pdfHash: file.pdfHash,
                  }),
                ),
              );
          }}
        >
          <h2>{ticket ? "Review application" : "Prepare email"}</h2>
          <strong>
            {job?.title} · {job?.company}
          </strong>
          {ticket && <span>From {ticket.sender}</span>}
          <fieldset disabled={busy || !!ticket}>
            <label>
              Employer email
              <input
                required
                type="email"
                placeholder="Enter the address from the listing"
                value={to}
                onChange={(e) => setTo(e.target.value.trim())}
              />
            </label>
            <label>
              Subject
              <input
                required
                maxLength={160}
                value={subject}
                onChange={(e) => setSubject(e.target.value)}
              />
            </label>
            <label>
              Message
              <textarea
                required
                rows={9}
                maxLength={6000}
                value={body}
                onChange={(e) => setBody(e.target.value)}
              />
            </label>
          </fieldset>
          {file && (
            <a href={file.url} target="_blank" rel="noopener noreferrer">
              Open PDF · {file.filename} (attached as Resume.pdf)
            </a>
          )}
          <small>
            One application per hour. Check the address and PDF before
            approving.
          </small>
          {alert}
          <div>
            <button
              type="button"
              disabled={busy}
              onClick={() => dialog.current?.close()}
            >
              Cancel
            </button>
            {ticket ? (
              <>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setTicket(undefined)}
                >
                  Edit
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void run(send)}
                >
                  {busy ? "Sending…" : "Approve and send"}
                </button>
              </>
            ) : (
              <button disabled={busy} type="submit">
                Preview application
              </button>
            )}
          </div>
        </form>
      </dialog>
    </div>
  );
}
