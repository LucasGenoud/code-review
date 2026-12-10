import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ProviderKind } from "@/lib/domain";
import { DocRole, DocSource, KnowledgeJob, SearchMode } from "@/lib/knowledge";
import type * as Knowledge from "./knowledge";

// The knowledge base on a temporary repository: parsing, passages, word
// search without an embedding model, then hybrid search against a fake
// /embeddings server whose vectors count words (see semanticIndex.test).

const DIMENSIONS = 64;
const POLL_MS = 20;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "prr-knowledge-"));
let server: http.Server;
let kb: typeof Knowledge;
let projectId: number;
let otherProjectId: number;
let providers: typeof import("./providers");
let settings: typeof import("./settings");
let embedRequests = 0;
// Model and texts of every /embeddings request.
const embedCalls: { model: string; input: string[] }[] = [];

function fakeVector(text: string): number[] {
  const v = new Array<number>(DIMENSIONS).fill(0);
  for (const w of text.toLowerCase().match(/[a-z]{3,}/g) ?? []) {
    let h = 0;
    for (const c of w) {
      h = (h * 31 + c.charCodeAt(0)) % DIMENSIONS;
    }
    v[h] += 1;
  }
  return v;
}

const SPEC = `# Payments spec

Payments go through the gateway.

## Refunds

Refunds above 500 EUR need a second approver.

### Partial refunds

A partial refund never exceeds the captured amount.

\`\`\`ts
// headings inside code are not sections
# not a heading
\`\`\`

## Chargebacks

Chargebacks freeze the merchant balance.
`;

const REPO_FILES: Record<string, string> = {
  "docs/adr/001-ids.md": "# ADR 1: identifiers\n\nUse UUIDv7 for every new table key.",
  "docs/style.md": "# Style\n\nErrors are returned as problem+json.",
  "src/app.ts": "export const app = 1;\n",
};

beforeAll(async () => {
  server = http.createServer(async (req, res) => {
    let body = "";
    for await (const part of req) {
      body += part;
    }

    const { input, model } = JSON.parse(body) as { input: string[]; model: string };
    embedRequests++;
    embedCalls.push({ model, input });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: input.map((t, index) => ({ index, embedding: fakeVector(t) })), usage: { prompt_tokens: input.length, total_tokens: input.length } }));
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));

  const repo = path.join(tmp, "repo");
  for (const [name, text] of Object.entries(REPO_FILES)) {
    fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
    fs.writeFileSync(path.join(repo, name), text);
  }
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  execFileSync("git", ["add", "."], { cwd: repo });
  const other = path.join(tmp, "other");
  fs.mkdirSync(other);
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: other });

  process.env.DATA_DIR = path.join(tmp, "data");
  process.env.REPO_ROOT = tmp;
  providers = await import("./providers");
  settings = await import("./settings");
  const projects = await import("./projects");
  kb = await import("./knowledge");
  projectId = (await projects.addProject(repo)).id;
  otherProjectId = (await projects.addProject(other)).id;
});

afterAll(() => {
  server.close();
});

async function embedded() {
  while (kb.knowledgeStatus(projectId).job === KnowledgeJob.Embedding) {
    await new Promise((r) => setTimeout(r, POLL_MS));
  }

  return kb.knowledgeStatus(projectId);
}

describe("documents", () => {
  it("splits a document into passages at its headings", async () => {
    const doc = await kb.addPasted(projectId, { title: "Payments spec", text: SPEC });
    const { passages } = kb.documentDetail(projectId, doc.id);

    expect(doc.source).toBe(DocSource.Paste);
    expect(passages.map((p) => p.heading)).toEqual([
      "Payments spec",
      "Payments spec › Refunds",
      "Payments spec › Refunds › Partial refunds",
      "Payments spec › Chargebacks",
    ]);
    expect(passages[2].text).toContain("# not a heading");
  });

  it("packs long sections into several passages, repeating a short last paragraph", async () => {
    const paragraphs = Array.from({ length: 12 }, (_, i) => `Paragraph ${i}: ${"word ".repeat(40)}`);
    const doc = await kb.addPasted(projectId, { title: "Long", text: `# Long\n\n${paragraphs.join("\n\n")}` });
    const { passages } = kb.documentDetail(projectId, doc.id);

    expect(passages.length).toBeGreaterThan(1);
    expect(passages.every((p) => p.text.length <= 2_000)).toBe(true);
    const lastOfFirst = passages[0].text.split("\n\n").at(-1)!;
    expect(passages[1].text.startsWith(lastOfFirst)).toBe(true);
    kb.removeKnowledgeDoc(projectId, doc.id);
  });

  it("titles a document by its # heading, else its file name", async () => {
    const doc = await kb.addUpload(projectId, "notes.md", Buffer.from("## Setup\n\nRun npm ci."));

    expect(doc.title).toBe("notes");
    kb.removeKnowledgeDoc(projectId, doc.id);
  });

  it("uploads a Word file under its first heading", async () => {
    const bytes = fs.readFileSync(path.join(__dirname, "..", "drivers", "fixtures", "refunds.docx"));
    const doc = await kb.addUpload(projectId, "refunds.docx", bytes);

    expect(doc.title).toBe("Refund policy");
    expect(doc.passages).toBe(2);
    expect(kb.documentDetail(projectId, doc.id).passages[1].heading).toBe("Refund policy › Partial refunds");
    kb.removeKnowledgeDoc(projectId, doc.id);
  });

  it("refuses unsupported files and foreign documents", async () => {
    await expect(kb.addUpload(projectId, "logo.png", Buffer.from("x"))).rejects.toThrow("logo.png: Unsupported file type");
    const doc = kb.listDocuments(projectId)[0];
    expect(() => kb.removeKnowledgeDoc(otherProjectId, doc.id)).toThrow("Unknown document");
    expect(() => kb.passageDetail(otherProjectId, kb.documentDetail(projectId, doc.id).passages[0].id)).toThrow("No passage");
  });

  it("imports repository documents, then only what changed", async () => {
    const first = await kb.importFromRepo(projectId, "docs/**/*.md");
    expect(first).toEqual({ added: 2, updated: 0, unchanged: 0, failed: [] });

    fs.writeFileSync(path.join(tmp, "repo", "docs/style.md"), "# Style\n\nErrors are returned as problem+json with a trace id.");
    const second = await kb.importFromRepo(projectId, "docs/**/*.md");
    expect(second).toEqual({ added: 0, updated: 1, unchanged: 1, failed: [] });
    expect(kb.listDocuments(projectId).filter((d) => d.source === DocSource.Repo)).toHaveLength(2);
  });

  it("takes globs separated by commas or lines", async () => {
    expect(await kb.importFromRepo(projectId, "docs/adr/*.md, docs/style.md")).toEqual({ added: 0, updated: 0, unchanged: 2, failed: [] });
    expect(await kb.importFromRepo(projectId, "docs/adr/*.md\ndocs/style.md")).toEqual({ added: 0, updated: 0, unchanged: 2, failed: [] });
  });
});

describe("search", () => {
  it("finds passages by their words without an embedding model", async () => {
    const hits = await kb.searchKnowledge(projectId, "Who approves large refunds?", 3);

    expect(kb.knowledgeStatus(projectId).semantic).toBe(false);
    expect(hits[0].heading).toBe("Payments spec › Refunds");
    expect(hits[0].text).toContain("second approver");
  });

  it("embeds passages in the background and fuses meaning with words", async () => {
    const providerId = providers.saveProvider({ name: "fake", kind: ProviderKind.Compatible, baseUrl: `http://localhost:${(server.address() as AddressInfo).port}/v1`, apiKey: "" });
    await providers.setEmbeddingModel({ providerId, model: "fake-embed", queryPrefix: "" });
    kb.embedKnowledge(projectId);
    const status = await embedded();

    expect(status.job).toBe(KnowledgeJob.Idle);
    expect(status.embedded).toBe(status.passages);

    const hits = await kb.searchKnowledge(projectId, "merchant balance frozen", 2);
    expect(hits[0].heading).toBe("Payments spec › Chargebacks");
  });

  it("embeds only new passages", async () => {
    embedRequests = 0;
    await kb.addPasted(projectId, { title: "Glossary", text: "Captured amount: money taken from the card." });
    await embedded();

    // One batch for the new passage.
    expect(embedRequests).toBe(1);
  });
});

describe("retrieval settings", () => {
  it("embeds with its own model and instructions", async () => {
    const original = settings.getRagSettings();
    const providerId = providers.saveProvider({ name: "harrier", kind: ProviderKind.Compatible, baseUrl: `http://localhost:${(server.address() as AddressInfo).port}/v1`, apiKey: "" });
    const saved = await kb.saveRetrieval({ ...original, providerId, model: "harrier-fake", queryPrefix: "Instruct: docs\nQuery: ", documentPrefix: "doc: " });
    const status = await embedded();
    embedCalls.length = 0;
    await kb.searchKnowledge(projectId, "merchant balance", 1);

    expect(saved).toEqual({ dimensions: DIMENSIONS, resplit: 0 });
    expect(status).toMatchObject({ model: "harrier-fake", embedded: status.passages });
    expect(embedCalls).toEqual([{ model: "harrier-fake", input: ["Instruct: docs\nQuery: merchant balance"] }]);

    // A new document instruction re-embeds every passage with it.
    await kb.saveRetrieval({ ...settings.getRagSettings(), documentPrefix: "passage: " });
    await embedded();
    embedCalls.length = 0;
    await kb.saveRetrieval({ ...settings.getRagSettings(), documentPrefix: "doc: " });
    await embedded();
    // Saving probes the model once with a code snippet.
    const texts = embedCalls.flatMap((c) => c.input).filter((t) => !t.startsWith("function"));
    expect(texts.length).toBe(status.passages);
    expect(texts.every((t) => t.startsWith("doc: "))).toBe(true);
  });

  it("re-splits documents at a new passage size", async () => {
    const original = settings.getRagSettings();
    const paragraphs = Array.from({ length: 4 }, (_, i) => `Paragraph ${i} ${"about refunds ".repeat(20)}`);
    const policy = await kb.addPasted(projectId, { title: "Policy", text: paragraphs.join("\n\n") });
    const before = (await embedded()).passages;
    const saved = await kb.saveRetrieval({ ...original, passageChars: 300, overlapChars: 0 });
    const after = await embedded();

    expect(saved.resplit).toBe(kb.listDocuments(projectId).length + kb.listDocuments(otherProjectId).length);
    expect(after.passages).toBeGreaterThan(before);
    expect(after.embedded).toBe(after.passages);

    await kb.saveRetrieval(original);
    expect((await embedded()).passages).toBe(before);
    kb.removeKnowledgeDoc(projectId, policy.id);
  });

  it("searches by words only without calling the model", async () => {
    const original = settings.getRagSettings();
    await kb.saveRetrieval({ ...original, searchMode: SearchMode.Words });
    embedRequests = 0;
    const hits = await kb.searchKnowledge(projectId, "second approver", 1);

    expect(kb.knowledgeStatus(projectId)).toMatchObject({ semantic: false, model: null });
    expect(hits[0].text).toContain("second approver");
    expect(embedRequests).toBe(0);

    await kb.saveRetrieval(original);
    await embedded();
  });

  it("refuses an own provider without a model", async () => {
    const original = settings.getRagSettings();
    await expect(kb.saveRetrieval({ ...original, providerId: original.providerId ?? 1, model: " " })).rejects.toThrow("Enter the embedding model id");
  });
});

describe("assistant", () => {
  it("lists documents with their sections for the instructions", () => {
    const text = kb.knowledgeContext(projectId, 10_000);

    expect(text).toMatch(/- #\d+ Payments spec \(markdown, 4 passages\): Payments spec/);
    expect(text).toContain("ADR 1: identifiers");
  });

  it("attaches relevant passages to a question", async () => {
    const seed = await kb.knowledgeSeed(projectId, "Which key type do new tables use?", 5_000, 4, null);

    expect(seed).toMatch(/^\[K\d+\] ADR 1: identifiers\n/);
    expect(seed).toContain("UUIDv7");
  });

  it("marks coding guides by name and seeds them apart", async () => {
    const style = kb.listDocuments(projectId).find((d) => d.title === "Style")!;
    const adr = kb.listDocuments(projectId).find((d) => d.title === "ADR 1: identifiers")!;
    const guides = await kb.knowledgeSeed(projectId, "How are errors returned for new tables?", 5_000, 4, DocRole.Guide);

    expect(style.role).toBe(DocRole.Guide);
    expect(adr.role).toBe(DocRole.Reference);
    expect(guides).toContain("problem+json");
    expect(guides).not.toContain("UUIDv7");
    expect(kb.knowledgeContext(projectId, 10_000, DocRole.Guide)).toMatch(/^- #\d+ Style \(markdown, 1 passages?, coding guide\)/);
  });

  it("changes a document's role", () => {
    const adr = kb.listDocuments(projectId).find((d) => d.title === "ADR 1: identifiers")!;
    kb.setKnowledgeRole(projectId, adr.id, DocRole.Guide);

    expect(kb.listDocuments(projectId).find((d) => d.id === adr.id)!.role).toBe(DocRole.Guide);
    expect(() => kb.setKnowledgeRole(otherProjectId, adr.id, DocRole.Reference)).toThrow();
    kb.setKnowledgeRole(projectId, adr.id, DocRole.Reference);
  });

  it("opens a cited passage with its neighbors", async () => {
    const spec = kb.listDocuments(projectId).find((d) => d.title === "Payments spec")!;
    const ids = kb.documentDetail(projectId, spec.id).passages.map((p) => p.id);
    const second = kb.passageDetail(projectId, ids[1]);

    expect(second).toMatchObject({ position: 2, total: ids.length, previous: ids[0], next: ids[2] });
    expect(kb.passageDetail(projectId, ids[0]).previous).toBeNull();
    expect(() => kb.passageDetail(otherProjectId, ids[0])).toThrow(`No passage K${ids[0]}`);
  });

  it("searches and reads through tools, citing passages as [K<id>]", async () => {
    const tools = kb.knowledgeTools(projectId);
    const found = String(await tools.search_knowledge.run({ query: "partial refund captured", limit: 1 }));
    const id = Number(/\[K(\d+)\]/.exec(found)![1]);
    const read = String(await tools.read_knowledge.run({ passage: id }));

    expect(found).toContain("Partial refunds");
    expect(read).toContain("Refunds above 500 EUR");
    expect(read).toContain("Chargebacks freeze");
    expect(await tools.read_knowledge.run({ passage: 999_999 })).toBe("Error: no passage K999999.");
    expect(kb.knowledgeTools(otherProjectId)).toEqual({});
  });

  it("forgets deleted documents", async () => {
    for (const d of kb.listDocuments(projectId)) {
      kb.removeKnowledgeDoc(projectId, d.id);
    }

    expect(await kb.searchKnowledge(projectId, "refund", 3)).toEqual([]);
    expect(kb.hasKnowledge(projectId)).toBe(false);
  });
});
