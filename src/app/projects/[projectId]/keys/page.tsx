import { headers } from "next/headers";
import { BookOpen, KeyRound } from "lucide-react";
import { loadForPage } from "@/lib/page-auth";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { EmptyState, PageHeader } from "@/components/app/primitives";
import { fmtAgo, fmtDateTime } from "@/lib/format";
import { createKeyAction } from "./actions";
import { KeyForm } from "./key-form";

export const metadata = { title: "API keys" };

export default async function KeysPage({ params }: PageProps<"/projects/[projectId]/keys">) {
  const { projectId } = await params;
  const keys = await loadForPage(`/projects/${projectId}/keys`, (s) => s.apiKeys(projectId));
  const h = await headers();
  const origin = `${h.get("x-forwarded-proto") ?? "https"}://${h.get("x-forwarded-host") ?? h.get("host")}`;
  const endpoint = `${origin}/api/v1/traces`;

  return (
    <>
      <PageHeader
        title="API keys"
        description="Keys authenticate the ingestion API for this project. Send them as Authorization: Bearer <key>."
        actions={
          <Button asChild variant="outline">
            <a href="https://github.com/Crpedeim/eval/blob/main/docs/TRACING_API.md" target="_blank" rel="noreferrer"><BookOpen /> Tracing API docs</a>
          </Button>
        }
      />

      <Card className="mb-4">
        <CardHeader>
          <CardTitle>Create a key</CardTitle>
          <CardDescription>Traces go to <code className="font-mono">{endpoint}</code></CardDescription>
        </CardHeader>
        <CardContent><KeyForm action={createKeyAction.bind(null, projectId)} endpoint={endpoint} /></CardContent>
      </Card>

      {keys.length === 0 ? (
        <EmptyState icon={KeyRound} title="No keys yet">Create one above to start sending traces.</EmptyState>
      ) : (
        <Card className="gap-0 overflow-hidden py-0">
          <Table>
            <TableHeader>
              <TableRow className="bg-muted/40 hover:bg-muted/40">
                <TableHead className="pl-4">Key</TableHead><TableHead>Name</TableHead>
                <TableHead>Created</TableHead><TableHead className="pr-4">Last used</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {keys.map((k) => (
                <TableRow key={k.id}>
                  <TableCell className="pl-4 font-mono text-sm">{k.prefix}<span className="text-muted-foreground">••••••••</span></TableCell>
                  <TableCell>{k.name ?? <span className="text-muted-foreground">unnamed</span>}</TableCell>
                  <TableCell className="text-sm text-muted-foreground">{fmtDateTime(k.createdAt)}</TableCell>
                  <TableCell className="pr-4 text-sm text-muted-foreground">{k.lastUsedAt ? fmtAgo(k.lastUsedAt) : "never"}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      )}
    </>
  );
}
