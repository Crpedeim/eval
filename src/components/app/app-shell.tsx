"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  BookOpenText, Check, ChevronsUpDown, KeyRound, LayoutDashboard, ListTree, Plus, ShieldCheck,
} from "lucide-react";
import {
  Sidebar, SidebarContent, SidebarFooter, SidebarGroup, SidebarGroupContent, SidebarGroupLabel, SidebarHeader,
  SidebarInset, SidebarMenu, SidebarMenuButton, SidebarMenuItem, SidebarProvider, SidebarRail, SidebarTrigger,
} from "@/components/ui/sidebar";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Separator } from "@/components/ui/separator";
import { Button } from "@/components/ui/button";
import { Brand } from "./brand";
import { GithubIcon } from "./github-icon";
import { ThemeToggle } from "./theme-toggle";
import { UserMenu, type SessionUser } from "./user-menu";

export type ShellProject = { id: string; name: string };

type Props = {
  /** URL prefix of this project's pages: /projects/<id> or /demo. */
  basePath: string;
  project: ShellProject;
  /** Other projects for the switcher (signed-in app only). */
  projects?: ShellProject[];
  user?: SessionUser | null;
  demo?: boolean;
  children: React.ReactNode;
};

const NAV = [
  { href: "", label: "Overview", icon: LayoutDashboard },
  { href: "/traces", label: "Traces", icon: ListTree },
  { href: "/evaluations", label: "Evaluations", icon: ShieldCheck },
  { href: "/rag", label: "RAG", icon: BookOpenText },
  { href: "/keys", label: "API keys", icon: KeyRound, appOnly: true },
];

export function AppShell({ basePath, project, projects = [], user, demo = false, children }: Props) {
  const pathname = usePathname();
  const isActive = (href: string) =>
    href === "" ? pathname === basePath : pathname === basePath + href || pathname.startsWith(`${basePath}${href}/`);

  return (
    <SidebarProvider>
      <Sidebar collapsible="icon" variant="inset">
        <SidebarHeader>
          <div className="flex items-center gap-2 px-1 py-1.5 group-data-[collapsible=icon]:justify-center">
            <Brand href={demo ? "/" : "/projects"} className="group-data-[collapsible=icon]:hidden" />
            <Brand href={demo ? "/" : "/projects"} compact className="hidden group-data-[collapsible=icon]:flex" />
          </div>
          <SidebarMenu>
            <SidebarMenuItem>
              {demo ? (
                <SidebarMenuButton size="lg" className="cursor-default" tooltip={project.name}>
                  <ProjectMark name={project.name} />
                  <ProjectLabel name={project.name} sub="Public demo · read-only" />
                </SidebarMenuButton>
              ) : (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <SidebarMenuButton size="lg" tooltip={project.name}>
                      <ProjectMark name={project.name} />
                      <ProjectLabel name={project.name} sub="Project" />
                      <ChevronsUpDown className="ml-auto" />
                    </SidebarMenuButton>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent className="w-64" align="start">
                    <DropdownMenuLabel className="text-xs text-muted-foreground">Projects</DropdownMenuLabel>
                    {projects.map((p) => (
                      <DropdownMenuItem key={p.id} asChild>
                        <Link href={`/projects/${p.id}`}>
                          <ProjectMark name={p.name} small />
                          <span className="truncate">{p.name}</span>
                          {p.id === project.id && <Check className="ml-auto" />}
                        </Link>
                      </DropdownMenuItem>
                    ))}
                    <DropdownMenuSeparator />
                    <DropdownMenuItem asChild>
                      <Link href="/projects?new=1"><Plus /> New project</Link>
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarHeader>

        <SidebarContent>
          <SidebarGroup>
            <SidebarGroupLabel>{demo ? "Demo project" : "Project"}</SidebarGroupLabel>
            <SidebarGroupContent>
              <SidebarMenu>
                {NAV.filter((n) => !(demo && n.appOnly)).map((n) => (
                  <SidebarMenuItem key={n.label}>
                    <SidebarMenuButton asChild isActive={isActive(n.href)} tooltip={n.label}>
                      <Link href={basePath + n.href}><n.icon /> <span>{n.label}</span></Link>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                ))}
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>
        </SidebarContent>

        <SidebarFooter>
          {demo && (
            <div className="rounded-lg border bg-card p-3 text-xs group-data-[collapsible=icon]:hidden">
              <p className="font-medium">Like what you see?</p>
              <p className="mt-1 text-muted-foreground">Sign in to create a project and send your own traces.</p>
              <Button asChild size="sm" className="mt-2 w-full">
                <Link href="/login" prefetch={false}><GithubIcon /> Sign in with GitHub</Link>
              </Button>
            </div>
          )}
        </SidebarFooter>
        <SidebarRail />
      </Sidebar>

      <SidebarInset className="min-w-0">
        <header className="sticky top-0 z-10 flex h-14 shrink-0 items-center gap-2 border-b bg-background/80 px-4 backdrop-blur">
          <SidebarTrigger className="-ml-1" />
          <Separator orientation="vertical" className="mr-1 data-[orientation=vertical]:h-4" />
          <span className="truncate text-sm text-muted-foreground">{project.name}</span>
          <div className="ml-auto flex items-center gap-1">
            {demo && (
              <span className="mr-1 hidden rounded-full border px-2.5 py-0.5 text-xs text-muted-foreground sm:inline">
                Demo · read-only
              </span>
            )}
            <ThemeToggle />
            {user ? (
              <UserMenu user={user} />
            ) : (
              <Button asChild size="sm" variant="outline">
                <Link href="/login" prefetch={false}><GithubIcon /> Sign in</Link>
              </Button>
            )}
          </div>
        </header>
        <div className="min-w-0 flex-1 p-4 md:p-6">{children}</div>
      </SidebarInset>
    </SidebarProvider>
  );
}

function ProjectMark({ name, small = false }: { name: string; small?: boolean }) {
  return (
    <span className={`flex shrink-0 items-center justify-center rounded-md bg-sidebar-primary/15 font-semibold text-sidebar-primary ${small ? "size-5 text-[10px]" : "size-8 text-xs"}`}>
      {name.slice(0, 2).toUpperCase()}
    </span>
  );
}

function ProjectLabel({ name, sub }: { name: string; sub: string }) {
  return (
    <span className="grid flex-1 text-left leading-tight">
      <span className="truncate text-sm font-medium">{name}</span>
      <span className="truncate text-xs text-muted-foreground">{sub}</span>
    </span>
  );
}
