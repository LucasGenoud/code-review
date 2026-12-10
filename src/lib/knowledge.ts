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
