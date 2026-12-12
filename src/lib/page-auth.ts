import { notFound, redirect } from "next/navigation";
import { getScope, ForbiddenError, UnauthorizedError, type TenantScope } from "./tenancy";
import { signInPath } from "./auth-redirect";

/**
 * Run a page's data loading behind the tenancy gate: signed-out users go to one-click sign-in
 * (and come back to `path`), resources outside the user's organizations are a 404.
 */
export async function loadForPage<T>(path: string, load: (scope: TenantScope) => Promise<T>): Promise<T> {
  try {
    return await load(await getScope());
  } catch (e) {
    if (e instanceof UnauthorizedError) redirect(signInPath(path));
    if (e instanceof ForbiddenError) notFound();
    throw e;
  }
}
