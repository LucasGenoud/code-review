"use client";

import { useState, useTransition } from "react";
import { Loader2, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { DOC_QUERY_INSTRUCTION, RAG_LIMITS, SEARCH_MODE_LABELS, SearchMode, type RagSettings } from "@/lib/knowledge";
import { fetchModelNames, saveRagSettings } from "@/app/settings/actions";
import { ModelSelect, type ModelOption } from "./model-select";

// Retrieval settings of the knowledge base: the embedding model and its
// instructions, how documents split into passages, and how search ranks
// and attaches them to questions.
//
//   Embedding  Provider [Same as semantic search ▾]  Model [harrier-oss-v1-0.6b] [Load]
//              Query instruction   [Instruct: …\nQuery: ]   presets
//              Document instruction [ ]                      presets · Batch [64]
//   Passages   Size [1500] chars · Overlap [300] chars
//   Search     [Words + meaning | Words only | Meaning only] · Min similarity [0.3]
//              Passages per question [4] · in Docs mode [8]
//   [Save]

const QUERY_PRESETS = [
  { label: "Instruct (Harrier, Qwen3, E5)", prefix: DOC_QUERY_INSTRUCTION },
  { label: "nomic", prefix: "search_query: " },
  { label: "None", prefix: "" },
];

const DOCUMENT_PRESETS = [
  { label: "None (Harrier, Qwen3, OpenAI)", prefix: "" },
  { label: "nomic", prefix: "search_document: " },
  { label: "E5", prefix: "passage: " },
];

const SIMILARITY_STEP = 0.05;
const SEARCH_MODES = Object.values(SearchMode);

type Props = { settings: RagSettings; providers: ModelOption[]; codeModel: string };

export function KnowledgeSection({ settings, providers, codeModel }: Props) {
  const [s, setS] = useState(settings);
  const [names, setNames] = useState<string[]>([]);
  const [pending, startTransition] = useTransition();
  const [loading, startLoading] = useTransition();

  const set = <K extends keyof RagSettings>(key: K, value: RagSettings[K]) => setS((prev) => ({ ...prev, [key]: value }));
  const dirty = JSON.stringify(s) !== JSON.stringify(settings);
  const resized = s.passageChars !== settings.passageChars || s.overlapChars !== settings.overlapChars;
  const words = s.searchMode === SearchMode.Words;

  function save() {
    startTransition(async () => {
      const result = await saveRagSettings(s);
      if (result.error !== undefined) {
        toast.error(result.error);
        return;
      }

      const parts = ["Knowledge base settings saved"];
      if (result.data.dimensions !== null) {
        parts.push(`embedding model works: ${result.data.dimensions}-dimension vectors`);
      }

      if (result.data.resplit > 0) {
        parts.push(`${result.data.resplit} documents re-split`);
      }

      toast.success(parts.join(" · "));
    });
  }

  function loadNames() {
    if (s.providerId === null) {
      return;
    }

    startLoading(async () => {
      const { data: found, error } = await fetchModelNames(s.providerId!);
      if (!found) {
        toast.error(error);
        return;
      }

      setNames(found);
    });
  }

  return (
    <div className="flex flex-col gap-5 rounded-xl border bg-card p-4">
      <p className="text-xs text-muted-foreground">
        How the Assistant finds passages in project documents. Search by words always works; an embedding model adds search by
        meaning. Any OpenAI-compatible embeddings endpoint works: vLLM, TEI, Ollama, LM Studio, e.g. serving
        microsoft/harrier-oss-v1-0.6b.
      </p>

      <fieldset className="flex flex-col gap-3" disabled={words}>
        <legend className="mb-2 text-xs font-medium text-muted-foreground">Embedding</legend>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="rag-provider">Provider</Label>
            <ModelSelect
              id="rag-provider"
              models={providers}
              value={s.providerId}
              onChange={(v) => set("providerId", v)}
              nullLabel={codeModel ? `Same as semantic search (${codeModel})` : "Same as semantic search (off)"}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="rag-model">Embedding model</Label>
            <div className="flex gap-2">
              <Input
                id="rag-model"
                list="rag-models"
                value={s.providerId === null ? codeModel : s.model}
                onChange={(e) => set("model", e.target.value)}
                placeholder="e.g. microsoft/harrier-oss-v1-0.6b"
                disabled={s.providerId === null}
              />
              <Button type="button" variant="outline" size="sm" onClick={loadNames} disabled={s.providerId === null || loading} title="Load the provider's models">
                {loading ? <Loader2 className="animate-spin" /> : <RefreshCw />}
                Load
              </Button>
            </div>
            <datalist id="rag-models">
              {names.map((n) => (
                <option key={n} value={n} />
              ))}
            </datalist>
          </div>
        </div>

        <PrefixField
          id="rag-query"
          label="Query instruction"
          hint="Added before search queries. Instruction-aware models (Harrier, Qwen3, E5) need one. Changing it needs no re-embedding."
          value={s.queryPrefix}
          presets={QUERY_PRESETS}
          onChange={(v) => set("queryPrefix", v)}
        />
        <PrefixField
          id="rag-document"
          label="Document instruction"
          hint="Added before passages when embedding. Changing it re-embeds every passage."
          value={s.documentPrefix}
          presets={DOCUMENT_PRESETS}
          onChange={(v) => set("documentPrefix", v)}
        />
        <NumberField id="rag-batch" label="Passages per embedding request" value={s.batchSize} limits={RAG_LIMITS.batchSize} onChange={(v) => set("batchSize", v)} />
      </fieldset>

      <fieldset className="flex flex-col gap-3">
        <legend className="mb-2 text-xs font-medium text-muted-foreground">Passages</legend>
        <div className="grid gap-3 sm:grid-cols-2">
          <NumberField id="rag-size" label="Passage size (characters)" value={s.passageChars} limits={RAG_LIMITS.passageChars} onChange={(v) => set("passageChars", v)} />
          <NumberField id="rag-overlap" label="Overlap (characters)" value={s.overlapChars} limits={RAG_LIMITS.overlapChars} onChange={(v) => set("overlapChars", v)} />
        </div>
        <p className="text-xs text-muted-foreground">
          Documents split at headings, then into passages of about this size. A short last paragraph up to the overlap repeats in the
          next passage.
          {resized && <span className="text-amber-700 dark:text-amber-400"> Saving re-splits every document and re-embeds it; citations in older answers stop opening.</span>}
        </p>
      </fieldset>

      <fieldset className="flex flex-col gap-3">
        <legend className="mb-2 text-xs font-medium text-muted-foreground">Search</legend>
        <div className="flex flex-col gap-1.5">
          <Label>Ranking</Label>
          <ToggleGroup
            variant="outline"
            size="sm"
            value={[s.searchMode]}
            onValueChange={(values) => values[0] && set("searchMode", values[0] as SearchMode)}
            aria-label="Ranking"
            className="self-start"
          >
            {SEARCH_MODES.map((m) => (
              <ToggleGroupItem key={m} value={m} className="px-2.5 text-xs">
                {SEARCH_MODE_LABELS[m]}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </div>
        <div className="grid gap-3 sm:grid-cols-3">
          <NumberField
            id="rag-similarity"
            label="Min similarity (meaning only)"
            value={s.minSimilarity}
            limits={RAG_LIMITS.minSimilarity}
            step={SIMILARITY_STEP}
            onChange={(v) => set("minSimilarity", v)}
          />
          <NumberField id="rag-question" label="Passages per question" value={s.questionPassages} limits={RAG_LIMITS.questionPassages} onChange={(v) => set("questionPassages", v)} />
          <NumberField id="rag-docs" label="Passages per question, Docs mode" value={s.docsPassages} limits={RAG_LIMITS.docsPassages} onChange={(v) => set("docsPassages", v)} />
        </div>
        <p className="text-xs text-muted-foreground">
          Passages attached to each question before the model searches on its own. Plan and Implement get this many from coding guides
          and as many from other documents.
        </p>
      </fieldset>

      <div>
        <Button size="sm" onClick={save} disabled={!dirty || pending}>
          {pending && <Loader2 className="animate-spin" />}
          {s.providerId === null ? "Save" : "Save and test"}
        </Button>
      </div>
    </div>
  );
}

type PrefixProps = { id: string; label: string; hint: string; value: string; presets: { label: string; prefix: string }[]; onChange: (v: string) => void };

// An instruction text with one-click presets.
function PrefixField({ id, label, hint, value, presets, onChange }: PrefixProps) {
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Label htmlFor={id}>{label}</Label>
        <div className="flex flex-wrap gap-1">
          {presets.map((p) => (
            <button
              key={p.label}
              type="button"
              onClick={() => onChange(p.prefix)}
              className="rounded-md border px-2 py-0.5 text-[11px] text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-50"
            >
              {p.label}
            </button>
          ))}
        </div>
      </div>
      <Textarea id={id} value={value} onChange={(e) => onChange(e.target.value)} rows={2} className="font-mono text-xs" />
      <p className="text-xs text-muted-foreground">{hint}</p>
    </div>
  );
}

type NumberProps = { id: string; label: string; value: number; limits: { min: number; max: number }; step?: number; onChange: (v: number) => void };

function NumberField({ id, label, value, limits, step = 1, onChange }: NumberProps) {
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input id={id} type="number" min={limits.min} max={limits.max} step={step} value={value} onChange={(e) => onChange(Number(e.target.value))} />
    </div>
  );
}
