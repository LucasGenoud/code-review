import path from "node:path";
import picomatch from "picomatch";
import { z } from "zod";
import { DocRole, DocSource, KnowledgeJob, passageLabel, SearchMode, type DocumentView, type KnowledgeStatus, type PassageDetail, type PassageView, type RagSettings } from "@/lib/knowledge";
import { contentHash } from "@/server/drivers/crypto";
import { docFormat, parseDocument } from "@/server/drivers/documents";
import { readBytes } from "@/server/drivers/fs";
import { trackedFiles } from "@/server/drivers/git";
import {
  countUnembedded,
  deleteDocument,
  documentAt,
  documentById,
  documentsFor,
  documentStats,
  passageById,
  passagesFor,
  passagesOf,
  renameDocument,
  setDocumentRole,
  saveDocument,
  setVectors,
  unembedded,
  type DocumentInput,
  type PassageInput,
  type PassageRow,
} from "@/server/drivers/knowledgeStore";
import { defineTool, embedTexts, type ChatTool, type EmbeddingConfig } from "@/server/drivers/llm";
import { allProjects, projectById } from "@/server/drivers/projectStore";
import type { KbDocument } from "@/server/drivers/schema";
import { InputError } from "./errors";
import { resolveKnowledgeEmbedding, testEmbedding } from "./providers";
import { questionTerms } from "./retrieval";
import { getRagSettings, saveRagSettings } from "./settings";

// Knowledge base: a project's documents (specs, ADRs, guides, policies)
// the Assistant consults and review rules are generated from.
//
//   upload / paste / repo import
//     └─ parseDocument (any format → Markdown)
//          └─ passages: split at headings, ~TARGET_CHARS each, with the
//             heading path as breadcrumb ("Refunds › Partial refunds")
//               ├─ words ──► BM25 ─────────┐
//               └─ background /embeddings ─┴─ RRF ─► passages, cited [K12]
//
// Search works by words alone; an embedding model adds search by meaning.
// Passages are embedded once per model. Sizes, model and ranking are set
// in Settings → Knowledge base (RagSettings).

// Passage size: blocks (paragraphs, code fences, tables) pack up to
// passageChars; a block over passageChars × BLOCK_FACTOR is cut at lines.
// A new passage in the same section repeats the previous passage's last
// block up to overlapChars, so a sentence referring back keeps its context.
const BLOCK_FACTOR = 1.6;
const MAX_PASSAGES = 5_000;
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
const MAX_TITLE = 160;
const MAX_PASTE_CHARS = 2_000_000;
const MAX_IMPORT_FILES = 200;
// "docs/**/*.md, *.md" or one glob per line.
const GLOB_SEPARATOR = /[,\r\n]+/;
const HEADING = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
const TITLE = /^#\s+(.+?)\s*#*\s*$/;
const FENCE = /^\s*(```|~~~)/;
const BREADCRUMB = " › ";

// Search: BM25 constants (standard k1, b), the fusion constant (standard
// RRF k), and how many semantic neighbors enter the fusion.
const BM25_K1 = 1.2;
const BM25_B = 0.75;
const RRF_K = 60;
const SEMANTIC_POOL = 50;
const WORD = /[a-z0-9_]+/g;
// Vectors embedded with a document instruction are stored under
// "<model>#<hash of the instruction>", so changing it re-embeds.
const INSTRUCTION_MARK = "#";
const INSTRUCTION_HASH_CHARS = 8;

// Tools and prompt sections.
const DEFAULT_HITS = 6;
const MAX_HITS = 10;
const HIT_CHARS = 1_200;
const READ_CHARS = 12_000;
const NEIGHBORS = 1;
const MAX_LISTED_HEADINGS = 6;
// A document named or titled like a coding guide starts as one, e.g.
// AGENTS.md, CONTRIBUTING.md, docs/style-guide.md, "Coding standards".
const GUIDE_NAME = /(^|\/)(agents|claude|contributing|conventions?|style|guidelines?|coding|standards?)[^/]*$|\b(style guide|coding (guide|standards?|conventions?)|conventions|guidelines)\b/i;

type Indexed = { row: PassageRow; title: string; role: DocRole; words: string[]; vector: Float32Array | null };
type Job = { job: KnowledgeJob; done: number; total: number; error: string | null };
type Scored = { passage: Indexed; score: number; lexical: number; similarity: number };
enum EmbedOutcome {
  Done = "done",
  // The model or document instruction changed mid-run.
  Stale = "stale",
}
type Chunking = Pick<RagSettings, "passageChars" | "overlapChars">;
// The model passages are embedded with, and the key their vectors are stored under.
type Embedder = { cfg: EmbeddingConfig; key: string; rag: RagSettings };

// Survive dev hot reloads.
const cache = globalThis as unknown as { kbJobs?: Map<number, Job>; kbIndex?: Map<number, { model: string | null; passages: Indexed[] }> };
const jobs = (cache.kbJobs ??= new Map());
const indexes = (cache.kbIndex ??= new Map());

const pasteSchema = z.object({
  title: z.string().trim().min(1).max(MAX_TITLE),
  text: z.string().trim().min(1).max(MAX_PASTE_CHARS),
});

// --- documents ---------------------------------------------------------------

export function listDocuments(projectId: number): DocumentView[] {
  const stats = new Map(documentStats(projectId, embedder()?.key ?? null).map((s) => [s.documentId, s]));
  return documentsFor(projectId).map((d) => view(d, stats.get(d.id)?.passages ?? 0, stats.get(d.id)?.embedded ?? 0));
}

export function hasKnowledge(projectId: number): boolean {
  return documentsFor(projectId).length > 0;
}

// An uploaded file, in any supported format.
export async function addUpload(projectId: number, fileName: string, bytes: Buffer): Promise<DocumentView> {
  requireProject(projectId);
  if (bytes.length > MAX_UPLOAD_BYTES) {
    throw new InputError(`${fileName} is over ${MAX_UPLOAD_BYTES / 1024 / 1024} MB`);
  }

  const parsed = await parseDocument(fileName, bytes).catch((e: Error) => {
    throw new InputError(`${fileName}: ${e.message}`);
  });
  const title = parsed.title ?? firstHeading(parsed.text) ?? path.parse(fileName).name;
  return store(null, { projectId, title, role: roleOf(fileName, title), format: parsed.format, source: DocSource.Upload, sourcePath: fileName, bytes: bytes.length, hash: hashOf(bytes), text: parsed.text });
}

// Text pasted in the browser, read as Markdown.
export async function addPasted(projectId: number, input: { title: string; text: string }): Promise<DocumentView> {
  requireProject(projectId);
  const { title, text } = pasteSchema.parse(input);
  const bytes = Buffer.from(text);
  const parsed = await parseDocument("pasted.md", bytes);
  return store(null, { projectId, title, role: roleOf("", title), format: parsed.format, source: DocSource.Paste, sourcePath: null, bytes: bytes.length, hash: hashOf(bytes), text: parsed.text });
}

export type ImportSummary = { added: number; updated: number; unchanged: number; failed: string[] };

// Repository files matching `globs` (comma or newline separated), e.g.
// "docs/**/*.md, ADR/*.md". A file imported before is updated when it
// changed, left alone otherwise.
export async function importFromRepo(projectId: number, globs: string): Promise<ImportSummary> {
  const project = requireProject(projectId);
  const patterns = globs.split(GLOB_SEPARATOR).map((g) => g.trim()).filter(Boolean);
  if (patterns.length === 0) {
    throw new InputError("Give at least one glob, e.g. docs/**/*.md");
  }

  const isMatch = picomatch(patterns, { dot: true });
  const files = (await trackedFiles(project.path)).filter((f) => isMatch(f) && docFormat(f) !== null);
  if (files.length === 0) {
    throw new InputError(`No tracked documents match ${patterns.join(", ")}`);
  }

  if (files.length > MAX_IMPORT_FILES) {
    throw new InputError(`${files.length} files match: narrow the glob to at most ${MAX_IMPORT_FILES}`);
  }

  const summary: ImportSummary = { added: 0, updated: 0, unchanged: 0, failed: [] };
  for (const file of files) {
    const bytes = await readBytes(path.join(project.path, file));
    const found = documentAt(projectId, file);
    const before = found?.source === DocSource.Repo ? found : undefined;
    if (!bytes || bytes.length > MAX_UPLOAD_BYTES) {
      summary.failed.push(file);
      continue;
    }

    if (before?.hash === hashOf(bytes)) {
      summary.unchanged++;
      continue;
    }

    try {
      const parsed = await parseDocument(file, bytes);
      const title = parsed.title ?? firstHeading(parsed.text) ?? file;
      const doc = { projectId, title, format: parsed.format, source: DocSource.Repo, sourcePath: file, bytes: bytes.length, hash: hashOf(bytes), text: parsed.text };
      // An updated document keeps the role the developer gave it.
      await store(before?.id ?? null, before ? doc : { ...doc, role: roleOf(file, title) });
      summary[before ? "updated" : "added"]++;
    } catch {
      summary.failed.push(file);
    }
  }

  return summary;
}

export function renameKnowledgeDoc(projectId: number, id: number, title: string): void {
  ownDocument(projectId, id);
  renameDocument(id, pasteSchema.shape.title.parse(title));
  indexes.delete(projectId);
}

export function removeKnowledgeDoc(projectId: number, id: number): void {
  ownDocument(projectId, id);
  deleteDocument(id);
  indexes.delete(projectId);
}

// Guide: applied whenever the Assistant plans or writes code.
export function setKnowledgeRole(projectId: number, id: number, role: DocRole): void {
  ownDocument(projectId, id);
  setDocumentRole(id, z.enum(DocRole).parse(role));
  indexes.delete(projectId);
}

// A document's parsed Markdown and passages, for the preview.
export function documentDetail(projectId: number, id: number): { document: DocumentView; text: string; passages: PassageView[] } {
  const doc = ownDocument(projectId, id);
  const rows = passagesOf(id);
  const key = embedder()?.key;
  const embedded = rows.filter((r) => r.model === key).length;
  return {
    document: view(doc, rows.length, embedded),
    text: doc.text,
    passages: rows.map((r) => passageView(r, doc.title, 0)),
  };
}

// One passage, for a [K12] citation in an answer, with its neighbors in
// the document to read on.
export function passageDetail(projectId: number, id: number): PassageDetail {
  const row = passageById(id);
  const doc = row && documentById(row.documentId);
  if (!row || !doc || doc.projectId !== projectId) {
    throw new InputError(`No passage K${id}: the document was removed or re-split`);
  }

  const ids = passagesOf(doc.id).map((p) => p.id);
  const index = ids.indexOf(id);
  return { ...passageView(row, doc.title, 0), position: index + 1, total: ids.length, previous: ids[index - 1] ?? null, next: ids[index + 1] ?? null };
}

async function store(id: number | null, doc: DocumentInput): Promise<DocumentView> {
  const passages = splitPassages(doc.text, getRagSettings());
  if (passages.length === 0) {
    throw new InputError(`${doc.title}: no text found`);
  }

  if (passages.length > MAX_PASSAGES) {
    throw new InputError(`${doc.title}: over ${MAX_PASSAGES} passages, split the document`);
  }

  const docId = saveDocument(id, doc, passages);
  indexes.delete(doc.projectId);
  embedLater(doc.projectId);
  return view(documentById(docId)!, passages.length, 0);
}

// --- passages ----------------------------------------------------------------

// Markdown → passages, each with the path of headings above it:
//   "# Refunds\nIntro\n## Partial\nNever more than captured."
//   → [{ heading: "Refunds", text: "Intro" },
//      { heading: "Refunds › Partial", text: "Never more than captured." }]
function splitPassages(markdown: string, size: Chunking): PassageInput[] {
  const passages: PassageInput[] = [];
  const trail: string[] = [];
  let body: string[] = [];
  let inFence = false;

  const flush = () => {
    passages.push(...packSection(trail.filter(Boolean).join(BREADCRUMB), body, size));
    body = [];
  };

  for (const line of markdown.split(/\r?\n/)) {
    if (FENCE.test(line)) {
      inFence = !inFence;
    }

    const heading = inFence ? null : HEADING.exec(line);
    if (!heading) {
      body.push(line);
      continue;
    }

    flush();
    const level = heading[1].length;
    trail.length = level;
    trail[level - 1] = heading[2].replace(/[*_`]/g, "").trim();
  }

  flush();
  return passages;
}

// A section's blocks packed into passages of about passageChars.
function packSection(heading: string, lines: string[], size: Chunking): PassageInput[] {
  const blocks = sectionBlocks(lines).flatMap((b) => cutBlock(b, size.passageChars));
  const passages: PassageInput[] = [];
  let current: string[] = [];
  let used = 0;

  for (const block of blocks) {
    if (used > 0 && used + block.length > size.passageChars) {
      passages.push({ heading, text: current.join("\n\n") });
      const last = current.at(-1)!;
      current = last.length <= size.overlapChars ? [last] : [];
      used = current.reduce((n, b) => n + b.length, 0);
    }

    current.push(block);
    used += block.length;
  }

  if (current.length > 0 && used > 0) {
    passages.push({ heading, text: current.join("\n\n") });
  }

  return passages;
}

// Paragraphs, separated by blank lines; a code fence is one block.
function sectionBlocks(lines: string[]): string[] {
  const blocks: string[] = [];
  let block: string[] = [];
  let inFence = false;

  for (const line of lines) {
    if (FENCE.test(line)) {
      inFence = !inFence;
    }

    if (!inFence && !line.trim()) {
      blocks.push(block.join("\n"));
      block = [];
      continue;
    }

    block.push(line);
  }

  blocks.push(block.join("\n"));
  return blocks.map((b) => b.trim()).filter(Boolean);
}

// A block over target × BLOCK_FACTOR, cut at line ends into target-size pieces.
function cutBlock(block: string, target: number): string[] {
  const max = Math.floor(target * BLOCK_FACTOR);
  if (block.length <= max) {
    return [block];
  }

  const pieces: string[] = [];
  let piece = "";
  for (const line of block.split("\n")) {
    if (piece && piece.length + line.length > target) {
      pieces.push(piece);
      piece = "";
    }

    piece = piece ? `${piece}\n${line.slice(0, max)}` : line.slice(0, max);
  }

  return [...pieces, piece].filter(Boolean);
}

// --- search ------------------------------------------------------------------

// Passages for `query`, best first: word matches (BM25) fused with
// meaning matches when passages are embedded.
export async function searchKnowledge(projectId: number, query: string, limit: number): Promise<PassageView[]> {
  return (await ranked(projectId, query, limit)).map((s) => passageView(s.passage.row, s.passage.title, s.score));
}

// role: only passages of documents with this role; null = all.
async function ranked(projectId: number, query: string, limit: number, role: DocRole | null = null): Promise<Scored[]> {
  const rag = getRagSettings();
  const e = embedder();
  const passages = indexFor(projectId, e?.key ?? null).filter((p) => role === null || p.role === role);
  if (passages.length === 0 || !query.trim()) {
    return [];
  }

  // Meaning only drops word matches once there is meaning to rank by.
  const similarity = e && passages.some((p) => p.vector) ? await similarities(e, passages, query) : new Map<Indexed, number>();
  const words = rag.searchMode !== SearchMode.Meaning || similarity.size === 0;
  const lexical = words ? bm25(passages, questionTerms(query).map((t) => t.toLowerCase())) : new Map<Indexed, number>();

  const byWords = [...lexical].filter(([, s]) => s > 0).sort((a, b) => b[1] - a[1]);
  const byMeaning = [...similarity].sort((a, b) => b[1] - a[1]).slice(0, SEMANTIC_POOL);
  const fused = new Map<Indexed, number>();
  const add = (p: Indexed, rank: number) => fused.set(p, (fused.get(p) ?? 0) + 1 / (RRF_K + rank));
  byWords.forEach(([p], i) => add(p, i));
  byMeaning.forEach(([p], i) => add(p, i));

  return [...fused]
    .map(([passage, score]) => ({ passage, score, lexical: lexical.get(passage) ?? 0, similarity: similarity.get(passage) ?? 0 }))
    .filter((s) => s.lexical > 0 || s.similarity >= rag.minSimilarity)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

// Passage → BM25 score. A term matches words it starts: "refund" matches
// "refunds", "refunded".
function bm25(passages: Indexed[], terms: string[]): Map<Indexed, number> {
  const scores = new Map<Indexed, number>();
  if (terms.length === 0) {
    return scores;
  }

  const average = passages.reduce((n, p) => n + p.words.length, 0) / passages.length || 1;
  const tfs = passages.map((p) => terms.map((t) => p.words.filter((w) => w.startsWith(t)).length));
  const idf = terms.map((_, i) => {
    const df = tfs.filter((tf) => tf[i] > 0).length;
    return Math.log(1 + (passages.length - df + 0.5) / (df + 0.5));
  });

  passages.forEach((p, n) => {
    const lengthNorm = 1 - BM25_B + (BM25_B * p.words.length) / average;
    const score = tfs[n].reduce((sum, tf, i) => sum + (idf[i] * tf * (BM25_K1 + 1)) / (tf + BM25_K1 * lengthNorm), 0);
    scores.set(p, score);
  });

  return scores;
}

async function similarities(e: Embedder, passages: Indexed[], query: string): Promise<Map<Indexed, number>> {
  const [q] = (await embedTexts(e.cfg, [e.rag.queryPrefix + query])).vectors;
  normalize(q);
  return new Map(passages.filter((p) => p.vector).map((p) => [p, dot(q, p.vector!)]));
}

// Passages with their words and normalized vectors, cached until the next write.
function indexFor(projectId: number, model: string | null): Indexed[] {
  const cached = indexes.get(projectId);
  if (cached && cached.model === model) {
    return cached.passages;
  }

  const docs = new Map(documentsFor(projectId).map((d) => [d.id, d]));
  const passages = passagesFor(projectId).map((row) => {
    const title = docs.get(row.documentId)?.title ?? "";
    const role = docs.get(row.documentId)?.role ?? DocRole.Reference;
    const vector = row.model === model ? row.vector : null;
    if (vector) {
      normalize(vector);
    }

    return { row, title, role, words: `${title} ${row.heading} ${row.text}`.toLowerCase().match(WORD) ?? [], vector };
  });
  indexes.set(projectId, { model, passages });
  return passages;
}

// --- embedding ---------------------------------------------------------------

export function knowledgeStatus(projectId: number): KnowledgeStatus {
  const e = embedder();
  const job = jobs.get(projectId);
  const stats = documentStats(projectId, e?.key ?? null);
  return {
    semantic: e !== null,
    model: e?.cfg.name ?? null,
    job: job?.job ?? KnowledgeJob.Idle,
    done: job?.done ?? 0,
    total: job?.total ?? 0,
    error: job?.error ?? null,
    passages: stats.reduce((n, s) => n + s.passages, 0),
    embedded: stats.reduce((n, s) => n + s.embedded, 0),
  };
}

// Embeds passages that lack a vector of the current model, e.g. after the
// embedding model changed. No-op without an embedding model.
export function embedKnowledge(projectId: number): void {
  requireProject(projectId);
  embedLater(projectId);
}

function embedLater(projectId: number): void {
  const e = embedder();
  if (!e || jobs.get(projectId)?.job === KnowledgeJob.Embedding) {
    return;
  }

  // A run whose model or instruction changed meanwhile stops, and a new
  // run starts with the new settings.
  const job: Job = { job: KnowledgeJob.Embedding, done: 0, total: countUnembedded(projectId, e.key), error: null };
  jobs.set(projectId, job);
  void embedAll(projectId, e, job).then(
    (outcome) => {
      job.job = KnowledgeJob.Idle;
      if (outcome === EmbedOutcome.Stale) {
        embedLater(projectId);
      }
    },
    (e: unknown) => {
      job.job = KnowledgeJob.Failed;
      job.error = e instanceof Error ? e.message : String(e);
    },
  );
}

// Batch by batch, so a failed run keeps what it embedded. Passages added
// meanwhile are picked up by the same loop.
async function embedAll(projectId: number, e: Embedder, job: Job): Promise<EmbedOutcome> {
  const titles = new Map(documentsFor(projectId).map((d) => [d.id, d.title]));
  for (;;) {
    if (embedder()?.key !== e.key) {
      return EmbedOutcome.Stale;
    }

    const batch = unembedded(projectId, e.key, e.rag.batchSize);
    if (batch.length === 0) {
      return EmbedOutcome.Done;
    }

    const missing = batch.filter((p) => !titles.has(p.documentId));
    if (missing.length > 0) {
      documentsFor(projectId).forEach((d) => titles.set(d.id, d.title));
    }

    const texts = batch.map((p) => `${e.rag.documentPrefix}${passageLabel(titles.get(p.documentId) ?? "", p.heading)}\n\n${p.text}`);
    const { vectors } = await embedTexts(e.cfg, texts);
    setVectors(e.key, batch.map((p, i) => ({ id: p.id, vector: vectors[i] })));
    job.done += batch.length;
    job.total = Math.max(job.total, job.done);
    indexes.delete(projectId);
  }
}

// The knowledge base's embedding model; null when searching by words only.
function embedder(): Embedder | null {
  const rag = getRagSettings();
  const cfg = rag.searchMode === SearchMode.Words ? null : resolveKnowledgeEmbedding();
  if (!cfg) {
    return null;
  }

  const instruction = rag.documentPrefix ? `${INSTRUCTION_MARK}${contentHash(rag.documentPrefix).slice(0, INSTRUCTION_HASH_CHARS)}` : "";
  return { cfg, key: cfg.name + instruction, rag };
}

// --- settings ------------------------------------------------------------------

export type RagSaveResult = { dimensions: number | null; resplit: number };

// Tests the knowledge base's own embedding model, saves the settings,
// re-splits every document when the passage size changed, and embeds
// what lacks a vector of the (new) model in the background.
export async function saveRetrieval(input: RagSettings): Promise<RagSaveResult> {
  const before = getRagSettings();
  if (input.providerId !== null && !input.model.trim()) {
    throw new InputError("Enter the embedding model id, e.g. microsoft/harrier-oss-v1-0.6b");
  }

  const dimensions = input.providerId === null ? null : await testEmbedding(input.providerId, input.model);
  const after = saveRagSettings(input);
  const resized = after.passageChars !== before.passageChars || after.overlapChars !== before.overlapChars;
  const resplit = resized ? resplitAll(after) : 0;

  indexes.clear();
  allProjects().forEach((p) => embedLater(p.id));
  return { dimensions, resplit };
}

// Every document split again from its stored text. Passage ids change:
// older [K<id>] citations no longer open.
function resplitAll(size: Chunking): number {
  let count = 0;
  for (const project of allProjects()) {
    for (const doc of documentsFor(project.id)) {
      const passages = splitPassages(doc.text, size).slice(0, MAX_PASSAGES);
      if (passages.length === 0) {
        continue;
      }

      const { projectId, title, format, source, role, sourcePath, bytes, hash, text } = doc;
      saveDocument(doc.id, { projectId, title, format, source, role, sourcePath, bytes, hash, text }, passages);
      count++;
    }
  }

  return count;
}

// --- assistant ---------------------------------------------------------------

// The Knowledge base section of the Assistant's instructions: the
// documents and their main sections, within `budget` characters.
//   - #3 Payments spec (pdf, 42 passages): Refunds; Chargebacks; Limits
// role: only documents with this role, e.g. the coding guides; null = all.
export function knowledgeContext(projectId: number, budget: number, role: DocRole | null = null): string {
  const docs = listDocuments(projectId).filter((d) => role === null || d.role === role);
  const lines: string[] = [];
  let used = 0;

  for (const d of docs) {
    const sections = topSections(d.id);
    const guide = d.role === DocRole.Guide ? ", coding guide" : "";
    const line = `- #${d.id} ${d.title} (${d.format}, ${d.passages} passages${guide})${sections ? `: ${sections}` : ""}`;
    if (used + line.length > budget) {
      lines.push(`- … ${docs.length - lines.length} more documents (search_knowledge finds them)`);
      break;
    }

    lines.push(line);
    used += line.length;
  }

  return lines.join("\n");
}

// At most `limit` passages likely relevant to the question, attached to
// it; "" when none. role: only documents with this role; null = all.
export async function knowledgeSeed(projectId: number, question: string, budget: number, limit: number, role: DocRole | null): Promise<string> {
  const hits = await ranked(projectId, question, limit, role).catch(() => []);
  const blocks: string[] = [];
  let used = 0;

  for (const h of hits) {
    const block = passageBlock(h.passage.row, h.passage.title, HIT_CHARS);
    if (used + block.length > budget) {
      break;
    }

    blocks.push(block);
    used += block.length;
  }

  return blocks.join("\n\n");
}

// search_knowledge and read_knowledge; {} without documents.
export function knowledgeTools(projectId: number): Record<string, ChatTool> {
  if (!hasKnowledge(projectId)) {
    return {};
  }

  return {
    search_knowledge: defineTool({
      description:
        "Search the project's knowledge base (specs, ADRs, guides, policies, API contracts) for passages about a topic. Use it for requirements, conventions and decisions the code alone can't tell. Cite results as [K<id>].",
      input: z.object({
        query: z.string().describe("What to find, in words the documents would use, e.g. 'partial refund limits approval'"),
        limit: z.number().int().min(1).max(MAX_HITS).nullish().describe(`Passages to return, default ${DEFAULT_HITS}`),
      }),
      run: async ({ query, limit }) => {
        const hits = await ranked(projectId, query, limit ?? DEFAULT_HITS);
        if (hits.length === 0) {
          return `(no passages match "${query}"). Try other words, or read a document listed in the instructions.`;
        }

        return hits.map((h) => passageBlock(h.passage.row, h.passage.title, HIT_CHARS)).join("\n\n");
      },
    }),
    read_knowledge: defineTool({
      description: "Read the knowledge base in full: a passage with its neighbors (passage: 12 for [K12]), or a whole document from the start (document: 3 for #3).",
      input: z.object({
        passage: z.number().int().nullish().describe("Passage id, e.g. 12 for [K12]"),
        document: z.number().int().nullish().describe("Document id, e.g. 3 for #3"),
      }),
      run: async ({ passage, document }) => readKnowledge(projectId, passage ?? null, document ?? null),
    }),
  };
}

function readKnowledge(projectId: number, passageId: number | null, documentId: number | null): string {
  const anchor = passageId === null ? null : passageById(passageId);
  const docId = anchor?.documentId ?? documentId;
  const doc = docId === null ? undefined : documentById(docId);
  if (!doc || doc.projectId !== projectId) {
    return passageId !== null ? `Error: no passage K${passageId}.` : `Error: no document #${documentId}.`;
  }

  const rows = passagesOf(doc.id);
  const from = anchor ? Math.max(0, anchor.position - NEIGHBORS) : 0;
  const shown: string[] = [];
  let used = 0;
  let next = from;

  for (; next < rows.length; next++) {
    if (anchor && next > anchor.position + NEIGHBORS) {
      break;
    }

    const block = passageBlock(rows[next], doc.title, READ_CHARS);
    if (used + block.length > READ_CHARS && shown.length > 0) {
      break;
    }

    shown.push(block);
    used += block.length;
  }

  const rest = rows.length - next;
  const more = !anchor && rest > 0 ? `\n\n… ${rest} more passages: read_knowledge with passage ${rows[next].id} continues.` : "";
  return `# #${doc.id} ${doc.title} (${rows.length} passages)\n\n${shown.join("\n\n")}${more}`;
}

// "[K12] Payments spec › Refunds\n<text>", the text cut at `max` characters.
function passageBlock(row: PassageRow, title: string, max: number): string {
  const text = row.text.length > max ? `${row.text.slice(0, max)}…` : row.text;
  return `[K${row.id}] ${passageLabel(title, row.heading)}\n${text}`;
}

// "Refunds; Chargebacks; Limits": a document's first-level sections.
function topSections(documentId: number): string {
  const tops = [...new Set(passagesOf(documentId).map((p) => p.heading.split(BREADCRUMB)[0]).filter(Boolean))];
  const shown = tops.slice(0, MAX_LISTED_HEADINGS).join("; ");
  return tops.length > MAX_LISTED_HEADINGS ? `${shown}; …` : shown;
}

// --- helpers -----------------------------------------------------------------

function view(d: KbDocument, passages: number, embedded: number): DocumentView {
  return { id: d.id, title: d.title, format: d.format, source: d.source, role: d.role, sourcePath: d.sourcePath, bytes: d.bytes, passages, embedded, updatedAt: d.updatedAt };
}

function passageView(row: PassageRow, title: string, score: number): PassageView {
  return { id: row.id, documentId: row.documentId, title, heading: row.heading, text: row.text, score };
}

// The document's "# Title", if it has one; a "## Section" isn't a title.
function firstHeading(markdown: string): string | null {
  const line = markdown.split("\n").find((l) => TITLE.test(l));
  return line ? TITLE.exec(line)![1].slice(0, MAX_TITLE) : null;
}

function roleOf(fileName: string, title: string): DocRole {
  return GUIDE_NAME.test(fileName) || GUIDE_NAME.test(title) ? DocRole.Guide : DocRole.Reference;
}

function hashOf(bytes: Buffer): string {
  return contentHash(bytes.toString("latin1"));
}

function requireProject(projectId: number) {
  const project = projectById(projectId);
  if (!project) {
    throw new InputError("Unknown project");
  }

  return project;
}

// The document, if it belongs to the project. Ids come from the browser.
function ownDocument(projectId: number, id: number): KbDocument {
  const doc = documentById(id);
  if (!doc || doc.projectId !== projectId) {
    throw new InputError("Unknown document");
  }

  return doc;
}

function normalize(v: Float32Array): void {
  const norm = Math.sqrt(dot(v, v)) || 1;
  for (let i = 0; i < v.length; i++) {
    v[i] /= norm;
  }
}

function dot(a: Float32Array, b: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < a.length && i < b.length; i++) {
    sum += a[i] * b[i];
  }

  return sum;
}
