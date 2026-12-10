// Knowledge base state, shared by server and UI. Client-safe.

// What a document was parsed from.
export enum DocFormat {
  Markdown = "markdown",
  Text = "text",
  Html = "html",
  Pdf = "pdf",
  Docx = "docx",
  Csv = "csv",
  Json = "json",
  Yaml = "yaml",
  Code = "code",
}

// How a document entered the knowledge base.
export enum DocSource {
  Upload = "upload",
  Paste = "paste",
  // A repository file, kept in sync on re-import.
  Repo = "repo",
}

// What a document is for. Guides (style guides, conventions, AGENTS.md)
// are applied whenever the Assistant plans or writes code; references
// (specs, ADRs, policies) are consulted when a question touches them.
export enum DocRole {
  Reference = "reference",
  Guide = "guide",
}

export enum KnowledgeJob {
  Idle = "idle",
  Embedding = "embedding",
  Failed = "failed",
}

// How search ranks passages.
export enum SearchMode {
  // Words (BM25) and meaning (embeddings), fused.
  Hybrid = "hybrid",
  Words = "words",
  // Meaning only; words until passages are embedded.
  Meaning = "meaning",
}

export const SEARCH_MODE_LABELS: Record<SearchMode, string> = {
  [SearchMode.Hybrid]: "Words + meaning",
  [SearchMode.Words]: "Words only",
  [SearchMode.Meaning]: "Meaning only",
};

// Retrieval settings of the knowledge base, app-wide (Settings → Knowledge
// base). Changing the passage size re-splits every document; changing the
// model or the document instruction re-embeds every passage.
export type RagSettings = {
  // Embedding provider; null = the code search model (Settings → Semantic search).
  providerId: number | null;
  model: string;
  // Prepended to search queries, e.g. Harrier's "Instruct: …\nQuery: ".
  queryPrefix: string;
  // Prepended to passages when embedding; most models want none.
  documentPrefix: string;
  // Passages per /embeddings request; some servers cap it.
  batchSize: number;
  passageChars: number;
  // A short last paragraph up to this size repeats in the next passage.
  overlapChars: number;
  searchMode: SearchMode;
  // Cosine similarity under which a passage found only by meaning is dropped.
  minSimilarity: number;
  // Passages attached to each question; Docs mode gets docsPassages.
  questionPassages: number;
  docsPassages: number;
};

// Instruction-aware embedding models (Harrier, Qwen3, E5) rank documents
// for a task stated on the query; documents get no instruction.
export const DOC_QUERY_INSTRUCTION = "Instruct: Given a question about a software project, retrieve the documentation passages that answer it\nQuery: ";

export const RAG_LIMITS = {
  batchSize: { min: 1, max: 512 },
  passageChars: { min: 300, max: 8_000 },
  overlapChars: { min: 0, max: 2_000 },
  minSimilarity: { min: 0, max: 1 },
  questionPassages: { min: 0, max: 20 },
  docsPassages: { min: 1, max: 30 },
} as const;

export const DOC_FORMAT_LABELS: Record<DocFormat, string> = {
  [DocFormat.Markdown]: "Markdown",
  [DocFormat.Text]: "Text",
  [DocFormat.Html]: "HTML",
  [DocFormat.Pdf]: "PDF",
  [DocFormat.Docx]: "Word",
  [DocFormat.Csv]: "CSV",
  [DocFormat.Json]: "JSON",
  [DocFormat.Yaml]: "YAML",
  [DocFormat.Code]: "Code",
};

// File picker filter: the extensions the parser reads.
export const DOC_ACCEPT = ".md,.markdown,.mdx,.txt,.rst,.adoc,.html,.htm,.pdf,.docx,.csv,.tsv,.json,.yaml,.yml,.ts,.tsx,.js,.py,.java,.go,.rs,.sql,.proto,.graphql";

export type DocumentView = {
  id: number;
  title: string;
  format: DocFormat;
  source: DocSource;
  role: DocRole;
  // Repository path or uploaded file name; null when pasted.
  sourcePath: string | null;
  bytes: number;
  passages: number;
  // Passages with a vector for the current embedding model.
  embedded: number;
  updatedAt: Date;
};

export type KnowledgeStatus = {
  // False when no embedding model is set: search is by words only.
  semantic: boolean;
  job: KnowledgeJob;
  done: number;
  total: number;
  error: string | null;
  passages: number;
  embedded: number;
  // Embedding model in use; null = search by words only.
  model: string | null;
};

// One search hit, cited in answers as [K<id>].
export type PassageView = {
  id: number;
  documentId: number;
  title: string;
  // Heading path inside the document, e.g. "Refunds › Partial refunds".
  heading: string;
  text: string;
  score: number;
};

// A cited passage with its place in the document, to step through it.
export type PassageDetail = PassageView & { position: number; total: number; previous: number | null; next: number | null };

// Citations in an answer, not already links: "[K12]", "[K12, K14]", "[K12; K14]".
export const PASSAGE_CITATION = /\[(K\d+(?:\s*[,;]\s*K\d+)*)\](?!\()/g;
const PASSAGE_ID = /K(\d+)/g;

// "K12, K14" → [12, 14].
export function passageIds(group: string): number[] {
  return [...group.matchAll(PASSAGE_ID)].map((m) => Number(m[1]));
}

// Passage ids an answer cites, in order, once each.
export function citedPassages(text: string): number[] {
  return [...new Set([...text.matchAll(PASSAGE_CITATION)].flatMap((m) => passageIds(m[1])))];
}

// Rule generation from the knowledge base, run in the background.
export enum RulesJobPhase {
  Idle = "idle",
  Reading = "reading",
  Consolidating = "consolidating",
  Done = "done",
  Failed = "failed",
}

export type RulesJobStatus = {
  phase: RulesJobPhase;
  // Document windows read so far, of all.
  done: number;
  total: number;
  // Suggested rules stored by the last run.
  proposed: number;
  error: string | null;
};

const BREADCRUMB = " › ";

// Where a passage sits: "Payments spec › Refunds". The title shows once
// when the heading path already starts with it (a document's own # title).
export function passageLabel(title: string, heading: string): string {
  if (!heading || heading === title || heading.startsWith(`${title}${BREADCRUMB}`)) {
    return heading || title;
  }

  return title ? `${title}${BREADCRUMB}${heading}` : heading;
}
