import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { bearer, gmailFailure, gmailUser, transition } from "../../../../lib/gmailServer";

export const runtime = "nodejs";

// Per warm instance. Only retain a token digest and counters between checks.
const windowMs = 30_000;
const checks = new Map<string, { until: number; count: number; pending?: ReturnType<typeof readStatus> }>();

async function readStatus(token: string) {
  const user = await gmailUser(token);
  return transition("status", user.id);
}

export async function GET(req: Request) {
  try {
    const token = bearer(req);
    if (!token || token.length > 8000) throw new Error("GMAIL_AUTH_REQUIRED");
    const key = createHash("sha256").update(token).digest("hex");
    const now = Date.now();
    let entry = checks.get(key);
    if (!entry || entry.until <= now) {
      // Fixed windows are inserted in expiry order. Bound memory under token churn.
      for (const [id, item] of checks) {
        if (item.until > now) break;
        checks.delete(id);
      }
      if (checks.size >= 4096) checks.delete(checks.keys().next().value!);
      entry = { until: now + windowMs, count: 0 };
      checks.set(key, entry);
    }
    if (!entry.pending) {
      if (entry.count >= 5) {
        return NextResponse.json({ ok: false, code: "GMAIL_RATE_LIMITED", error: "Wait 30 seconds before checking again." }, {
          status: 429, headers: { "Cache-Control": "no-store", "Retry-After": String(Math.ceil((entry.until - now) / 1000)) },
        });
      }
      entry.count++;
      const current = entry;
      entry.pending = readStatus(token).finally(() => { current.pending = undefined; });
    }
    const status = await entry.pending;
    return NextResponse.json({ ok: true, ...status }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return gmailFailure(error); }
}
