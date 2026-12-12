import Link from "next/link";
import { safeCallbackPath, signInPath } from "@/lib/auth-redirect";

/** Auth.js error codes (https://authjs.dev/reference/core/errors) in plain language. */
const MESSAGES: Record<string, string> = {
  AccessDenied: "GitHub sign-in was cancelled or access was denied.",
  Configuration: "Sign-in is misconfigured on the server. Please try again later.",
  Verification: "That sign-in link has expired or was already used.",
  OAuthSignin: "Could not start the GitHub sign-in.",
  OAuthCallback: "GitHub sent back a response we could not verify.",
  OAuthAccountNotLinked: "This GitHub account is linked to a different user.",
  Callback: "Something went wrong while finishing the sign-in.",
};

export const metadata = { title: "Sign-in problem · Eval Platform" };

export default async function AuthErrorPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string; callbackUrl?: string }>;
}) {
  const { error, callbackUrl } = await searchParams;
  const message = (error && MESSAGES[error]) ?? "Something went wrong during sign-in.";
  const retry = signInPath(safeCallbackPath(callbackUrl));

  return (
    <main className="flex min-h-screen items-center justify-center bg-background p-6">
      <div className="w-full max-w-sm rounded-xl border bg-card p-8 text-center shadow-sm">
        <h1 className="text-lg font-semibold">Couldn&apos;t sign you in</h1>
        <p className="mt-2 text-sm text-muted-foreground">{message}</p>
        {error && <p className="mt-1 font-mono text-xs text-muted-foreground">code: {error}</p>}
        <div className="mt-6 flex justify-center gap-2">
          <Link href={retry} className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground">
            Try again
          </Link>
          <Link href="/" className="rounded-md border px-4 py-2 text-sm font-medium">
            Home
          </Link>
        </div>
      </div>
    </main>
  );
}
