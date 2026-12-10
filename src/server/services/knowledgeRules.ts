import { ChangeKind, ChangeStatus, ruleKey, type CategoryColor, type Severity } from "@/lib/domain";
import { RulesJobPhase, type RulesJobStatus } from "@/lib/knowledge";
import { insertChanges, type ChangeInput } from "@/server/drivers/changeStore";
import { documentsFor, passagesOf } from "@/server/drivers/knowledgeStore";
import { generateObject, type ModelConfig } from "@/server/drivers/llm";
import type { KbDocument } from "@/server/drivers/schema";
import { InputError } from "./errors";
import { getProject } from "./projects";
import { resolveModel } from "./providers";
import { instruction, knowledgeMergePrompt, knowledgeMergeSchema, knowledgeRulesPrompt, knowledgeRulesSchema, PromptKey } from "./review/prompts";
import { createCategory, projectRules, type CategoryView } from "./rules";

// Review rules from the knowledge base, proposed as rule changes the
// developer accepts or rejects (see ruleChanges), each citing the
// passages it comes from.
//
//   documents ─► windows of passages ─► extract (one call per window)
//                                          └─► candidates ─► merge (one call,
//                                              against current rules) ─► rule_changes
//
// Runs in the background; the Knowledge page polls its progress.

// A window holds this share of the model's context, at most MAX_WINDOW_CHARS.
const WINDOW_SHARE = 0.35;
const MAX_WINDOW_CHARS = 40_000;
const CHARS_PER_TOKEN = 4;
// Rules proposed by one run, at most.
const MAX_PROPOSED = 40;
// Where rules go when no existing category fits.
const FALLBACK_CATEGORY = "Knowledge base";
const FALLBACK_COLOR: CategoryColor = "violet";

// A passage a rule cites, shown with the proposed rule.
export type ChangeSource = { passage: number; documentId: number; title: string; heading: string };

type Candidate = { name: string; description: string; severity: Severity; category: string | null; passages: number[] };
type Job = RulesJobStatus;

// Survive dev hot reloads.
const cache = globalThis as unknown as { kbRuleJobs?: Map<number, Job> };
const jobs = (cache.kbRuleJobs ??= new Map());

export function knowledgeRulesStatus(projectId: number): RulesJobStatus {
  return jobs.get(projectId) ?? { phase: RulesJobPhase.Idle, done: 0, total: 0, proposed: 0, error: null };
}

// Starts reading `documentIds` (all documents when null). Progress via
// knowledgeRulesStatus.
export function startKnowledgeRules(projectId: number, documentIds: number[] | null): void {
  const project = getProject(projectId);
  if (isRunning(projectId)) {
    throw new InputError("Rules are already being generated");
  }

  const wanted = documentIds === null ? null : new Set(documentIds);
  const docs = documentsFor(projectId).filter((d) => wanted === null || wanted.has(d.id));
  if (docs.length === 0) {
    throw new InputError("Add documents to the knowledge base first");
  }

  const model = resolveModel(project.modelId);
  const windowChars = Math.min(MAX_WINDOW_CHARS, Math.floor(model.model.contextWindow * WINDOW_SHARE * CHARS_PER_TOKEN));
  const windows = docs.flatMap((d) => documentWindows(d, windowChars));
  const job: Job = { phase: RulesJobPhase.Reading, done: 0, total: windows.length, proposed: 0, error: null };
  jobs.set(projectId, job);

  void run(projectId, model.config, windows, job).then(
    (proposed) => {
      job.phase = RulesJobPhase.Done;
      job.proposed = proposed;
    },
    (e: unknown) => {
      job.phase = RulesJobPhase.Failed;
      job.error = e instanceof Error ? e.message : String(e);
    },
  );
}

function isRunning(projectId: number): boolean {
  const phase = jobs.get(projectId)?.phase;
  return phase === RulesJobPhase.Reading || phase === RulesJobPhase.Consolidating;
}

type Window = { document: KbDocument; text: string; sources: Map<number, ChangeSource> };

// A document's passages in order, packed into windows of `chars`:
//   "[K12] Refunds\nRefunds above 500 EUR need a second approver."
function documentWindows(doc: KbDocument, chars: number): Window[] {
  const windows: Window[] = [];
  let current: Window = { document: doc, text: "", sources: new Map() };

  for (const p of passagesOf(doc.id)) {
    const block = `[K${p.id}] ${p.heading || doc.title}\n${p.text}\n\n`;
    if (current.text && current.text.length + block.length > chars) {
      windows.push(current);
      current = { document: doc, text: "", sources: new Map() };
    }

    current.text += block.slice(0, chars);
    current.sources.set(p.id, { passage: p.id, documentId: doc.id, title: doc.title, heading: p.heading });
  }

  return current.text ? [...windows, current] : windows;
}

async function run(projectId: number, cfg: ModelConfig, windows: Window[], job: Job): Promise<number> {
  const categories = projectRules(projectId).filter((c) => c.enabled);
  const rules = ruleList(categories);
  const names = categoryList(categories);
  const sources = new Map(windows.flatMap((w) => [...w.sources]));
  const candidates: Candidate[] = [];

  // Windows one by one: they share the model's rate limits with reviews.
  for (const w of windows) {
    const { object } = await generateObject(cfg, {
      instructions: instruction(PromptKey.KnowledgeRules),
      prompt: knowledgeRulesPrompt(rules, names, w.document.title, w.text),
      schema: knowledgeRulesSchema,
    });
    candidates.push(...object.rules.map((r) => ({ ...r, passages: r.passages.filter((id) => w.sources.has(id)) })).filter((r) => r.passages.length > 0));
    job.done++;
  }

  if (candidates.length === 0) {
    return 0;
  }

  job.phase = RulesJobPhase.Consolidating;
  const { object } = await generateObject(cfg, {
    instructions: instruction(PromptKey.KnowledgeMerge),
    prompt: knowledgeMergePrompt(rules, names, candidateList(candidates)),
    schema: knowledgeMergeSchema,
  });

  const changes: ChangeInput[] = [];
  let fallback: number | null = null;
  for (const r of object.rules.slice(0, MAX_PROPOSED)) {
    const cited = [...new Set(r.passages)].flatMap((id) => sources.get(id) ?? []);
    if (cited.length === 0 || !r.name.trim() || !r.description.trim()) {
      continue;
    }

    const category = categories.find((c) => c.name.toLowerCase() === r.category?.trim().toLowerCase());
    fallback = category ? fallback : (fallback ?? fallbackCategory(projectId));
    changes.push({
      projectId,
      kind: ChangeKind.Add,
      categoryId: category?.id ?? fallback,
      name: r.name.trim(),
      description: r.description.trim(),
      severity: r.severity,
      rationale: r.rationale.trim(),
      findingIds: "[]",
      sources: JSON.stringify(cited),
      status: ChangeStatus.Pending,
    });
  }

  insertChanges(changes);
  return changes.length;
}

// The project category named FALLBACK_CATEGORY, created when missing.
function fallbackCategory(projectId: number): number {
  const existing = projectRules(projectId).find((c) => c.name === FALLBACK_CATEGORY);
  if (existing) {
    return existing.id;
  }

  return createCategory(projectId, {
    name: FALLBACK_CATEGORY,
    color: FALLBACK_COLOR,
    description: "Rules generated from the project's knowledge base.",
    globs: "",
  });
}

// "- [R12] (major) Validate input: Reject …", per category.
function ruleList(categories: CategoryView[]): string {
  return categories
    .filter((c) => c.rules.some((r) => r.enabled))
    .map((c) => [`### ${c.name}`, ...c.rules.filter((r) => r.enabled).map((r) => `- [${ruleKey(r.id)}] (${r.severity}) ${r.name}: ${r.description}`)].join("\n"))
    .join("\n\n");
}

// "- Security: …\n- Business logic (files: src/**)".
function categoryList(categories: CategoryView[]): string {
  return categories.map((c) => `- ${c.name}${c.description ? `: ${c.description}` : ""}`).join("\n") || "(none)";
}

// "C1 (critical, Security) Name: description [K12, K14]".
function candidateList(candidates: Candidate[]): string {
  return candidates
    .map((c, i) => `C${i + 1} (${c.severity}, ${c.category ?? "no category"}) ${c.name}: ${c.description} [${c.passages.map((p) => `K${p}`).join(", ")}]`)
    .join("\n");
}
