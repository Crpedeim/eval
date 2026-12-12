/** Where to send someone after sign-in: only same-origin paths, never another site. */
export function safeCallbackPath(value: string | null | undefined, fallback = "/projects"): string {
  if (!value) return fallback;
  // "/x" is fine; "//evil.com", "/\evil.com" and absolute URLs are not.
  if (!value.startsWith("/") || value.startsWith("//") || value.startsWith("/\\")) return fallback;
  return value;
}

/** The sign-in URL for a protected page: one click to GitHub, then back to `path`. */
export function signInPath(path: string): string {
  return `/login?${new URLSearchParams({ callbackUrl: safeCallbackPath(path) })}`;
}
