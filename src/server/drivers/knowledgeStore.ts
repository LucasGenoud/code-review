import { and, asc, count, desc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import type { DocRole } from "@/lib/knowledge";
import { getDb } from "./db";
import { kbChunks, kbDocuments, type KbDocument } from "./schema";

// Knowledge base documents and their passages. Vectors are stored as
// Float32 bytes, tagged with the embedding model that made them.

export type DocumentInput = Omit<typeof kbDocuments.$inferInsert, "id" | "createdAt" | "updatedAt">;
export type PassageInput = { heading: string; text: string };
export type PassageRow = { id: number; documentId: number; position: number; heading: string; text: string; model: string | null; vector: Float32Array | null };
export type DocumentStats = { documentId: number; passages: number; embedded: number };

// SQLite caps bound parameters per statement; inserts go in batches.
const INSERT_BATCH = 100;

export function documentsFor(projectId: number): KbDocument[] {
  return getDb().select().from(kbDocuments).where(eq(kbDocuments.projectId, projectId)).orderBy(desc(kbDocuments.updatedAt), desc(kbDocuments.id)).all();
}

export function documentById(id: number): KbDocument | undefined {
  return getDb().select().from(kbDocuments).where(eq(kbDocuments.id, id)).get();
}

// The repository-imported document of a path, to update it on re-import.
export function documentAt(projectId: number, sourcePath: string): KbDocument | undefined {
  return getDb()
    .select()
    .from(kbDocuments)
    .where(and(eq(kbDocuments.projectId, projectId), eq(kbDocuments.sourcePath, sourcePath)))
    .get();
}

// Inserts a document, or replaces document `id`, with its passages.
export function saveDocument(id: number | null, doc: DocumentInput, passages: PassageInput[]): number {
  return getDb().transaction((tx) => {
    let docId = id;
    if (docId === null) {
      docId = tx.insert(kbDocuments).values(doc).returning({ id: kbDocuments.id }).get().id;
    } else {
      tx.update(kbDocuments).set({ ...doc, updatedAt: new Date() }).where(eq(kbDocuments.id, docId)).run();
      tx.delete(kbChunks).where(eq(kbChunks.documentId, docId)).run();
    }

    const rows = passages.map((p, position) => ({ documentId: docId, projectId: doc.projectId, position, heading: p.heading, text: p.text }));
    for (let i = 0; i < rows.length; i += INSERT_BATCH) {
      tx.insert(kbChunks).values(rows.slice(i, i + INSERT_BATCH)).run();
    }

    return docId;
  });
}

export function renameDocument(id: number, title: string): void {
  getDb().update(kbDocuments).set({ title, updatedAt: new Date() }).where(eq(kbDocuments.id, id)).run();
}

export function setDocumentRole(id: number, role: DocRole): void {
  getDb().update(kbDocuments).set({ role }).where(eq(kbDocuments.id, id)).run();
}

export function deleteDocument(id: number): void {
  getDb().delete(kbDocuments).where(eq(kbDocuments.id, id)).run();
}

// Passages and those embedded with `model`, per document.
export function documentStats(projectId: number, model: string | null): DocumentStats[] {
  const embedded = model === null ? sql<number>`0` : sql<number>`sum(case when ${kbChunks.model} = ${model} then 1 else 0 end)`;
  return getDb()
    .select({ documentId: kbChunks.documentId, passages: count(), embedded })
    .from(kbChunks)
    .where(eq(kbChunks.projectId, projectId))
    .groupBy(kbChunks.documentId)
    .all()
    .map((r) => ({ ...r, embedded: Number(r.embedded ?? 0) }));
}

// Every passage of the project, in document order.
export function passagesFor(projectId: number): PassageRow[] {
  return getDb()
    .select()
    .from(kbChunks)
    .where(eq(kbChunks.projectId, projectId))
    .orderBy(asc(kbChunks.documentId), asc(kbChunks.position))
    .all()
    .map(toRow);
}

export function passagesOf(documentId: number): PassageRow[] {
  return getDb().select().from(kbChunks).where(eq(kbChunks.documentId, documentId)).orderBy(asc(kbChunks.position)).all().map(toRow);
}

export function passageById(id: number): PassageRow | undefined {
  const row = getDb().select().from(kbChunks).where(eq(kbChunks.id, id)).get();
  return row && toRow(row);
}

// Passages without a vector of `model`, at most `limit`.
export function unembedded(projectId: number, model: string, limit: number): PassageRow[] {
  return getDb()
    .select()
    .from(kbChunks)
    .where(and(eq(kbChunks.projectId, projectId), or(isNull(kbChunks.model), ne(kbChunks.model, model))))
    .orderBy(asc(kbChunks.id))
    .limit(limit)
    .all()
    .map(toRow);
}

export function countUnembedded(projectId: number, model: string): number {
  return getDb()
    .select({ n: count() })
    .from(kbChunks)
    .where(and(eq(kbChunks.projectId, projectId), or(isNull(kbChunks.model), ne(kbChunks.model, model))))
    .get()!.n;
}

// Stores vectors of `model` for the given passages, in one transaction.
export function setVectors(model: string, vectors: { id: number; vector: Float32Array }[]): void {
  getDb().transaction((tx) => {
    for (const v of vectors) {
      const bytes = Buffer.from(v.vector.buffer, v.vector.byteOffset, v.vector.byteLength);
      tx.update(kbChunks).set({ model, vector: bytes }).where(eq(kbChunks.id, v.id)).run();
    }
  });
}

export function documentsByIds(ids: number[]): KbDocument[] {
  if (ids.length === 0) {
    return [];
  }

  return getDb().select().from(kbDocuments).where(inArray(kbDocuments.id, ids)).all();
}

function toRow(r: typeof kbChunks.$inferSelect): PassageRow {
  return {
    id: r.id,
    documentId: r.documentId,
    position: r.position,
    heading: r.heading,
    text: r.text,
    model: r.model,
    // Copy: the row's buffer may share a pool and be misaligned for Float32.
    vector: r.vector ? new Float32Array(new Uint8Array(r.vector).buffer) : null,
  };
}
