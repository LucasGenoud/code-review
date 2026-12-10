"use server";

import { connection } from "next/server";
import { refresh } from "next/cache";
import * as knowledge from "@/server/services/knowledge";
import * as knowledgeRules from "@/server/services/knowledgeRules";
import type { DocRole } from "@/lib/knowledge";
import { attempt } from "../result";

// Passages the Knowledge page's search box shows.
const SEARCH_HITS = 8;

// Knowledge base API: documents, search, embedding progress, and rule
// generation. Uploads go through POST /api/projects/[id]/knowledge.

export type { ImportSummary } from "@/server/services/knowledge";
export type { DocumentView, KnowledgeStatus, PassageView, RulesJobStatus } from "@/lib/knowledge";

export async function listDocuments(projectId: number) {
  await connection();
  return knowledge.listDocuments(projectId);
}

export async function knowledgeStatus(projectId: number) {
  await connection();
  return knowledge.knowledgeStatus(projectId);
}

export async function addPastedDocument(projectId: number, input: { title: string; text: string }) {
  const result = await attempt(() => knowledge.addPasted(projectId, input));
  refresh();
  return result;
}

// Repository files matching globs, e.g. "docs/**/*.md". Re-import updates changed files.
export async function importRepoDocuments(projectId: number, globs: string) {
  const result = await attempt(() => knowledge.importFromRepo(projectId, globs));
  refresh();
  return result;
}

export async function renameDocument(projectId: number, id: number, title: string) {
  const result = await attempt(() => knowledge.renameKnowledgeDoc(projectId, id, title));
  refresh();
  return result;
}

// Guide: Plan and Implement follow it when writing code.
export async function setDocumentRole(projectId: number, id: number, role: DocRole) {
  const result = await attempt(() => knowledge.setKnowledgeRole(projectId, id, role));
  refresh();
  return result;
}

export async function removeDocument(projectId: number, id: number) {
  const result = await attempt(() => knowledge.removeKnowledgeDoc(projectId, id));
  refresh();
  return result;
}

// Parsed Markdown and passages, for the preview.
export async function documentDetail(projectId: number, id: number) {
  return attempt(() => knowledge.documentDetail(projectId, id));
}

// A passage cited as [K12] in an answer.
export async function passageDetail(projectId: number, id: number) {
  return attempt(() => knowledge.passageDetail(projectId, id));
}

export async function searchKnowledge(projectId: number, query: string) {
  return attempt(() => knowledge.searchKnowledge(projectId, query, SEARCH_HITS));
}

// Embeds passages missing a vector of the current embedding model.
export async function embedKnowledge(projectId: number) {
  return attempt(() => knowledge.embedKnowledge(projectId));
}

// documentIds null = every document.
export async function generateKnowledgeRules(projectId: number, documentIds: number[] | null) {
  return attempt(() => knowledgeRules.startKnowledgeRules(projectId, documentIds));
}

export async function knowledgeRulesStatus(projectId: number) {
  return knowledgeRules.knowledgeRulesStatus(projectId);
}
