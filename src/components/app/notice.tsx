import { CircleAlert, CircleCheck } from "lucide-react";
import { cn } from "@/lib/utils";

/** One-line banner for results passed back in the URL by a server action redirect. */
export function Notice({ kind, children }: { kind: "error" | "success"; children: React.ReactNode }) {
  const Icon = kind === "error" ? CircleAlert : CircleCheck;
  return (
    <div role={kind === "error" ? "alert" : "status"}
         className={cn("mb-4 flex items-start gap-2 rounded-lg border px-3 py-2.5 text-sm",
           kind === "error" ? "border-destructive/30 bg-destructive/10 text-destructive" : "border-success/30 bg-success/10 text-success")}>
      <Icon className="mt-0.5 size-4 shrink-0" />
      <span>{children}</span>
    </div>
  );
}
