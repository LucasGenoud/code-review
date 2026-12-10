"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { BookOpen, ClipboardPaste, FileUp, FolderGit2, ListChecks, Loader2, Pencil, Search, Sparkles } from "lucide-react";
import { toast } from "sonner";
import { cn } from "cn";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Progress } from "@/components/ui/progress";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { Markdown } from "@/components/chat/markdown";
import { GuideBadge } from "@/components/guide-badge";
import { ConfirmButton } from "@/components/projects/confirm-button";
import { timeAgo } from "@/components/projects/review-status";
import { DOC_ACCEPT, DOC_FORMAT_LABELS, DocRole, DocSource, KnowledgeJob, passageLabel, RulesJobPhase } from "@/lib/knowledge";
import {
  addPastedDocument,
  documentDetail,
  embedKnowledge,
  generateKnowledgeRules,
  importRepoDocuments,
  knowledgeRulesStatus,
  knowledgeStatus,
  removeDocument,
  renameDocument,
  searchKnowledge,
  setDocumentRole,
  type DocumentView,
  type KnowledgeStatus,
  type PassageView,
  type RulesJobStatus,
} from "@/app/knowledge/actions";

// The Knowledge page:
//
//   ┌ Add: drop files · Paste · Import from repo ──┬ Review rules ─────────┐
//   │                                              │ [Generate from all]   │
//   ├ 42 passages · 42 embedded ───────────────────┴───────────────────────┤
//   ├ Documents ──────────────┬ Preview: passages with headings ──────────┤
//   │ Payments spec  PDF · 12 │ [K12] Refunds                              │
//   ├ Search ─────────────────┴────────────────────────────────────────────┤
//   │ [ query ]  → passages the Assistant would get                        │
//   └──────────────────────────────────────────────────────────────────────┘

const POLL_MS = 1_000;
const KIB = 1024;
const MIB = KIB * KIB;
const DEFAULT_GLOBS = "docs/**/*.md, *.md";
const NO_FINDINGS = new Set<number>();
const RUNNING = new Set([RulesJobPhase.Reading, RulesJobPhase.Consolidating]);

type Props = {
  projectId: number;
  documents: DocumentView[];
  initialStatus: KnowledgeStatus;
  initialRulesJob: RulesJobStatus;
  initialDocId: number | null;
  // Passage to scroll to and highlight in the document's preview.
  initialPassageId: number | null;
};

export function KnowledgeView({ projectId, documents, initialStatus, initialRulesJob, initialDocId, initialPassageId }: Props) {
  const [selected, setSelected] = useState<number | null>(initialDocId ?? documents[0]?.id ?? null);
  const [focused, setFocused] = useState<number | null>(initialPassageId);
  // The first document after the selected one was deleted, or the first upload.
  const current = documents.find((d) => d.id === selected) ?? documents[0] ?? null;

  return (
    <div className="flex flex-col gap-6">
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_20rem]">
        <AddCard projectId={projectId} />
        <RulesCard projectId={projectId} documents={documents} initial={initialRulesJob} />
      </div>

      <StatusLine projectId={projectId} initial={initialStatus} documents={documents} />

      {documents.length === 0 ? (
        <EmptyState />
      ) : (
        <div className="grid gap-6 lg:grid-cols-[20rem_minmax(0,1fr)]">
          <DocumentList documents={documents} selected={current?.id ?? null} onSelect={setSelected} />
          {current && (
            <DocumentPreview key={current.id} projectId={projectId} document={current} focused={focused} onRemoved={() => setSelected(null)} />
          )}
        </div>
      )}

      {documents.length > 0 && (
        <SearchCard
          projectId={projectId}
          onOpen={(hit) => {
            setSelected(hit.documentId);
            setFocused(hit.id);
          }}
        />
      )}
    </div>
  );
}

function EmptyState() {
  return (
    <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed px-6 py-12 text-center text-sm text-muted-foreground">
      <BookOpen className="size-6" aria-hidden />
      <p className="max-w-md">
        No documents yet. Add specs, ADRs, API contracts, style guides or policies: Markdown, text, HTML, PDF, Word, CSV, JSON, YAML or code.
      </p>
    </div>
  );
}

// --- adding documents --------------------------------------------------------

function AddCard({ projectId }: { projectId: number }) {
  const router = useRouter();
  const [uploading, setUploading] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [pasting, setPasting] = useState(false);
  const [globs, setGlobs] = useState(DEFAULT_GLOBS);
  const [importing, startImport] = useTransition();
  const fileRef = useRef<HTMLInputElement>(null);

  async function upload(files: File[]) {
    if (files.length === 0) {
      return;
    }

    setUploading(true);
    const form = new FormData();
    files.forEach((f) => form.append("file", f));
    try {
      const res = await fetch(`/api/projects/${projectId}/knowledge`, { method: "POST", body: form });
      const body = (await res.json()) as { documents?: DocumentView[]; errors?: string[]; error?: string };
      if (body.error) {
        toast.error(body.error);
        return;
      }

      body.errors?.forEach((e) => toast.error(e));
      if (body.documents?.length) {
        toast.success(`Added ${body.documents.map((d) => d.title).join(", ")}`);
      }

      router.refresh();
    } catch {
      toast.error("Upload failed");
    } finally {
      setUploading(false);
    }
  }

  function importRepo() {
    startImport(async () => {
      const result = await importRepoDocuments(projectId, globs);
      if (result.error !== undefined) {
        toast.error(result.error);
        return;
      }

      const { added, updated, unchanged, failed } = result.data;
      toast.success(`Imported: ${added} added, ${updated} updated, ${unchanged} unchanged`);
      if (failed.length > 0) {
        toast.error(`Couldn't read ${failed.join(", ")}`);
      }
    });
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle><h2>Add documents</h2></CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <div
          role="button"
          tabIndex={0}
          onClick={() => fileRef.current?.click()}
          onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && fileRef.current?.click()}
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragging(false);
            void upload([...e.dataTransfer.files]);
          }}
          className={cn(
            "flex cursor-pointer flex-col items-center gap-1 rounded-lg border border-dashed px-4 py-6 text-center text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
            dragging ? "border-primary bg-primary/5" : "hover:bg-muted/50",
          )}
        >
          {uploading ? <Loader2 className="size-5 animate-spin text-muted-foreground" /> : <FileUp className="size-5 text-muted-foreground" />}
          <span>{uploading ? "Parsing…" : "Drop files here, or click to choose"}</span>
          <span className="text-xs text-muted-foreground">Markdown, text, HTML, PDF, Word, CSV, JSON, YAML, code · up to 25 MB each</span>
          <input
            ref={fileRef}
            type="file"
            multiple
            accept={DOC_ACCEPT}
            className="hidden"
            onChange={(e) => {
              void upload([...(e.target.files ?? [])]);
              e.target.value = "";
            }}
          />
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" size="sm" onClick={() => setPasting(true)}>
            <ClipboardPaste />
            Paste text
          </Button>
          <form
            className="flex min-w-64 flex-1 items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              importRepo();
            }}
          >
            <Input value={globs} onChange={(e) => setGlobs(e.target.value)} aria-label="Repository globs" className="h-8 font-mono text-xs" />
            <Button type="submit" variant="outline" size="sm" disabled={importing || !globs.trim()} title="Import tracked files matching the globs; re-import updates changed files">
              {importing ? <Loader2 className="animate-spin" /> : <FolderGit2 />}
              Import from repo
            </Button>
          </form>
        </div>
      </CardContent>

      <PasteDialog projectId={projectId} open={pasting} onClose={() => setPasting(false)} />
    </Card>
  );
}

function PasteDialog({ projectId, open, onClose }: { projectId: number; open: boolean; onClose: () => void }) {
  const [pending, startTransition] = useTransition();

  function save(form: FormData) {
    startTransition(async () => {
      const result = await addPastedDocument(projectId, { title: String(form.get("title") ?? ""), text: String(form.get("text") ?? "") });
      if (result.error !== undefined) {
        toast.error(result.error);
        return;
      }

      toast.success(`Added ${result.data.title}`);
      onClose();
    });
  }

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Paste a document</DialogTitle>
          <DialogDescription>Markdown headings split it into sections.</DialogDescription>
        </DialogHeader>
        <form id="paste-doc" action={save} className="flex flex-col gap-3">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="doc-title">Title</Label>
            <Input id="doc-title" name="title" required maxLength={160} placeholder="e.g. Payments spec" />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="doc-text">Text</Label>
            <Textarea id="doc-text" name="text" required className="min-h-64 font-mono text-xs" placeholder={"# Refunds\n\nRefunds above 500 EUR need a second approver."} />
          </div>
        </form>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" form="paste-doc" disabled={pending}>
            {pending && <Loader2 className="animate-spin" />}
            Add
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// --- status ------------------------------------------------------------------

// Passages and embedding progress; polls while embedding.
// Settings → Knowledge base: embedding model, passage size, ranking.
const SETTINGS_HREF = "/settings#knowledge";

function StatusLine({ projectId, initial, documents }: { projectId: number; initial: KnowledgeStatus; documents: DocumentView[] }) {
  const [status, setStatus] = useState(initial);
  const embedding = status.job === KnowledgeJob.Embedding;
  const passages = documents.reduce((n, d) => n + d.passages, 0);

  // New documents start embedding on the server: pick up their progress.
  useEffect(() => {
    void knowledgeStatus(projectId).then(setStatus);
  }, [projectId, documents]);

  useEffect(() => {
    if (!embedding) {
      return;
    }

    const timer = setInterval(async () => setStatus(await knowledgeStatus(projectId)), POLL_MS);
    return () => clearInterval(timer);
  }, [embedding, projectId]);

  async function embed() {
    const result = await embedKnowledge(projectId);
    if (result.error !== undefined) {
      toast.error(result.error);
      return;
    }

    setStatus(await knowledgeStatus(projectId));
  }

  if (passages === 0) {
    return null;
  }

  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
      <span>
        {documents.length} {documents.length === 1 ? "document" : "documents"} · {passages.toLocaleString()} passages
      </span>
      {!status.semantic && (
        <span>
          · search by words only.{" "}
          <Link href={SETTINGS_HREF} className="text-foreground underline underline-offset-2">
            Set an embedding model
          </Link>{" "}
          to search by meaning too.
        </span>
      )}
      {status.semantic && embedding && (
        <span className="flex items-center gap-2">
          · embedding {status.done.toLocaleString()} / {status.total.toLocaleString()}
          <Progress value={status.total > 0 ? (100 * status.done) / status.total : 0} className="w-24" aria-label="Embedding progress" />
        </span>
      )}
      {status.semantic && !embedding && (
        <span>
          · {status.embedded.toLocaleString()} embedded with{" "}
          <Link href={SETTINGS_HREF} className="font-mono text-foreground underline underline-offset-2" title="Retrieval settings">
            {status.model}
          </Link>
        </span>
      )}
      {status.semantic && !embedding && status.embedded < status.passages && (
        <Button size="xs" variant="outline" onClick={() => void embed()}>
          Embed {(status.passages - status.embedded).toLocaleString()} passages
        </Button>
      )}
      {status.job === KnowledgeJob.Failed && status.error && <span className="text-red-700 dark:text-red-300">· {status.error}</span>}
    </div>
  );
}

// --- documents ---------------------------------------------------------------

type ListProps = { documents: DocumentView[]; selected: number | null; onSelect: (id: number) => void };

function DocumentList({ documents, selected, onSelect }: ListProps) {
  return (
    <nav aria-label="Documents" className="flex flex-col gap-1 self-start rounded-xl border bg-card p-2">
      {documents.map((d) => (
        <button
          key={d.id}
          type="button"
          onClick={() => onSelect(d.id)}
          aria-current={d.id === selected ? "true" : undefined}
          className={cn(
            "flex flex-col rounded-md px-2.5 py-2 text-left outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring/50",
            d.id === selected && "bg-muted",
          )}
        >
          <span className="flex items-center gap-1.5">
            <span className="truncate text-sm font-medium">{d.title}</span>
            {d.role === DocRole.Guide && <GuideBadge />}
          </span>
          <span className="truncate text-[11px] text-muted-foreground">
            {DOC_FORMAT_LABELS[d.format]} · {d.passages} passages · {size(d.bytes)}
            {d.source === DocSource.Repo && ` · ${d.sourcePath}`}
          </span>
        </button>
      ))}
    </nav>
  );
}

// focused: a passage to scroll to and highlight, when it is in this document.
type PreviewProps = { projectId: number; document: DocumentView; focused: number | null; onRemoved: () => void };

// The document's passages as the Assistant sees them, with rename and delete.
function DocumentPreview({ projectId, document: d, focused, onRemoved }: PreviewProps) {
  const [passages, setPassages] = useState<PassageView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);

  useEffect(() => {
    void documentDetail(projectId, d.id).then((result) => {
      if (result.error !== undefined) {
        setError(result.error);
        return;
      }

      setPassages(result.data.passages);
    });
  }, [projectId, d.id, d.updatedAt]);

  // Bring the focused passage into view once the passages are shown.
  useEffect(() => {
    if (focused === null || !passages?.some((p) => p.id === focused)) {
      return;
    }

    document.getElementById(`passage-${focused}`)?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [focused, passages]);

  async function rename(title: string) {
    setEditing(false);
    if (!title.trim() || title.trim() === d.title) {
      return;
    }

    const result = await renameDocument(projectId, d.id, title);
    if (result.error !== undefined) {
      toast.error(result.error);
    }
  }

  async function changeRole(guide: boolean) {
    const result = await setDocumentRole(projectId, d.id, guide ? DocRole.Guide : DocRole.Reference);
    if (result.error !== undefined) {
      toast.error(result.error);
    }
  }

  return (
    <section aria-label={d.title} className="flex min-w-0 flex-col gap-3 rounded-xl border bg-card p-4">
      <header className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          {editing ? (
            <Input
              autoFocus
              defaultValue={d.title}
              aria-label="Document title"
              className="h-8"
              onBlur={(e) => void rename(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.currentTarget.blur();
                }

                if (e.key === "Escape") {
                  setEditing(false);
                }
              }}
            />
          ) : (
            <h2 className="truncate font-semibold">{d.title}</h2>
          )}
          <p className="text-xs text-muted-foreground">
            {DOC_FORMAT_LABELS[d.format]} · {size(d.bytes)} · {d.passages} passages · updated {timeAgo(d.updatedAt)}
            {d.sourcePath && ` · ${d.sourcePath}`}
          </p>
        </div>
        <Label className="shrink-0 gap-1.5 pt-1 text-xs font-normal" title="Plan and Implement follow coding guides when writing code">
          <Switch size="sm" aria-label="Coding guide" checked={d.role === DocRole.Guide} onCheckedChange={(checked) => void changeRole(checked)} />
          Coding guide
        </Label>
        <Button variant="ghost" size="icon-sm" aria-label="Rename document" onClick={() => setEditing(true)}>
          <Pencil />
        </Button>
        <ConfirmButton
          label={`Delete "${d.title}"`}
          title="Delete this document?"
          description="The Assistant stops consulting it. Rules already generated from it stay."
          onConfirm={async () => {
            const result = await removeDocument(projectId, d.id);
            if (result.error === undefined) {
              onRemoved();
            }

            return result;
          }}
        />
      </header>

      {error && <p className="text-sm text-red-700 dark:text-red-300">{error}</p>}
      {!passages && !error && <Loader2 className="size-4 animate-spin text-muted-foreground" />}
      {passages && (
        <ol className="flex max-h-[32rem] flex-col gap-3 overflow-y-auto pr-1">
          {passages.map((p) => (
            <li
              key={p.id}
              id={`passage-${p.id}`}
              className={cn("scroll-mt-4 rounded-lg border bg-muted/30 px-3 py-2 text-sm", p.id === focused && "border-violet-500 ring-2 ring-violet-500/30")}
            >
              <p className="mb-1 flex items-center gap-2 text-[11px] text-muted-foreground">
                <span className="font-mono text-violet-700 dark:text-violet-300">K{p.id}</span>
                <span className="truncate">{p.heading || d.title}</span>
              </p>
              <Markdown text={p.text} findingIds={NO_FINDINGS} onCite={() => {}} />
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

// --- rules -------------------------------------------------------------------

type RulesProps = { projectId: number; documents: DocumentView[]; initial: RulesJobStatus };

// Generates review rules from every document; polls while running.
function RulesCard({ projectId, documents, initial }: RulesProps) {
  const [job, setJob] = useState(initial);
  const [starting, setStarting] = useState(false);
  const running = RUNNING.has(job.phase);

  useEffect(() => {
    if (!running) {
      return;
    }

    const timer = setInterval(async () => setJob(await knowledgeRulesStatus(projectId)), POLL_MS);
    return () => clearInterval(timer);
  }, [running, projectId]);

  async function generate() {
    setStarting(true);
    const result = await generateKnowledgeRules(projectId, null);
    setStarting(false);
    if (result.error !== undefined) {
      toast.error(result.error);
      return;
    }

    setJob(await knowledgeRulesStatus(projectId));
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle><h2>Review rules</h2></CardTitle>
        <CardDescription className="text-xs leading-5">
          Extracts rules a reviewer can check on a diff, merges them with your current rules, and proposes the rest. You accept or reject each one.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {running && (
          <div className="flex flex-col gap-1.5 text-xs text-muted-foreground">
            <Progress value={job.total > 0 ? (100 * job.done) / job.total : 0} aria-label="Rule generation progress" />
            {job.phase === RulesJobPhase.Reading ? `Reading ${job.done + 1 > job.total ? job.total : job.done + 1} / ${job.total}…` : "Merging with current rules…"}
          </div>
        )}

        {job.phase === RulesJobPhase.Done && (
          <p className="text-sm">
            {job.proposed === 0 ? "No new rules found." : `${job.proposed} rules proposed.`}{" "}
            {job.proposed > 0 && (
              <Link href={`/projects/${projectId}/rules`} className="underline underline-offset-2">
                Review them
              </Link>
            )}
          </p>
        )}

        {job.phase === RulesJobPhase.Failed && job.error && (
          <p role="alert" className="text-xs text-red-700 dark:text-red-300">
            {job.error}
          </p>
        )}

        <div className="flex flex-wrap gap-2">
          <Button size="sm" onClick={() => void generate()} disabled={running || starting || documents.length === 0}>
            {running || starting ? <Loader2 className="animate-spin" /> : <Sparkles />}
            Generate rules
          </Button>
          <Button size="sm" variant="ghost" render={<Link href={`/projects/${projectId}/rules`} />} nativeButton={false}>
            <ListChecks />
            Rules
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

// --- search ------------------------------------------------------------------

// Tries a query: the passages the Assistant would get for it.
// onOpen: shows a hit in its document's preview.
function SearchCard({ projectId, onOpen }: { projectId: number; onOpen: (hit: PassageView) => void }) {
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<PassageView[] | null>(null);
  const [pending, startTransition] = useTransition();

  function search() {
    startTransition(async () => {
      const result = await searchKnowledge(projectId, query);
      if (result.error !== undefined) {
        toast.error(result.error);
        return;
      }

      setHits(result.data);
    });
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle><h2>Search</h2></CardTitle>
        <CardDescription className="text-xs">The passages the Assistant gets for a question.</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            search();
          }}
        >
          <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="e.g. Who approves large refunds?" aria-label="Search the knowledge base" />
          <Button type="submit" variant="outline" disabled={pending || !query.trim()}>
            {pending ? <Loader2 className="animate-spin" /> : <Search />}
            Search
          </Button>
        </form>

        {hits?.length === 0 && <p className="text-sm text-muted-foreground">No passage matches.</p>}
        {hits && hits.length > 0 && (
          <ol className="flex flex-col gap-2">
            {hits.map((h) => (
              <li key={h.id}>
                <button
                  type="button"
                  onClick={() => onOpen(h)}
                  title="Show in its document"
                  className="w-full rounded-lg border px-3 py-2 text-left text-sm outline-none hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring/50"
                >
                  <span className="mb-1 flex items-center gap-2 text-[11px] text-muted-foreground">
                    <span className="font-mono text-violet-700 dark:text-violet-300">K{h.id}</span>
                    <span className="truncate">{passageLabel(h.title, h.heading)}</span>
                  </span>
                  <span className="line-clamp-4 block whitespace-pre-wrap">{h.text}</span>
                </button>
              </li>
            ))}
          </ol>
        )}
      </CardContent>
    </Card>
  );
}

// 2_400 → "2.3 KB".
function size(bytes: number): string {
  if (bytes >= MIB) {
    return `${(bytes / MIB).toFixed(1)} MB`;
  }

  return bytes >= KIB ? `${(bytes / KIB).toFixed(1)} KB` : `${bytes} B`;
}
