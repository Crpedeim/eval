"use client";

import { useActionState } from "react";
import { KeyRound, TriangleAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { CopyButton } from "@/components/app/copy-button";
import type { KeyState } from "./actions";

export function KeyForm({ action, endpoint }: { action: (prev: KeyState, formData: FormData) => Promise<KeyState>; endpoint: string }) {
  const [state, formAction, pending] = useActionState(action, {});
  const curl = state.key
    ? `curl -X POST ${endpoint} \\\n  -H "Authorization: Bearer ${state.key}" \\\n  -H "Content-Type: application/json" \\\n  -d '{"name":"hello","input":"Say hi","output":"Hi!","model":"gemini-3.8-flash","promptTokens":3,"completionTokens":2}'`
    : null;
  return (
    <div className="space-y-4">
      <form action={formAction} className="flex flex-col gap-2 sm:flex-row">
        <Input name="name" placeholder="Key name, e.g. production" maxLength={100} className="sm:max-w-xs" />
        <Button type="submit" disabled={pending}><KeyRound /> {pending ? "Creating…" : "Create API key"}</Button>
      </form>
      {state.key && curl && (
        <div className="space-y-3 rounded-lg border border-warning/40 bg-warning/10 p-4">
          <p className="flex items-center gap-2 text-sm font-medium">
            <TriangleAlert className="size-4 text-warning" /> Copy this key now. Only its hash is stored; it can&apos;t be shown again.
          </p>
          <div className="flex items-center gap-2 rounded-md border bg-background px-3 py-2">
            <code className="flex-1 truncate font-mono text-sm">{state.key}</code>
            <CopyButton value={state.key} label="Copy API key" />
          </div>
          <div>
            <div className="mb-1 flex items-center justify-between text-xs text-muted-foreground">
              <span>Send a first trace</span><CopyButton value={curl} label="Copy curl command" />
            </div>
            <pre className="overflow-x-auto rounded-md bg-background p-3 font-mono text-xs">{curl}</pre>
          </div>
        </div>
      )}
      {state.error && <p className="text-sm text-destructive">{state.error}</p>}
    </div>
  );
}
