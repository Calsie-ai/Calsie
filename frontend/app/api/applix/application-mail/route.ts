import { createHash, randomUUID } from "node:crypto";
import {
  bearer,
  gmailConfig,
  gmailDb,
  gmailFailure,
  gmailUser,
  requireOrigin,
} from "../../../../lib/gmailServer";
import { seal, unseal } from "../../../../lib/gmailSecurity";

export const maxDuration = 60;
type Preview = {
  id: string;
  attempt: string;
  binding: string;
  sender: string;
  path: string;
  pdfHash: string;
  to: string;
  subject: string;
  body: string;
  expires: number;
};
const json = (value: unknown, status = 200) =>
  Response.json(value, { status, headers: { "Cache-Control": "no-store" } });
const bad = (error: string) => json({ error }, 400);
const address = (s: string) =>
  s.length <= 254 &&
  /^[a-z0-9_+%-]+(?:\.[a-z0-9_+%-]+)*@(?:[a-z0-9-]+\.)+[a-z]{2,63}$/i.test(s);

function message(d: Preview, pdf: Buffer) {
  const boundary = randomUUID();
  const encode = (b: Buffer) =>
    b
      .toString("base64")
      .match(/.{1,76}/g)!
      .join("\r\n");
  const subject = Array.from(
    d.subject.matchAll(/.{1,10}/gu),
    (m) => "=?UTF-8?B?" + Buffer.from(m[0]).toString("base64") + "?=",
  ).join("\r\n ");
  return Buffer.from(
    [
      "From: " + d.sender,
      "To: " + d.to,
      "Subject: " + subject,
      "MIME-Version: 1.0",
      'Content-Type: multipart/mixed; boundary="' + boundary + '"',
      "",
      "--" + boundary,
      "Content-Type: text/plain; charset=UTF-8",
      "Content-Transfer-Encoding: base64",
      "",
      encode(Buffer.from(d.body.replace(/\r?\n/g, "\r\n"))),
      "--" + boundary,
      "Content-Type: application/pdf",
      'Content-Disposition: attachment; filename="Resume.pdf"',
      "Content-Transfer-Encoding: base64",
      "",
      encode(pdf),
      "--" + boundary + "--",
      "",
    ].join("\r\n"),
  ).toString("base64url");
}

export async function POST(req: Request) {
  try {
    requireOrigin(req);
    const user = await gmailUser(bearer(req));
    const db = gmailDb(),
      config = gmailConfig();
    const rpc = async (op: string, p: object) => {
      const { data, error } = await db.rpc("calsie_mail", {
        u: user.id,
        op,
        p,
      });
      if (error || !data) throw new Error("GMAIL_UNAVAILABLE");
      return data;
    };
    const input = await req.json();
    if (input.action === "list")
      return json(await rpc("list", { agent: input.agent }));
    const purpose = "application:" + user.id;
    const { data: profile, error } = await db
      .from("calsie_profiles")
      .select("resume_file_path,resume_file_name,full_name")
      .eq("id", user.id)
      .single();
    if (error) throw new Error("GMAIL_UNAVAILABLE");
    const path = profile.resume_file_path;
    if (
      typeof path !== "string" ||
      !path.startsWith(user.id + "/") ||
      !/^[-a-z0-9_.]+\.pdf$/i.test(path.slice(user.id.length + 1))
    )
      return bad("Select a PDF in Update Resume first.");
    if (input.action === "prepare")
      return json({
        path,
        filename: profile.resume_file_name,
        name: profile.full_name,
      });
    if (input.action === "preview") {
      const { id, to, subject, body, pdfHash } = input;
      if (
        ![id, to, subject, body, pdfHash].every((v) => typeof v === "string") ||
        !address(to) ||
        !subject.trim() ||
        subject.length > 160 ||
        /[\x00-\x1f\x7f\u2028\u2029]/.test(subject) ||
        !body.trim() ||
        body.length > 6000 ||
        input.path !== path ||
        !/^[a-f0-9]{64}$/.test(pdfHash)
      )
        return bad("Check the recipient, subject, message and PDF.");
      const attempt = randomUUID();
      const result = await rpc("preview", { id, attempt });
      if (result.error) return bad(result.error);
      if (!address(result.sender)) return bad("Check your Gmail connection.");
      const draft: Preview = {
        id,
        to,
        subject,
        body,
        path,
        pdfHash,
        attempt,
        sender: result.sender,
        binding: result.binding,
        expires: Date.now() + 600000,
      };
      return json({
        sender: draft.sender,
        ticket: seal(draft, config.key, purpose),
      });
    }
    if (input.action !== "send" || input.approved !== true)
      return bad("Explicit approval required.");
    const d = unseal<Preview>(input.ticket, config.key, purpose);
    if (d.expires < Date.now() || path !== d.path)
      return bad("Preview the current resume again.");
    const file = await db.storage.from("resumes").download(path);
    if (!file.data || file.data.size > 6291456)
      return bad("Select a PDF up to 6 MB.");
    const pdf = Buffer.from(await file.data.arrayBuffer());
    if (
      !pdf.subarray(0, 5).equals(Buffer.from("%PDF-")) ||
      createHash("sha256").update(pdf).digest("hex") !== d.pdfHash
    )
      return bad("Resume changed or invalid. Preview again.");
    const raw = message(d, pdf);
    const ref = { id: d.id, attempt: d.attempt, binding: d.binding };
    const claim = await rpc("approve", ref);
    if (claim.error) return bad(claim.error);
    const finish = async (stage: string, code?: string, provider?: string) => {
      await rpc("finish", { attempt: d.attempt, stage, code, provider });
      return json({ stage, code });
    };
    let access: string;
    try {
      const tokens = unseal<{ refresh_token: string }>(
        claim.cipher,
        config.key,
        "gmail-tokens:" + user.id,
      );
      const r = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(8000),
        body: new URLSearchParams({
          client_id: config.clientId,
          client_secret: config.clientSecret,
          grant_type: "refresh_token",
          refresh_token: tokens.refresh_token,
        }),
      });
      if (!r.ok)
        return finish(
          r.status === 400 ? "rejected" : "retryable",
          "TOKEN_REFRESH",
        );
      access = (await r.json()).access_token;
      if (!access) return finish("rejected", "TOKEN_REFRESH");
    } catch {
      return finish("retryable", "TOKEN_REFRESH");
    }
    const ready = await rpc("dispatch", ref);
    if (!ready.ok) return finish("rejected", "APPROVAL_CHANGED");
    let res: Response, provider: string | undefined;
    try {
      res = await fetch(
        "https://gmail.googleapis.com/gmail/v1/users/me/messages/send",
        {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(20000),
          headers: {
            Authorization: "Bearer " + access,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ raw }),
        },
      );
      if (res.ok) provider = (await res.json()).id;
    } catch {
      return finish("unknown", "NO_CONFIRMATION");
    }
    if (provider) return finish("sent", undefined, provider);
    const status = res.status;
    return finish(
      status === 429
        ? "retryable"
        : status >= 400 && status < 500 && status !== 408
          ? "rejected"
          : "unknown",
      "GMAIL_" + status,
    );
  } catch (error) {
    return gmailFailure(error);
  }
}
