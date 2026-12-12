"use client";

import { useFormStatus } from "react-dom";
import { FlaskConical, MessageSquareText, Upload } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";

type Action = (formData: FormData) => void | Promise<void>;

function Submit({ children, pendingText }: { children: React.ReactNode; pendingText: string }) {
  const { pending } = useFormStatus();
  return <Button type="submit" disabled={pending}>{pending ? pendingText : children}</Button>;
}

const selectClass =
  "h-8 w-full rounded-lg border border-input bg-transparent px-2.5 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 dark:bg-input/30";

export function UploadDialog({ action }: { action: Action }) {
  return (
    <Dialog>
      <DialogTrigger asChild><Button variant="outline"><Upload /> Upload</Button></DialogTrigger>
      <DialogContent className="sm:max-w-md">
        <form action={action} className="grid gap-4">
          <DialogHeader>
            <DialogTitle>Upload a document</DialogTitle>
            <DialogDescription>Markdown, text, CSV or PDF up to 5 MB. The worker chunks and embeds it in the background.</DialogDescription>
          </DialogHeader>
          <Input type="file" name="file" accept=".md,.markdown,.txt,.csv,.pdf" required />
          <DialogFooter><Submit pendingText="Uploading…">Upload</Submit></DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function AskDialog({ action }: { action: Action }) {
  return (
    <Dialog>
      <DialogTrigger asChild><Button variant="outline"><MessageSquareText /> Ask</Button></DialogTrigger>
      <DialogContent className="sm:max-w-lg">
        <form action={action} className="grid gap-4">
          <DialogHeader>
            <DialogTitle>Ask your documents</DialogTitle>
            <DialogDescription>Retrieves the top-k chunks, answers with numbered citations and records the answer as a traced, judged request.</DialogDescription>
          </DialogHeader>
          <Textarea name="question" required maxLength={2000} rows={3} placeholder="e.g. Why does the worker use batchSize 1?" />
          <div className="grid w-28 gap-1.5">
            <Label htmlFor="ask-k">Top-k</Label>
            <Input id="ask-k" name="k" type="number" min={1} max={20} defaultValue={5} />
          </div>
          <DialogFooter><Submit pendingText="Answering…">Ask</Submit></DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function RunEvalDialog({
  action, datasets, defaultRetrieval,
}: {
  action: Action;
  datasets: { name: string; questions: number }[];
  defaultRetrieval: string;
}) {
  return (
    <Dialog>
      <DialogTrigger asChild><Button><FlaskConical /> Run evaluation</Button></DialogTrigger>
      <DialogContent className="sm:max-w-lg">
        <form action={action} className="grid gap-4">
          <DialogHeader>
            <DialogTitle>Run an evaluation</DialogTitle>
            <DialogDescription>
              Every question is answered through the live pipeline by the worker, then judged for faithfulness and relevance.
              The project must already hold the documents the dataset was written against.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-1.5">
            <Label htmlFor="ds">Dataset</Label>
            <select id="ds" name="dataset" className={selectClass} defaultValue={datasets[0]?.name}>
              {datasets.map((d) => <option key={d.name} value={d.name}>{d.name} ({d.questions} questions)</option>)}
            </select>
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="dsfile">…or upload a dataset (JSON, max 500 questions)</Label>
            <Input id="dsfile" type="file" name="file" accept=".json,application/json" />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div className="grid gap-1.5">
              <Label htmlFor="evk">Top-k</Label>
              <Input id="evk" name="k" type="number" min={1} max={20} defaultValue={5} />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="retr">Retrieval</Label>
              <select id="retr" name="retrieval" className={selectClass} defaultValue={defaultRetrieval}>
                <option value="vector">vector</option>
                <option value="hybrid">hybrid</option>
              </select>
            </div>
          </div>
          <DialogFooter><Submit pendingText="Starting…">Start run</Submit></DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
