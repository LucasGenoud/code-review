import { z } from "zod";
import { AGENT_LIMITS } from "@/lib/chat";
import { DOC_QUERY_INSTRUCTION, RAG_LIMITS, SearchMode, type RagSettings } from "@/lib/knowledge";
import { readSetting, writeSetting } from "@/server/drivers/settingStore";
import { instruction, PROMPT_DEFAULTS, PromptKey } from "./review/prompts";

enum Key {
  DefaultModel = "default_model_id",
  IgnoreGlobs = "ignore_globs",
  PassThreshold = "pass_threshold",
  SandboxEnabled = "sandbox_enabled",
  SandboxTimeout = "sandbox_timeout",
  EmbeddingProvider = "embedding_provider_id",
  EmbeddingModel = "embedding_model",
  EmbeddingQueryPrefix = "embedding_query_prefix",
  Rag = "rag",
  MaxAgents = "max_agents",
}

const DEFAULT_SANDBOX_TIMEOUT = 10;
const TRUE = "1";

export type SandboxSettings = { enabled: boolean; timeoutSeconds: number };

const sandboxSchema = z.object({
  enabled: z.boolean(),
  timeoutSeconds: z.number().int().min(1).max(60),
});

// Off by default: the agent runs LLM-written code.
export function getSandboxSettings(): SandboxSettings {
  const timeout = readSetting(Key.SandboxTimeout);
  return {
    enabled: readSetting(Key.SandboxEnabled) === TRUE,
    timeoutSeconds: timeout ? Number(timeout) : DEFAULT_SANDBOX_TIMEOUT,
  };
}

export function saveSandboxSettings(input: SandboxSettings): void {
  const s = sandboxSchema.parse(input);
  writeSetting(Key.SandboxEnabled, s.enabled ? TRUE : "");
  writeSetting(Key.SandboxTimeout, String(s.timeoutSeconds));
}

// Generated, vendored and lock files: noise for a review.
const DEFAULT_IGNORE_GLOBS = [
  "**/package-lock.json",
  "**/yarn.lock",
  "**/pnpm-lock.yaml",
  "**/bun.lockb",
  "**/poetry.lock",
  "**/Cargo.lock",
  "**/go.sum",
  "**/*.min.js",
  "**/*.min.css",
  "**/*.map",
  "**/*.snap",
  "**/dist/**",
  "**/build/**",
  "**/node_modules/**",
  "**/vendor/**",
].join("\n");

// Above this many rules in one file's custom categories, each category gets
// its own LLM pass. Long rule lists make models silently skip rules.
const DEFAULT_PASS_THRESHOLD = 15;

export type AppSettings = {
  defaultModelId: number | null;
  ignoreGlobs: string;
  passThreshold: number;
};

const settingsSchema = z.object({
  defaultModelId: z.number().int().nullable(),
  ignoreGlobs: z.string(),
  passThreshold: z.number().int().min(1).max(200),
});

export function getSettings(): AppSettings {
  const model = readSetting(Key.DefaultModel);
  const threshold = readSetting(Key.PassThreshold);

  return {
    defaultModelId: model ? Number(model) : null,
    ignoreGlobs: readSetting(Key.IgnoreGlobs) ?? DEFAULT_IGNORE_GLOBS,
    passThreshold: threshold ? Number(threshold) : DEFAULT_PASS_THRESHOLD,
  };
}

export function saveSettings(input: AppSettings): void {
  const s = settingsSchema.parse(input);
  writeSetting(Key.DefaultModel, s.defaultModelId === null ? "" : String(s.defaultModelId));
  writeSetting(Key.IgnoreGlobs, s.ignoreGlobs);
  writeSetting(Key.PassThreshold, String(s.passThreshold));
}

// --- assistant sub-agents ----------------------------------------------------

// Explorer sub-agents the chat may spawn per answer; 0 turns them off.
export type AgentSettings = { maxAgents: number };

const DEFAULT_MAX_AGENTS = 6;

const agentSchema = z.object({ maxAgents: z.number().int().min(AGENT_LIMITS.min).max(AGENT_LIMITS.max) });

export function getAgentSettings(): AgentSettings {
  const stored = readSetting(Key.MaxAgents);
  return { maxAgents: stored ? Number(stored) : DEFAULT_MAX_AGENTS };
}

export function saveAgentSettings(input: AgentSettings): void {
  const s = agentSchema.parse(input);
  writeSetting(Key.MaxAgents, String(s.maxAgents));
}

// --- semantic search ---------------------------------------------------------

// The embedding model of semantic search: a provider's model id, e.g.
// text-embedding-3-small. Unset = semantic search off. queryPrefix goes
// before search queries only, for instruction-aware models, e.g. Harrier or
// Qwen3-Embedding: "Instruct: <task>\nQuery: ", nomic: "search_query: ".
export type EmbeddingSettings = { providerId: number | null; model: string; queryPrefix: string };

const embeddingSchema = z.object({
  providerId: z.number().int().nullable(),
  model: z.string().trim().max(200),
  queryPrefix: z.string().max(1000),
});

export function getEmbeddingSettings(): EmbeddingSettings {
  const provider = readSetting(Key.EmbeddingProvider);
  return {
    providerId: provider ? Number(provider) : null,
    model: readSetting(Key.EmbeddingModel) ?? "",
    queryPrefix: readSetting(Key.EmbeddingQueryPrefix) ?? "",
  };
}

export function saveEmbeddingSettings(input: EmbeddingSettings): void {
  const s = embeddingSchema.parse(input);
  writeSetting(Key.EmbeddingProvider, s.providerId === null ? "" : String(s.providerId));
  writeSetting(Key.EmbeddingModel, s.model);
  writeSetting(Key.EmbeddingQueryPrefix, s.queryPrefix);
}

// --- knowledge base retrieval -------------------------------------------------

const INSTRUCT = "Instruct:";

const RAG_DEFAULTS: Omit<RagSettings, "queryPrefix"> = {
  providerId: null,
  model: "",
  documentPrefix: "",
  batchSize: 64,
  passageChars: 1_500,
  overlapChars: 300,
  searchMode: SearchMode.Hybrid,
  minSimilarity: 0.3,
  questionPassages: 4,
  docsPassages: 8,
};

const between = (limits: { min: number; max: number }) => z.number().min(limits.min).max(limits.max);
const ragSchema = z.object({
  providerId: z.number().int().nullable(),
  model: z.string().trim().max(200),
  queryPrefix: z.string().max(1000),
  documentPrefix: z.string().max(1000),
  batchSize: between(RAG_LIMITS.batchSize).int(),
  passageChars: between(RAG_LIMITS.passageChars).int(),
  overlapChars: between(RAG_LIMITS.overlapChars).int(),
  searchMode: z.enum(SearchMode),
  minSimilarity: between(RAG_LIMITS.minSimilarity),
  questionPassages: between(RAG_LIMITS.questionPassages).int(),
  docsPassages: between(RAG_LIMITS.docsPassages).int(),
});

// Stored values over the defaults. Until saved, the query instruction
// follows the code search model's: a documentation task for an
// instruction-aware model, e.g. nomic's "search_query: " as is.
export function getRagSettings(): RagSettings {
  const code = getEmbeddingSettings().queryPrefix;
  const defaults = { ...RAG_DEFAULTS, queryPrefix: code.startsWith(INSTRUCT) ? DOC_QUERY_INSTRUCTION : code };
  const stored = ragSchema.partial().safeParse(JSON.parse(readSetting(Key.Rag) ?? "{}"));
  return { ...defaults, ...(stored.success ? stored.data : {}) };
}

export function saveRagSettings(input: RagSettings): RagSettings {
  const s = ragSchema.parse(input);
  const settings = { ...s, model: s.providerId === null ? "" : s.model, overlapChars: Math.min(s.overlapChars, Math.floor(s.passageChars / 2)) };
  writeSetting(Key.Rag, JSON.stringify(settings));
  return settings;
}

// --- prompts ---------------------------------------------------------------

// In pipeline order, as Settings lists them.
const PROMPT_INFO: { key: PromptKey; label: string; help: string }[] = [
  { key: PromptKey.Orchestrator, label: "Orchestrator", help: "Models with tool calling: the lead agent that explores the change, briefs reviewer agents, checks their findings and follows up." },
  { key: PromptKey.Overview, label: "Review plan", help: "Models without tool calling: one call writes the change overview and groups related files. The JSON format is appended automatically." },
  { key: PromptKey.Review, label: "Review", help: "Base instructions of every unit (a file or a group of files). The JSON format is appended automatically." },
  { key: PromptKey.Bugs, label: "Bugs pass", help: "Added to Review for the built-in Bugs category." },
  { key: PromptKey.Rules, label: "Rules pass", help: "Added to Review for rule categories." },
  { key: PromptKey.Lookup, label: "Usage lookup", help: "Before the bugs pass: names what the diff changes, so its usages in other files can be shown." },
  { key: PromptKey.Usages, label: "Usages", help: "Added to the bugs pass when usages in other files were found." },
  { key: PromptKey.Agent, label: "Review agent", help: "Added to the bugs pass of models with tool calling: how to explore the repository before reporting." },
  { key: PromptKey.Describe, label: "Project description", help: "Drafts a project's description from its README, manifests and file tree." },
  { key: PromptKey.RuleChanges, label: "Rule changes", help: "Turns dismissed findings into proposed rule edits." },
  { key: PromptKey.Conclusion, label: "Review summary", help: "One call when a review finishes: recaps its open findings." },
  { key: PromptKey.KnowledgeRules, label: "Rules from knowledge", help: "Reads knowledge base documents and extracts rules a reviewer can check on a diff." },
  { key: PromptKey.KnowledgeMerge, label: "Knowledge rules merge", help: "Merges the extracted rules, drops those existing rules cover, then proposes the rest." },
];

export type PromptView = { key: PromptKey; label: string; help: string; text: string; defaultText: string };

export function listPrompts(): PromptView[] {
  return PROMPT_INFO.map((p) => ({ ...p, text: instruction(p.key), defaultText: PROMPT_DEFAULTS[p.key] }));
}

// Empty text, or the default itself, restores the default.
export function savePrompt(key: PromptKey, text: string): void {
  const k = z.enum(PromptKey).parse(key);
  const t = z.string().parse(text).trim();
  writeSetting(k, t === PROMPT_DEFAULTS[k] ? "" : t);
}
