import { redirect, notFound } from "next/navigation";
import { auth } from "@/auth";
import { getScope, UnauthorizedError, ForbiddenError } from "@/lib/tenancy";
import { signInPath } from "@/lib/auth-redirect";
import { AppShell } from "@/components/app/app-shell";

export default async function ProjectLayout({ children, params }: LayoutProps<"/projects/[projectId]">) {
  const { projectId } = await params;

  let project, projects, session;
  try {
    const scope = await getScope();
    [project, projects, session] = await Promise.all([scope.assertProject(projectId), scope.projects(), auth()]);
  } catch (e) {
    if (e instanceof UnauthorizedError) redirect(signInPath(`/projects/${projectId}`));
    if (e instanceof ForbiddenError) notFound();
    throw e;
  }

  const u = session?.user;
  return (
    <AppShell
      basePath={`/projects/${projectId}`}
      project={{ id: project.id, name: project.name }}
      projects={projects.map((p) => ({ id: p.id, name: p.name }))}
      user={u ? { name: u.name ?? null, email: u.email ?? null, image: u.image ?? null } : null}
    >
      {children}
    </AppShell>
  );
}
