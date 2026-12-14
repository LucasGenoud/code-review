import { randomUUID } from "node:crypto";
import { getToolName, isToolUIPart, type UIMessage } from "ai";
import { z } from "zod";
import { ChatMode, splitFollowUps, SUMMARY_PREFIX, type ChatMetadata, type TokenUsage } from "@/lib/chat";
import { FindingStatus, ruleKey } from "@/lib/domain";
import { DocRole } from "@/lib/knowledge";
import type { SandboxLanguage } from "@/lib/sandbox";
import {
  deleteThread,
  insertThread,
  loadMessages,
  renameThread,
  saveMessages,
  threadById,
  threadsForProject,
  touchThread,
} from "@/server/drivers/chatStore";
import { beginLive, publishLive, stopLive, subscribeLive } from "@/server/drivers/liveStreams";
import { chatStreamResponse, defineTool, generatePlain, streamChat, type ChatTool } from "@/server/drivers/llm";
import { projectById } from "@/server/drivers/projectStore";
import { addReviewTokens, findingsForReview, reviewById } from "@/server/drivers/reviewStore";
import type { ChatThreadRow, Project, Review } from "@/server/drivers/schema";
import { trimToolOutputs } from "./chatContext";
import { chatInstructions, MODE_STEPS } from "./chatPrompts";
import { InputError } from "./errors";
import { resolveModel, type ResolvedModel } from "./providers";
import { readRepoFile, repoMap, repoTools, semanticTools, ToolScope, type RepoView } from "./repoTools";
import { exploreTools, type AgentTeam } from "./explore";
import { knowledgeContext, knowledgeSeed, knowledgeTools } from "./knowledge";
import { memoryContext, noteTools } from "./notes";
import { relevantCode } from "./retrieval";
import { semanticSearch } from "./semanticIndex";
import { runCode, usableLanguages } from "./sandbox";
import { sharedMemoryIndex, sharedMemoryTools, type SharedMemory } from "./sharedMemory";
import { getAgentSettings, getRagSettings } from "./settings";
import { rangeLabel } from "./reviews";
import type { RulesSnapshot } from "./rules";

// Chat about a review, or about a project's codebase. The model reads the
// repository through read-only tools (see repoTools): the reviewed version
// for a review, the working tree for the codebase. Each message carries a
// mode (Ask, Debug, Find bugs, Plan) picking its instructions and tool
// budget (see chatPrompts). Codebase conversations are kept as a history
// of threads, and can be compacted into a summary:
//
//   [q1, a1, q2, a2, …] ──compact──► [summary] ──► [summary, q3, a3, …]

const MAX_TITLE_LENGTH = 80;
// Generated titles: from this many characters of the first exchange.
const TITLE_PROMPT_CHARS = 6_000;
const TITLE_INSTRUCTIONS = `You name conversations between a developer and an assistant about a codebase, for a history list.
Write one title of 3 to 7 words naming the topic, e.g. "API key storage", "Refactor review engine retries", "Request flow diagram".
Rules:
- Name the subject, not the act of asking: no "Question about", "Help with", "How to".
- Use the identifiers, files or features the conversation is about.
- Same language as the developer.
- Sentence case, no quotes, no trailing period, no emoji, no Markdown.
Reply with the title only.`;
// Reasoning some models print before the answer.
const THINK_BLOCK = /<think>[\s\S]*?<\/think>/g;
const TITLE_DECORATION = /^[\s#*_`"'“”]+|[\s*_`"'“”.]+$/g;
// Repository map in the system prompt: this share of the context window,
// at most MAX_MAP_CHARS.
const MAP_SHARE = 0.05;
const MAX_MAP_CHARS = 12_000;
// Project memory in the system prompt: this share, at most MAX_MEMORY_CHARS.
const MEMORY_SHARE = 0.04;
const MAX_MEMORY_CHARS = 12_000;
// Code retrieved for the question (see retrieval): this share, at most
// MAX_SEED_CHARS.
const SEED_SHARE = 0.04;
const MAX_SEED_CHARS = 10_000;
// Knowledge base: the document list in the system prompt, and passages
// attached to the question, each this share, at most these characters.
const KNOWLEDGE_LIST_SHARE = 0.02;
const MAX_KNOWLEDGE_LIST_CHARS = 6_000;
const KNOWLEDGE_SEED_SHARE = 0.03;
const MAX_KNOWLEDGE_SEED_CHARS = 8_000;
const KNOWLEDGE_HEADING = `## Likely relevant knowledge
Knowledge base passages matching the question; they may be off-topic. Cite the ones you use as [K<id>]. Not shown to the developer.`;
const GUIDES_HEADING = `## Coding guides for this change
Passages of the project's coding guides matching the request; the change must follow them. Read the rest of a guide when it applies. Not shown to the developer.`;
// Passages attached per question (Settings → Knowledge base): in Docs
// mode, the knowledge base is the subject and gets more room; Plan and
// Implement get as many from the coding guides as from the other documents.
const DOCS_SEED_FACTOR = 2;
const WRITES_CODE = new Set([ChatMode.Plan, ChatMode.Implement]);
// Semantic search chunks fused into the seed.
const SEED_SEMANTIC_HITS = 12;
const MEMORY_HEADING = `## Shared memory
Keys you and the explorers recorded earlier in this conversation; shared_memory_read returns full values. They may be outdated. Not shown to the developer.`;
const SEED_HEADING = `## Likely relevant code
Found by matching the question's words against the repository; lexical, so it can miss synonyms or include noise. Not shown to the developer.`;
// The answer is forced once the conversation fills this share of the window.
const CONTEXT_SHARE = 0.85;

// Compaction sends at most this share of the context window, the latest
// messages first. ~4 characters per token.
const COMPACT_SHARE = 0.5;
const CHARS_PER_TOKEN = 4;

export type ThreadSummary = Pick<ChatThreadRow, "id" | "title" | "updatedAt">;

// What the codebase chat runs on, for the token meter.
export type ChatModelInfo = {
  label: string;
  contextWindow: number;
  // USD per million tokens; null = unknown.
  inputCost: number | null;
  outputCost: number | null;
};

export function loadChat(reviewId: number): UIMessage[] {
  return loadMessages({ reviewId }) as UIMessage[];
}

export function listThreads(projectId: number): ThreadSummary[] {
  return threadsForProject(projectId).map(({ id, title, updatedAt }) => ({ id, title, updatedAt }));
}

export function loadThread(projectId: number, threadId: number): UIMessage[] {
  ownThread(projectId, threadId);
  return loadMessages({ threadId }) as UIMessage[];
}

// A new conversation, titled by its first question's first line.
export function startThread(projectId: number, question: string): ThreadSummary {
  if (!projectById(projectId)) {
    throw new InputError("Unknown project");
  }

  const { id, title, updatedAt } = insertThread(projectId, threadTitle(question));
  return { id, title, updatedAt };
}

export function renameCodebaseThread(projectId: number, threadId: number, title: string): void {
  ownThread(projectId, threadId);
  renameThread(threadId, threadTitle(title));
}

export function removeThread(projectId: number, threadId: number): void {
  ownThread(projectId, threadId);
  deleteThread(threadId);
}

export function codebaseModel(projectId: number): ChatModelInfo | null {
  const project = projectById(projectId);
  if (!project) {
    return null;
  }

  try {
    const { model, label } = resolveModel(project.modelId);
    return { label, contextWindow: model.contextWindow, inputCost: model.inputCost, outputCost: model.outputCost };
  } catch {
    return null;
  }
}

// A working tree file cited in an answer, for the file viewer. Read-only.
export async function codebaseFile(projectId: number, file: string): Promise<string> {
  const project = projectById(projectId);
  const content = project && (await readRepoFile({ project, review: null }, file));
  if (!content) {
    throw new InputError(`Can't open ${file}`);
  }

  return content;
}

// Titles a new conversation from its first exchange, e.g.
// "where do we keep the api keys??" → "API key storage". A title the
// developer set is kept. Returns the thread's title.
export async function autoTitleThread(projectId: number, threadId: number): Promise<string> {
  const thread = ownThread(projectId, threadId);
  const project = projectById(projectId);
  const messages = loadMessages({ threadId }) as UIMessage[];
  const first = messages.find((m) => m.role === "user");
  if (!project || !first || thread.title !== threadTitle(messageText(first))) {
    return thread.title;
  }

  const { config } = resolveModel(project.modelId);
  const { text } = await generatePlain(config, {
    instructions: TITLE_INSTRUCTIONS,
    prompt: transcript(messages).slice(0, TITLE_PROMPT_CHARS),
  });
  const title = threadTitle(text.replace(THINK_BLOCK, "").trim().replace(TITLE_DECORATION, ""));

  // Renamed while the title was generated: keep the developer's.
  const current = threadById(threadId)?.title ?? thread.title;
  if (!title || current !== thread.title) {
    return current;
  }

  renameThread(threadId, title);
  return title;
}

function messageText(message: UIMessage): string {
  return message.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n");
}

function threadTitle(text: string): string {
  const line = text.trim().split("\n")[0].trim();
  return line.length > MAX_TITLE_LENGTH ? `${line.slice(0, MAX_TITLE_LENGTH - 1)}…` : line;
}

// The thread, if it belongs to the project. Ids come from the browser.
function ownThread(projectId: number, threadId: number): ChatThreadRow {
  const thread = threadById(threadId);
  if (!thread || thread.projectId !== projectId) {
    throw new InputError("Unknown conversation");
  }

  return thread;
}

// mode: from the browser; anything unknown is a question.
export async function chatResponse(reviewId: number, messages: UIMessage[], mode: unknown): Promise<Response> {
  const review = reviewById(reviewId);
  const project = review && projectById(review.projectId);
  if (!review || !project) {
    throw new InputError("Unknown review");
  }

  const model = resolveModel(review.modelId);
  const setup = await turnSetup({ project, review }, model, parseMode(mode), reviewContext(review), messages, { reviewId });

  // The question is kept even if the answer never completes.
  saveMessages({ reviewId }, messages);
  const key = reviewKey(reviewId);
  const response = await streamChat(model.config, {
    ...setup,
    messages,
    signal: beginLive(key),
    onEnd: (all, usage) => {
      saveMessages({ reviewId }, all);
      addReviewTokens(reviewId, usage.input, usage.output);
    },
  });
  return live(key, response);
}

// The answer being generated, for a reloaded page; null when none.
export function resumeReviewChat(reviewId: number): Response | null {
  return resumed(reviewKey(reviewId));
}

export function stopReviewChat(reviewId: number): void {
  stopLive(reviewKey(reviewId));
}

export function resumeProjectChat(projectId: number, threadId: number): Response | null {
  ownThread(projectId, threadId);
  return resumed(threadKey(threadId));
}

export function stopProjectChat(projectId: number, threadId: number): void {
  ownThread(projectId, threadId);
  stopLive(threadKey(threadId));
}

function reviewKey(reviewId: number): string {
  return `review:${reviewId}`;
}

function threadKey(threadId: number): string {
  return `thread:${threadId}`;
}

// Generation continues if the browser leaves; see liveStreams.
function live(key: string, response: Response): Response {
  if (!response.body) {
    return response;
  }

  return chatStreamResponse(publishLive(key, response.body));
}

function resumed(key: string): Response | null {
  const stream = subscribeLive(key);
  return stream && chatStreamResponse(stream);
}

// Questions about the codebase, answered from the working tree.
export async function projectChatResponse(projectId: number, threadId: number, messages: UIMessage[], mode: unknown): Promise<Response> {
  ownThread(projectId, threadId);
  const project = projectById(projectId);
  if (!project) {
    throw new InputError("Unknown project");
  }

  const model = resolveModel(project.modelId);
  const setup = await turnSetup({ project, review: null }, model, parseMode(mode), "", messages, { threadId });

  saveMessages({ threadId }, messages);
  const key = threadKey(threadId);
  const response = await streamChat(model.config, {
    ...setup,
    messages,
    signal: beginLive(key),
    onEnd: (all) => {
      saveMessages({ threadId }, all);
      touchThread(threadId);
    },
  });
  return live(key, response);
}

// Replaces the thread with a summary of it, to free the context window.
// Returns the new thread.
export async function compactThread(projectId: number, threadId: number): Promise<UIMessage[]> {
  ownThread(projectId, threadId);
  const project = projectById(projectId);
  const messages = loadMessages({ threadId }) as UIMessage[];
  if (!project || messages.length === 0) {
    throw new InputError("Nothing to compact");
  }

  const { model, config } = resolveModel(project.modelId);
  const maxChars = Math.floor(model.contextWindow * COMPACT_SHARE * CHARS_PER_TOKEN);
  const { text, usage } = await generatePlain(config, {
    instructions: compactInstructions(project),
    prompt: transcript(messages).slice(-maxChars),
  });

  const spent = messages.reduce<TokenUsage>((sum, m) => addUsage(sum, (m.metadata as ChatMetadata | undefined)?.usage), usage);
  const metadata: ChatMetadata = { summary: true, usage: spent, context: usage.output };
  const summary: UIMessage = { id: randomUUID(), role: "user", parts: [{ type: "text", text: SUMMARY_PREFIX + text }], metadata };

  saveMessages({ threadId }, [summary]);
  touchThread(threadId);
  return [summary];
}

// A codebase conversation as Markdown, for the Export button: questions,
// answers (diagrams included) and the tools each answer used, e.g.
//   # How are keys stored?
//   ## Question …
//   ## Answer
//   _Tools: locate, read_symbol ×2_
//   Keys are sealed in src/crypto.ts:12 …
export function threadMarkdown(projectId: number, threadId: number): { filename: string; markdown: string } {
  const thread = ownThread(projectId, threadId);
  const project = projectById(projectId);
  const messages = loadMessages({ threadId }) as UIMessage[];
  const lines = [`# ${thread.title || "Conversation"}`, `_${project?.name ?? "Project"} · exported ${new Date().toISOString().slice(0, 10)}_`];

  for (const m of messages) {
    const text = m.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n\n");
    if (m.role === "user") {
      lines.push(text.startsWith(SUMMARY_PREFIX) ? `## Earlier conversation (summary)\n\n${text.slice(SUMMARY_PREFIX.length)}` : `## Question\n\n${text}`);
      continue;
    }

    const tools = toolCounts(m);
    lines.push(`## Answer${tools ? `\n\n_Tools: ${tools}_` : ""}\n\n${splitFollowUps(text).body}`);
  }

  return { filename: `conversation-${threadId}.md`, markdown: `${lines.join("\n\n")}\n` };
}

// "locate, read_symbol ×2" for an answer's tool calls.
function toolCounts(message: UIMessage): string {
  const counts = new Map<string, number>();
  for (const p of message.parts) {
    if (isToolUIPart(p)) {
      counts.set(getToolName(p), (counts.get(getToolName(p)) ?? 0) + 1);
    }
  }

  return [...counts].map(([name, n]) => (n > 1 ? `${name} ×${n}` : name)).join(", ");
}

function compactInstructions(project: Project): string {
  return `Summarize this conversation between a developer and an assistant about the project "${project.name}", so the assistant can continue it without the original messages.
Keep: the questions asked, the conclusions of the answers, file paths with line numbers, identifiers, short code that matters, decisions, open questions.
Drop: pleasantries, tool chatter, repeated content. Use short bullet points under headings.`;
}

// Text and tool calls; tool outputs are left out, the model can re-read files.
// e.g. "## Developer\nWhere are keys stored?\n\n## Assistant\n[grep {"pattern":"apiKey"}]\nIn crypto.ts…"
function transcript(messages: UIMessage[]): string {
  return messages
    .map((m) => {
      const parts = m.parts.map((p) => {
        if (p.type === "text") {
          return p.text;
        }

        return isToolUIPart(p) ? `[${getToolName(p)} ${JSON.stringify(p.input)}]` : "";
      });
      return `## ${m.role === "user" ? "Developer" : "Assistant"}\n${parts.filter(Boolean).join("\n")}`;
    })
    .join("\n\n");
}

function addUsage(sum: TokenUsage, usage: TokenUsage | undefined): TokenUsage {
  return { input: sum.input + (usage?.input ?? 0), output: sum.output + (usage?.output ?? 0) };
}

function parseMode(mode: unknown): ChatMode {
  return z.enum(ChatMode).catch(ChatMode.Ask).parse(mode);
}

// Instructions, tools, budget and model-side history of one chat turn.
// `memory`: the conversation whose shared memory the agents use.
async function turnSetup(view: RepoView, model: ResolvedModel, mode: ChatMode, context: string, messages: UIMessage[], memory: SharedMemory) {
  const toolCalling = model.model.toolCalling;
  const contextWindow = model.model.contextWindow;
  const mapChars = Math.min(MAX_MAP_CHARS, Math.floor(contextWindow * MAP_SHARE * CHARS_PER_TOKEN));
  const seedChars = Math.min(MAX_SEED_CHARS, Math.floor(contextWindow * SEED_SHARE * CHARS_PER_TOKEN));
  const knowledgeChars = Math.min(MAX_KNOWLEDGE_SEED_CHARS, Math.floor(contextWindow * KNOWLEDGE_SEED_SHARE * CHARS_PER_TOKEN));
  const question = latestQuestion(messages);
  // Docs mode is about the documents: retrieved code would be noise.
  const [languages, map, seed, passages] = await Promise.all([
    toolCalling ? usableLanguages() : [],
    toolCalling ? repoMap(view, mapChars) : "",
    mode === ChatMode.Docs ? "" : seedFor(view, question, seedChars),
    question ? knowledgeSeeds(view.project.id, mode, question, knowledgeChars) : [],
  ]);

  // Explorer sub-agents and the memory they share with the model; their
  // tokens are counted into the answer's. No explorers at a limit of 0.
  const team: AgentTeam = { spent: { input: 0, output: 0 }, spawned: 0, maxAgents: getAgentSettings().maxAgents, memory };
  const agents = toolCalling && team.maxAgents > 0;
  const agentTools = agents ? { ...exploreTools(view, model, team), ...sharedMemoryTools(memory) } : {};
  const memoryIndex = agents ? sharedMemoryIndex(memory) : "";
  const notes = memoryContext(view.project.id, Math.min(MAX_MEMORY_CHARS, Math.floor(contextWindow * MEMORY_SHARE * CHARS_PER_TOKEN)));
  const knowledgeListChars = Math.min(MAX_KNOWLEDGE_LIST_CHARS, Math.floor(contextWindow * KNOWLEDGE_LIST_SHARE * CHARS_PER_TOKEN));
  const instructions = chatInstructions({
    mode,
    project: view.project,
    context,
    memory: notes.text,
    knowledge: knowledgeContext(view.project.id, knowledgeListChars),
    guides: WRITES_CODE.has(mode) ? knowledgeContext(view.project.id, knowledgeListChars, DocRole.Guide) : "",
    repoMap: map,
    languages,
    tools: toolCalling,
    maxAgents: team.maxAgents,
  });

  return {
    instructions,
    history: withSeed(trimToolOutputs(messages), [memoryIndex && `${MEMORY_HEADING}\n${memoryIndex}`, seed && `${SEED_HEADING}\n${seed}`, ...passages]),
    tools: toolCalling ? { ...repoTools(view, ToolScope.Chat), ...semanticTools(view), ...knowledgeTools(view.project.id), ...agentTools, ...(notes.omitted ? noteTools(view.project.id) : {}), ...sandboxTools(view.project, languages) } : {},
    toolUsage: team.spent,
    budget: { steps: MODE_STEPS[mode], contextTokens: Math.floor(model.model.contextWindow * CONTEXT_SHARE) },
  };
}

// Code likely relevant to the question: word matches, fused with meaning
// matches when the project has a semantic index. "" on failure: the turn
// goes on without it.
async function seedFor(view: RepoView, question: string, budget: number): Promise<string> {
  if (!question) {
    return "";
  }

  const semantic = (await semanticSearch(view.project.id, question, SEED_SEMANTIC_HITS).catch(() => null)) ?? [];
  return relevantCode(view, question, budget, semantic).catch(() => "");
}

// Knowledge base passages for the question, as headed sections:
//   Docs             more passages, any document
//   Plan, Implement  coding guides, then the other documents
//   other modes      a few passages, any document
async function knowledgeSeeds(projectId: number, mode: ChatMode, question: string, budget: number): Promise<string[]> {
  const { questionPassages, docsPassages } = getRagSettings();
  if (mode === ChatMode.Docs) {
    const passages = await knowledgeSeed(projectId, question, budget * DOCS_SEED_FACTOR, docsPassages, null);
    return [passages && `${KNOWLEDGE_HEADING}\n${passages}`];
  }

  if (!WRITES_CODE.has(mode)) {
    const passages = await knowledgeSeed(projectId, question, budget, questionPassages, null);
    return [passages && `${KNOWLEDGE_HEADING}\n${passages}`];
  }

  const half = Math.floor(budget / 2);
  const [guides, references] = await Promise.all([
    knowledgeSeed(projectId, question, half, questionPassages, DocRole.Guide),
    knowledgeSeed(projectId, question, half, questionPassages, DocRole.Reference),
  ]);
  return [guides && `${GUIDES_HEADING}\n${guides}`, references && `${KNOWLEDGE_HEADING}\n${references}`];
}

// Text of the last user message; "" for a compaction summary.
function latestQuestion(messages: UIMessage[]): string {
  const last = messages.findLast((m) => m.role === "user");
  const text = (last?.parts ?? []).flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n");
  return text.startsWith(SUMMARY_PREFIX) ? "" : text;
}

// Retrieved code and knowledge ride on the latest question, not the system
// prompt: the prompt stays identical across turns (provider prompt
// caching), and older questions drop their seed. Stored messages never
// carry it. `sections`: headed texts; "" ones are skipped.
function withSeed(history: UIMessage[], sections: string[]): UIMessage[] {
  const at = history.findLastIndex((m) => m.role === "user");
  const kept = sections.filter(Boolean);
  if (kept.length === 0 || at < 0) {
    return history;
  }

  const question = history[at];
  const seeded = { ...question, parts: [...question.parts, ...kept.map((text) => ({ type: "text" as const, text }))] };
  return history.with(at, seeded);
}

// What the review chat knows beyond the code: range, overview, findings.
function reviewContext(review: Review): string {
  const rules: RulesSnapshot = JSON.parse(review.rules);
  const categories = new Map(rules.categories.map((c) => [c.id, c.name]));

  const findings = findingsForReview(review.id)
    .filter((f) => f.status !== FindingStatus.Fixed)
    .map((f) => {
      const where = `${f.path}:${f.startLine}-${f.endLine}`;
      const tag = `${categories.get(f.categoryId) ?? "?"} ${ruleKey(f.ruleId)}, ${f.severity}, ${f.status}`;
      return `#${f.id} ${where} [${tag}] ${f.title}: ${f.explanation}`;
    })
    .join("\n");

  return `## Review
The developer is working through a code review of their change. Range reviewed: ${rangeLabel(review)}. The tools read the reviewed version. Findings are referred to as #<id>; when asked whether one is right, check it against the code and say plainly if it is a false positive.

## Change overview
${review.summary || "(none)"}

## Findings
${findings || "(none)"}`;
}

// run_code, only when the sandbox is enabled and its runner is online.
function sandboxTools(project: Project, languages: SandboxLanguage[]): Record<string, ChatTool> {
  if (languages.length === 0) {
    return {};
  }

  return {
    run_code: defineTool({
      description: "Run a short program in the isolated sandbox and get its exit code, stdout and stderr.",
      input: z.object({
        language: z.enum(languages as [SandboxLanguage, ...SandboxLanguage[]]),
        code: z.string().describe("Complete program. Java: one source file whose first class has main()."),
      }),
      run: ({ language, code }) => runCode(language, code, project.path),
    }),
  };
}
