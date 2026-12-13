"use client";

import { useMemo, useState, useTransition } from "react";
import { toast } from "sonner";
import {
  BookOpenCheck, FlaskConical, ListChecks, Loader2, MoreHorizontal, Pause, Pencil, Play, Plus, Scale, Trash2,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger,
} from "@/components/ui/dialog";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { TEMPLATES, type EvaluatorTemplate, type TemplateKind } from "@/lib/evaluators/templates";
import type { TestOutcome } from "@/lib/evaluator-admin";
import { fmtAgo, fmtInt, fmtMs, fmtScore, fmtUsd } from "@/lib/format";
import { cn } from "@/lib/utils";
import {
  deleteEvaluatorAction, saveEvaluatorAction, setEvaluatorActiveAction, testEvaluatorAction,
  type EvaluatorPayload,
} from "@/app/projects/[projectId]/evaluations/actions";

export type JudgeModelInfo = { choice: "flash" | "pro"; id: string; input: number | null; output: number | null };
export type TestTrace = { id: string; name: string; createdAt: string; preview: string; hasPassages: boolean };
export type ExistingEvaluator = {
  id: string;
  name: string;
  type: string;
  active: boolean;
  traceName: string | null;
  config: Record<string, unknown>;
};
export type ManageContext = {
  projectId: string;
  models: JudgeModelInfo[];
  traces: TestTrace[];
};

const RULES: { value: string; label: string }[] = [
  { value: "non_empty", label: "Not empty" },
  { value: "max_length", label: "Max length" },
  { value: "contains", label: "Contains text" },
  { value: "regex", label: "Matches regex" },
  { value: "json_valid", label: "Valid JSON" },
  { value: "citations_valid", label: "Citations valid (RAG)" },
];

const KINDS: { value: TemplateKind; label: string; icon: typeof Scale; blurb: string }[] = [
  { value: "judge", label: "LLM judge", icon: Scale, blurb: "A model scores each trace's output against your rubric." },
  { value: "rag", label: "RAG", icon: BookOpenCheck, blurb: "Judges answers against the passages your app retrieved. Runs only on traces that carry them." },
  { value: "assertion", label: "Assertion", icon: ListChecks, blurb: "Free, deterministic checks on the output." },
];

type Form = {
  kind: TemplateKind;
  templateId: string;
  name: string;
  rubric: string;
  threshold: string;
  model: "flash" | "pro";
  inputs: "io" | "rag";
  mode: "rubric" | "context_relevance";
  rule: string;
  value: string;
  limit: string;
  scope: "all" | "named";
  traceName: string;
};

function formFromTemplate(t: EvaluatorTemplate, keep?: Partial<Form>): Form {
  const c = t.config as Record<string, unknown>;
  return {
    kind: t.kind,
    templateId: t.id,
    name: t.name,
    rubric: String(c.rubric ?? ""),
    threshold: String(c.threshold ?? 0.7),
    model: (c.model as Form["model"]) ?? "flash",
    inputs: (c.inputs as Form["inputs"]) ?? "io",
    mode: (c.mode as Form["mode"]) ?? "rubric",
    rule: String(c.rule ?? "non_empty"),
    value: String(c.value ?? ""),
    limit: c.limit != null ? String(c.limit) : "",
    scope: keep?.scope ?? "all",
    traceName: keep?.traceName ?? "",
  };
}

function formFromExisting(e: ExistingEvaluator): Form {
  const c = e.config;
  const isRag = e.type === "llm_judge" ? c.inputs === "rag" || c.mode === "context_relevance" : c.rule === "citations_valid";
  return {
    kind: e.type === "assertion" && !isRag ? "assertion" : isRag ? "rag" : "judge",
    templateId: String(c.template ?? ""),
    name: e.name,
    rubric: String(c.rubric ?? ""),
    threshold: String(c.threshold ?? 0.7),
    model: (c.model as Form["model"]) ?? "flash",
    inputs: (c.inputs as Form["inputs"]) ?? "io",
    mode: (c.mode as Form["mode"]) ?? "rubric",
    rule: String(c.rule ?? "non_empty"),
    value: String(c.value ?? ""),
    limit: c.limit != null ? String(c.limit) : "",
    scope: e.traceName ? "named" : "all",
    traceName: e.traceName ?? "",
  };
}

const isJudge = (f: Form) => f.kind === "judge" || (f.kind === "rag" && f.rule !== "citations_valid" && f.templateId !== "rag-citations");

function payloadOf(f: Form): EvaluatorPayload {
  const traceName = f.scope === "named" ? f.traceName.trim() || null : null;
  if (isJudge(f)) {
    return {
      name: f.name, type: "llm_judge", traceName,
      config: {
        rubric: f.rubric, threshold: Number(f.threshold), model: f.model,
        inputs: f.kind === "rag" ? "rag" : f.inputs, mode: f.kind === "rag" ? f.mode : "rubric",
        ...(f.templateId && { template: f.templateId }),
      },
    };
  }
  const rule = f.kind === "rag" ? "citations_valid" : f.rule;
  return {
    name: f.name, type: "assertion", traceName,
    config: {
      rule,
      ...((rule === "contains" || rule === "regex") && { value: f.value }),
      ...(rule === "max_length" && { limit: Number(f.limit) }),
    },
  };
}

const perM = (v: number) => `$${v.toFixed(2)}`;

function TestResult({ r }: { r: TestOutcome }) {
  if (r.kind === "error") return <p className="rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm text-destructive">{r.message}</p>;
  if (r.kind === "skipped") return <p className="rounded-md border bg-muted/40 p-3 text-sm text-muted-foreground">{r.reason}</p>;
  return (
    <div className="space-y-2 rounded-md border p-3">
      <div className="flex items-center gap-2">
        <Badge variant={r.passed ? "success" : "destructive"}>{r.passed ? "pass" : "fail"}</Badge>
        <span className="text-lg font-semibold tabular-nums">{fmtScore(r.score)}</span>
      </div>
      <p className="max-h-40 overflow-y-auto whitespace-pre-line text-sm text-muted-foreground">{r.reasoning}</p>
      {r.model && (
        <div className="flex flex-wrap gap-x-3 gap-y-1 border-t pt-2 text-[11px] text-muted-foreground">
          <span className="font-mono">{r.model}</span>
          <span>{fmtInt(r.tokens)} tokens</span>
          <span>{fmtMs(r.latencyMs)}</span>
          <span>{fmtUsd(r.costUsd)}</span>
        </div>
      )}
    </div>
  );
}

/** Create (no `existing`) or edit an evaluator; includes a one-off test run on a recent trace. */
export function EvaluatorDialog({
  manage, existing, open, onOpenChange, trigger,
}: {
  manage: ManageContext;
  existing?: ExistingEvaluator;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  trigger?: React.ReactNode;
}) {
  const initial = () => (existing ? formFromExisting(existing) : formFromTemplate(TEMPLATES[0]));
  const [f, setF] = useState<Form>(initial);
  const [backfill, setBackfill] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [testTraceId, setTestTraceId] = useState<string>("");
  const [test, setTest] = useState<TestOutcome | null>(null);
  const [saving, startSave] = useTransition();
  const [testing, startTest] = useTransition();
  const [innerOpen, setInnerOpen] = useState(false);
  const isOpen = open ?? innerOpen;

  const setOpen = (o: boolean) => {
    if (o) { setF(initial()); setError(null); setTest(null); setTestTraceId(""); }
    (onOpenChange ?? setInnerOpen)(o);
  };
  const set = <K extends keyof Form>(k: K, v: Form[K]) => setF((p) => ({ ...p, [k]: v }));

  const templates = TEMPLATES.filter((t) => t.kind === f.kind);
  const judge = isJudge(f);
  const ragKind = f.kind === "rag";
  const traceChoices = useMemo(
    () => [...manage.traces].sort((a, b) => (ragKind ? Number(b.hasPassages) - Number(a.hasPassages) : 0)),
    [manage.traces, ragKind]
  );
  const chosenTrace = testTraceId || traceChoices[0]?.id || "";

  const save = () => startSave(async () => {
    setError(null);
    const r = await saveEvaluatorAction(manage.projectId, existing?.id ?? null, payloadOf(f), !existing && backfill);
    if (r.ok) { toast.success(r.message); setOpen(false); } else setError(r.error);
  });
  const runTest = () => startTest(async () => {
    setTest(null);
    setTest(await testEvaluatorAction(manage.projectId, payloadOf(f), chosenTrace));
  });

  return (
    <Dialog open={isOpen} onOpenChange={setOpen}>
      {trigger !== null && (
        <DialogTrigger asChild>{trigger ?? <Button><Plus /> New evaluator</Button>}</DialogTrigger>
      )}
      <DialogContent className="max-h-[92vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{existing ? `Edit ${existing.name}` : "New evaluator"}</DialogTitle>
          <DialogDescription>
            {existing ? "Changes apply to runs from now on; settled results keep their verdict." : KINDS.find((k) => k.value === f.kind)!.blurb}
          </DialogDescription>
        </DialogHeader>

        {!existing && (
          <Tabs value={f.kind} onValueChange={(v) => { const t = TEMPLATES.find((x) => x.kind === v)!; setF((p) => formFromTemplate(t, p)); setTest(null); }}>
            <TabsList className="w-full">
              {KINDS.map((k) => <TabsTrigger key={k.value} value={k.value}><k.icon /> {k.label}</TabsTrigger>)}
            </TabsList>
          </Tabs>
        )}

        {!existing && (
          <div className="grid gap-2 sm:grid-cols-2">
            {templates.map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => { setF((p) => formFromTemplate(t, p)); setTest(null); }}
                className={cn(
                  "rounded-lg border p-3 text-left transition-colors hover:bg-muted/60",
                  f.templateId === t.id && "border-primary bg-primary/5 ring-1 ring-primary/40"
                )}
              >
                <div className="text-sm font-medium">{t.label}</div>
                <div className="mt-0.5 text-xs text-muted-foreground">{t.description}</div>
              </button>
            ))}
          </div>
        )}

        <div className="grid gap-4">
          <div className="grid gap-1.5">
            <Label htmlFor="ev-name">Name</Label>
            <Input id="ev-name" value={f.name} maxLength={64} onChange={(e) => set("name", e.target.value)} placeholder="e.g. refund-policy-accuracy" />
          </div>

          {judge && (
            <>
              <div className="grid gap-1.5">
                <Label htmlFor="ev-rubric">{f.mode === "context_relevance" ? "Relevance criteria" : "Rubric"}</Label>
                <Textarea
                  id="ev-rubric" rows={5} maxLength={4000} value={f.rubric}
                  onChange={(e) => set("rubric", e.target.value)}
                  placeholder="Describe what a 1.0 looks like, what lowers the score, and what to ignore."
                />
                <p className="text-xs text-muted-foreground">
                  {ragKind
                    ? f.mode === "context_relevance"
                      ? "The judge sees the question and each numbered passage, and returns a verdict per passage. Score = share of relevant passages."
                      : "The judge sees the question, the numbered retrieved passages, and the answer."
                    : "The judge sees the trace's input and output, plus metadata.reference when the trace has one."}
                </p>
              </div>
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="grid gap-1.5">
                  <Label htmlFor="ev-threshold">Pass threshold (0–1)</Label>
                  <Input id="ev-threshold" type="number" min={0} max={1} step={0.05} value={f.threshold} onChange={(e) => set("threshold", e.target.value)} />
                </div>
                <div className="grid gap-1.5">
                  <Label>Judge model</Label>
                  <Select value={f.model} onValueChange={(v) => set("model", v as Form["model"])}>
                    <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      {manage.models.map((m) => (
                        <SelectItem key={m.choice} value={m.choice}>
                          {m.choice === "flash" ? "Flash" : "Pro"} · <span className="font-mono text-xs">{m.id}</span>
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  {(() => {
                    const m = manage.models.find((x) => x.choice === f.model);
                    return m && m.input != null && m.output != null && <p className="text-xs text-muted-foreground">{perM(m.input)} in / {perM(m.output)} out per 1M tokens</p>;
                  })()}
                </div>
              </div>
            </>
          )}

          {f.kind === "assertion" && (
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="grid gap-1.5">
                <Label>Rule</Label>
                <Select value={f.rule} onValueChange={(v) => set("rule", v)} disabled={Boolean(existing)}>
                  <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
                  <SelectContent>{RULES.map((r) => <SelectItem key={r.value} value={r.value}>{r.label}</SelectItem>)}</SelectContent>
                </Select>
              </div>
              {(f.rule === "contains" || f.rule === "regex") && (
                <div className="grid gap-1.5">
                  <Label htmlFor="ev-value">{f.rule === "regex" ? "Pattern" : "Text"}</Label>
                  <Input id="ev-value" value={f.value} maxLength={200} onChange={(e) => set("value", e.target.value)} className={f.rule === "regex" ? "font-mono" : undefined} placeholder={f.rule === "regex" ? "^TICKET-\\d+" : "refund"} />
                </div>
              )}
              {f.rule === "max_length" && (
                <div className="grid gap-1.5">
                  <Label htmlFor="ev-limit">Max characters</Label>
                  <Input id="ev-limit" type="number" min={1} value={f.limit} onChange={(e) => set("limit", e.target.value)} />
                </div>
              )}
            </div>
          )}

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="grid gap-1.5">
              <Label>Runs on</Label>
              <Select value={f.scope} onValueChange={(v) => set("scope", v as Form["scope"])}>
                <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">{ragKind ? "Every trace with retrieved passages" : "Every trace"}</SelectItem>
                  <SelectItem value="named">Only traces with a given name</SelectItem>
                </SelectContent>
              </Select>
            </div>
            {f.scope === "named" && (
              <div className="grid gap-1.5">
                <Label htmlFor="ev-trace-name">Trace name</Label>
                <Input id="ev-trace-name" value={f.traceName} maxLength={200} onChange={(e) => set("traceName", e.target.value)} className="font-mono" placeholder="support.reply" />
              </div>
            )}
          </div>
        </div>

        <div className="space-y-3 rounded-lg border bg-muted/30 p-3">
          <div className="flex flex-wrap items-end gap-2">
            <div className="grid min-w-0 flex-1 gap-1.5">
              <Label className="flex items-center gap-1.5"><FlaskConical className="size-3.5" /> Try it on a recent trace</Label>
              {traceChoices.length === 0 ? (
                <p className="text-xs text-muted-foreground">This project has no traces yet. Send one, then test here.</p>
              ) : (
                <Select value={chosenTrace} onValueChange={(v) => { setTestTraceId(v); setTest(null); }}>
                  <SelectTrigger className="w-full min-w-0"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {traceChoices.map((t) => (
                      <SelectItem key={t.id} value={t.id}>
                        <span className="font-mono text-xs">{t.name}</span>
                        <span className="text-muted-foreground">· {fmtAgo(t.createdAt)}</span>
                        {t.hasPassages && <Badge variant="secondary" className="ml-1">passages</Badge>}
                        {t.preview && <span className="max-w-56 truncate text-xs text-muted-foreground">“{t.preview}”</span>}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
            </div>
            <Button type="button" variant="outline" onClick={runTest} disabled={testing || !chosenTrace}>
              {testing ? <Loader2 className="animate-spin" /> : <Play />} Run test
            </Button>
          </div>
          {judge && <p className="text-[11px] text-muted-foreground">A test calls the judge once and counts toward today&apos;s judge limit. Nothing is saved.</p>}
          {test && <TestResult r={test} />}
        </div>

        {!existing && (
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" className="mt-0.5 size-4 accent-primary" checked={backfill} onChange={(e) => setBackfill(e.target.checked)} />
            <span>
              Also evaluate up to 50 recent matching traces
              <span className="block text-xs text-muted-foreground">Otherwise it only runs on traces sent from now on.{judge && " Judge runs count toward today's limit."}</span>
            </span>
          </label>
        )}

        {error && <p className="rounded-md border border-destructive/40 bg-destructive/5 p-2 text-sm text-destructive" role="alert">{error}</p>}

        <DialogFooter>
          <Button type="button" variant="ghost" onClick={() => setOpen(false)}>Cancel</Button>
          <Button type="button" onClick={save} disabled={saving}>
            {saving && <Loader2 className="animate-spin" />}{existing ? "Save changes" : "Create evaluator"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** The ⋯ menu on an evaluator card: edit, pause / resume, delete (with confirmation). */
export function EvaluatorMenu({ manage, evaluator }: { manage: ManageContext; evaluator: ExistingEvaluator }) {
  const [editing, setEditing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [pending, start] = useTransition();

  const toggle = () => start(async () => {
    const r = await setEvaluatorActiveAction(manage.projectId, evaluator.id, !evaluator.active);
    if (r.ok) toast.success(r.message); else toast.error(r.error);
  });
  const remove = () => start(async () => {
    const r = await deleteEvaluatorAction(manage.projectId, evaluator.id);
    if (r.ok) { toast.success(r.message); setConfirming(false); } else toast.error(r.error);
  });

  return (
    <>
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon" className="size-8 shrink-0" aria-label={`Actions for ${evaluator.name}`} disabled={pending}>
            {pending ? <Loader2 className="animate-spin" /> : <MoreHorizontal />}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onSelect={() => setEditing(true)}><Pencil /> Edit</DropdownMenuItem>
          <DropdownMenuItem onSelect={toggle}>{evaluator.active ? <><Pause /> Pause</> : <><Play /> Resume</>}</DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="destructive" onSelect={() => setConfirming(true)}><Trash2 /> Delete</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <EvaluatorDialog manage={manage} existing={evaluator} open={editing} onOpenChange={setEditing} trigger={null} />

      <Dialog open={confirming} onOpenChange={setConfirming}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Delete {evaluator.name}?</DialogTitle>
            <DialogDescription>
              This deletes the evaluator and all of its results, and can&apos;t be undone. To stop it running but keep its history, pause it instead.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setConfirming(false)}>Cancel</Button>
            <Button variant="destructive" onClick={remove} disabled={pending}>{pending && <Loader2 className="animate-spin" />}Delete</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
