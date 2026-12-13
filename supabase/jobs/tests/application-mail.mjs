// Disposable PostgreSQL, fake Google, real application route and cryptography.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { randomUUID, randomBytes, createHash } from "node:crypto";
const require = createRequire(
  new URL("../../../frontend/package.json", import.meta.url),
);
const ts = require("typescript");
const { PGlite } = await import(
  process.env.PGLITE_MODULE || "@electric-sql/pglite"
);
const db = new PGlite();
const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
function load(path, mocks = {}) {
  const exports = {};
  const js = ts.transpileModule(read("../../../frontend/" + path), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
  new Function("exports", "require", js)(
    exports,
    (name) => mocks[name] || require(name),
  );
  return exports;
}
const original = globalThis.fetch;
try {
  await db.exec(`create role anon;create role authenticated;create role service_role;
 create schema auth;create table auth.users(id uuid primary key);
 create table auth.sessions(id uuid,user_id uuid,not_after timestamptz);
 create table calsie_agents(id uuid,user_id uuid,status text);
 create table calsie_job_swipe_decisions(id int,user_id uuid,agent_id uuid,decision text,source_table text,source_job_id text,job_snapshot jsonb,reviewed_at timestamptz);`);
  for (const migration of [
    "20261015085538_gmail_session_connection",
    "20261213040000_application_mail",
  ])
    await db.exec(read("../migrations/" + migration + ".sql"));
  const user = randomUUID(),
    agent = randomUUID(),
    key = randomBytes(32);
  const security = load("lib/gmailSecurity.ts");
  const cipher = security.seal(
    { refresh_token: "fake" },
    key,
    "gmail-tokens:" + user,
  );
  await db.exec(`insert into auth.users values ('${user}');insert into calsie_agents values('${agent}','${user}','active');
 insert into calsie_job_swipe_decisions select i,'${user}','${agent}','approved','jobs',i::text,'{}',now() from generate_series(1,2)i;`);
  await db.query(
    "insert into calsie_private.gmail_connections(user_id,status,gmail_email,scope,token_ciphertext) values($1,'connected','sender@example.com','https://www.googleapis.com/auth/gmail.send',$2)",
    [user, cipher],
  );
  let owner = user;
  const path = user + "/master-source-1.pdf";
  let pdf = Buffer.from("%PDF-1.7 sample");
  const client = {
    rpc: async (_, p) => ({
      data: (
        await db.query("select public.calsie_mail($1,$2,$3) result", [
          p.u,
          p.op,
          JSON.stringify(p.p),
        ])
      ).rows[0].result,
    }),
    from: () => ({
      select: () => ({
        eq: () => ({ single: () => ({ data: { resume_file_path: path } }) }),
      }),
    }),
    storage: { from: () => ({ download: () => ({ data: new Blob([pdf]) }) }) },
  };
  const { POST } = load("app/api/applix/application-mail/route.ts", {
    "../../../../lib/gmailSecurity": security,
    "../../../../lib/gmailServer": {
      requireOrigin() {},
      bearer() {},
      gmailUser: () => ({ id: owner }),
      gmailConfig: () => ({ key }),
      gmailDb: () => client,
      gmailFailure: (e) => {
        throw e;
      },
    },
  });
  let calls = 0,
    timeout = false;
  globalThis.fetch = async (url, init) => {
    if (url === "https://oauth2.googleapis.com/token")
      return Response.json({ access_token: "fake" });
    calls++;
    const mime = Buffer.from(JSON.parse(init.body).raw, "base64url").toString();
    assert.match(mime, /To: jobs@example.com/);
    assert.ok(mime.includes(pdf.toString("base64")));
    assert.ok(mime.includes(Buffer.from("Approved body").toString("base64")));
    if (timeout) throw Error("timeout");
    return Response.json({ id: "gmail-confirmed" });
  };
  const post = async (p) => (await POST({ json: async () => p })).json();
  const draft = {
    action: "preview",
    id: "1",
    to: "jobs@example.com",
    subject: "Application",
    body: "Approved body",
    path,
    pdfHash: createHash("sha256").update(pdf).digest("hex"),
  };
  assert.ok((await post({ ...draft, subject: "bad\r\nBcc:x@y.com" })).error);
  owner = randomUUID();
  assert.deepEqual(await post({ action: "list", agent }), []);
  owner = user;
  const { ticket } = await post(draft);
  assert.ok(ticket);
  const send = {
    action: "send",
    ticket,
    approved: true,
    to: "other@example.org",
  };
  assert.ok((await post({ ...send, approved: false })).error);
  const saved = pdf;
  pdf = Buffer.from("%PDF-changed");
  assert.ok((await post(send)).error);
  pdf = saved;
  assert.equal(calls, 0);
  const results = await Promise.all([post(send), post(send)]);
  assert.equal(results.filter((r) => r.stage === "sent").length, 1);
  assert.equal(calls, 1);
  const second = {
    ...send,
    ticket: (await post({ ...draft, id: "2" })).ticket,
  };
  assert.ok((await post(second)).error);
  await db.exec(
    "update calsie_private.mail_events set created=now()-interval '61 minutes' where stage='sent'",
  );
  timeout = true;
  assert.equal((await post(second)).stage, "unknown");
  await db.exec(
    "update calsie_private.mail_events set created=now()-interval '61 minutes' where stage='unknown'",
  );
  assert.ok(
    (
      await post({
        ...send,
        ticket: (await post({ ...draft, id: "2" })).ticket,
      })
    ).error,
  );
  assert.equal(calls, 2);
  assert.equal(
    (
      await db.query(
        "select provider from calsie_private.mail_events where stage='sent'",
      )
    ).rows[0].provider,
    "gmail-confirmed",
  );
  assert.equal(
    (
      await db.query(
        "select has_function_privilege('authenticated','public.calsie_mail(uuid,text,jsonb)','execute') allowed",
      )
    ).rows[0].allowed,
    false,
  );
  assert.deepEqual(
    (await post({ action: "list", agent })).map((r) => r.stage).sort(),
    ["sent", "unknown"],
  );
  console.log("PASS application mail integration");
} finally {
  globalThis.fetch = original;
  await db.close();
}
