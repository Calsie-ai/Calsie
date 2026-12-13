import { NextResponse, type NextRequest } from "next/server";

const JOBS_GMAIL_ROUTES = new Set([
  "/api/applix/connect-gmail",
  "/api/applix/gmail-status",
  "/api/applix/application-mail",
  "/api/applix/revoke-gmail",
  "/api/google/callback",
]);

// Legacy Calsie routes still depend on the old database. Keep them outside
// the fresh Jobs-project application until each feature is rebuilt there.
export function proxy(request: NextRequest) {
  if (JOBS_GMAIL_ROUTES.has(request.nextUrl.pathname)) return NextResponse.next();
  if (request.nextUrl.pathname.startsWith("/api/")) {
    return NextResponse.json({ error: "This legacy service is not available in the new Calsie app." }, { status: 410 });
  }
  const restoredPanels: Record<string, string> = {
    "/profile": "profile", "/campaign/templates": "templates",
    "/campaign/new": "campaign", "/campaign/draft": "campaign",
    "/resume-canvas": "buildResume", "/dashboard/jobs/tracker": "tracker",
  };
  const destination = new URL("/dashboard", request.url);
  destination.searchParams.set("panel", restoredPanels[request.nextUrl.pathname] || "overview");
  return NextResponse.redirect(destination);
}

export const config = {
  matcher: [
    "/api/:path*", "/profile", "/campaign/:path*", "/matching",
    "/payment", "/admin/:path*", "/apply", "/applying/:path*",
    "/resume-canvas", "/dashboard-design", "/dashboard/jobs/:path*",
    "/dev-cockpit", "/adzuna-test",
  ],
};
