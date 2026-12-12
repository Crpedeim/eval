import { NextRequest } from "next/server";
import { redirect } from "next/navigation";
import { auth, signIn } from "@/auth";
import { safeCallbackPath } from "@/lib/auth-redirect";

/**
 * One-click sign-in: GET /login goes straight to GitHub (no intermediate page).
 * signIn() sets the OAuth state/PKCE cookies and redirects to github.com; GitHub sends the
 * user back to /api/auth/callback/github and then to `callbackUrl`.
 *
 * Auth.js also sends users here (pages.signIn) with ?error=… when something failed; in that
 * case show the error page instead of bouncing straight back to GitHub in a loop.
 */
export async function GET(req: NextRequest) {
  const params = req.nextUrl.searchParams;
  const callbackUrl = safeCallbackPath(params.get("callbackUrl"));

  const error = params.get("error");
  if (error) redirect(`/auth/error?${new URLSearchParams({ error, callbackUrl })}`);

  const session = await auth();
  if (session?.user) redirect(callbackUrl);

  await signIn("github", { redirectTo: callbackUrl });
}
