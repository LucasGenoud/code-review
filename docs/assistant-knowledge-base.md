# Assistant + knowledge base

Status: implemented (v1). This document is the feature proposal and its
design record.

## Problem

"Ask the codebase" only knows the code. Teams also keep what the code
should do outside it: specs, ADRs, API contracts, style guides, runbooks,
security policies. When the developer asks the chat to plan or implement
something, it can't check the requirements; when the reviewer runs, its
rules are generic or hand-written, not derived from the team's own
standards.

## Proposal

1. **Rename** "Ask the codebase" to **Assistant** and make it the
   project's primary entry point.
2. Add a per-project **knowledge base** (KB): documents in many formats,
   parsed to Markdown, chunked by structure, embedded, searched with
   hybrid retrieval.
3. The Assistant **consults the KB**: retrieved passages ride on each
   question, tools search and read it, a new **Implement** mode turns
   requirements into code that follows the codebase's patterns.
4. **Generate review rules from the KB**: the model extracts checkable
   rules from the documents; they arrive as suggested rule changes, each
   citing its source passage, accepted or rejected one by one.

```
 upload / paste / import from repo
        │
        ▼
 parse (md, txt, html, pdf, docx, csv, json, yaml, code) ─► Markdown
        │
        ▼
 chunk at headings (~1,500 chars, breadcrumb "Spec › Refunds › Partial")
        │                         │
        ▼                         ▼
 kb_chunks.text ── BM25 ──┐   /embeddings ─► kb_chunks.vector
                          ├─ RRF fusion ─► passages [K12]
 query ───────────────────┘
        │
        ├─► Assistant: seed passages + search_knowledge / read_knowledge
        └─► Rules: extract per document ─► consolidate ─► rule_changes
```

## Knowledge base

**Sources**
- Upload files (drag and drop, several at once, 25 MB each).
- Paste text (title + Markdown).
- Import from the repository: a glob, e.g. `docs/**/*.md`, ADRs, README.
  Re-importing updates changed files.

**Formats**: Markdown, plain text, HTML, PDF (text layer, one section per
page), Word (.docx, headings and tables kept), CSV (one line per row with
its column names), JSON, YAML, source code (fenced).

**Chunking**: Markdown headings split sections; each chunk keeps the
heading path as a breadcrumb, which is embedded with it so a passage
about "partial" knows it is about refunds. Paragraphs pack up to
~1,500 characters; code blocks and tables stay whole when they fit.

**Retrieval**: hybrid. BM25 over chunk words works with no embedding
model; with one (Settings → Semantic search), cosine similarity is fused
with BM25 by reciprocal rank fusion. Embedding runs in the background
after each upload; changing the embedding model re-embeds on demand.

**Settings → Knowledge base** (app-wide):

- Embedding: the code search model, or its own provider and model, e.g.
  microsoft/harrier-oss-v1-0.6b on vLLM or TEI. A query instruction
  (Harrier, Qwen3, E5 need one; a documentation-retrieval preset is
  given) and a document instruction (nomic, E5). Vectors are stored per
  model and document instruction, so changing either re-embeds.
  Requests carry a configurable number of passages.
- Passages: size and overlap. Changing them re-splits every document
  from its stored text; passage ids change.
- Search: words + meaning, words only, or meaning only; minimum
  similarity; passages attached per question, and in Docs mode.

**Citations**: [K12] and [K12, K14] in answers become chips; answers
list cited passages under Sources; knowledge tool calls list the
passages they returned. A chip opens the passage sheet: text, previous
and next passage, and the document on the Knowledge page scrolled to it.

**UI**: Project → Knowledge. Document list (format, size, passages,
status), preview of the parsed Markdown, delete, search box to test
retrieval, "Generate review rules".

## Assistant

- Route `/projects/:id/assistant` (old `/ask` links redirect).
- Project page: a primary "Assistant" button and an ask box that opens a
  new conversation with the question.
- System prompt gains a **Knowledge base** section: the document list and
  how to use it: the KB states intended behavior (requirements,
  conventions, decisions), the code states current behavior; cite
  passages as [K12]; report conflicts between them instead of picking one
  silently.
- Each question carries the top KB passages ("Likely relevant
  knowledge"), next to the retrieved code.
- Tools: `search_knowledge(query)`, `read_knowledge(passage | document)`.
- **Implement** mode: gather requirements from the KB, find the hook
  points and an existing feature to imitate, then write the change as
  complete code per file, with a requirements checklist mapping each
  requirement to code, tests, and open questions.
- **Docs** mode (classic RAG): the documents are the subject. Twice the
  passages per question, no retrieved code; answers cite every statement,
  flag conflicts between documents, and say when nothing covers the
  question. Code is read only when asked.
- **Coding guides**: a document's role is Reference or Guide. Files and
  titles like AGENTS.md, CONTRIBUTING, style or conventions start as
  guides; a switch on the Knowledge page changes it. Plan and Implement
  get a "Coding guides" section, guide passages seeded apart from the
  rest, and end with **Guides applied**.
- Explorer sub-agents get the knowledge tools and check specs and guides
  when their assignment touches them.
- Answers show cited passages as chips; clicking opens the passage.

## Rules from the knowledge base

1. Per document, in windows that fit the model: extract rules a reviewer
   can check on a diff (concrete, observable, one concern each), with the
   passages that state them. Skip goals, process and anything not visible
   in code.
2. Consolidate: merge duplicates across documents, drop rules the
   project's current rules already cover, pick a category and severity.
3. Store as suggested rule changes (kind "add") with their sources. The
   Rules page shows "from Payments spec › Refunds [K12]".
4. Accept for this project, accept for all projects, or reject.

## Data

```
kb_documents  id, project_id, title, format, source, role, source_path,
              bytes, hash, text (parsed Markdown), created_at, updated_at
kb_chunks     id, document_id, project_id, position, heading, text,
              model, vector (Float32, null until embedded)
rule_changes  + sources (JSON: [{ passage, documentId, title, heading }])
```

## Out of scope for v1

- Global (cross-project) knowledge bases.
- OCR of scanned PDFs and images.
- URL crawling and connectors (Confluence, Notion, Google Drive).
- Using the KB inside the review run itself (rules carry it instead).
