import { z } from "zod";
import { defineTool, generateAgentText, type ChatTool, type Usage } from "@/server/drivers/llm";
import { hasKnowledge, knowledgeTools } from "./knowledge";
import type { ResolvedModel } from "./providers";
import { repoMap, repoTools, semanticTools, ToolScope, type RepoView } from "./repoTools";
import { sharedMemoryTools, type SharedMemory } from "./sharedMemory";

// Explorer sub-agents for broad questions. The chat model calls explore
// several times in one step, one area each; they run in parallel, each in
// its own context with the read-only repository tools, and return a short
// report. The conversation only grows by the reports, not by every file
// the explorers read.
//
//   "how does auth work?" ─► chat model ─┬─ explore(login flow)      ─► report ─┐
//                                        ├─ explore(session expiry)  ─► report ─┼─► answer
//                                        └─ explore(token storage)   ─► report ─┘
//                                               ▲▼ shared memory (sharedMemory.ts)
//
// At most AgentTeam.maxAgents explorers per answer (Settings → Assistant).

// Tool rounds per explorer; its context share of the window before it
// must report.
const EXPLORER_STEPS = 10;
const EXPLORER_CONTEXT_SHARE = 0.6;
const MAP_CHARS = 4_000;
const MAX_REPORT_CHARS = 6_000;

// With a knowledge base, explorers check the documents too: the specs
// say what the code should do, the coding guides how it must be written.
const KNOWLEDGE_METHOD = `- The project has a knowledge base (specs, coding guides). When the assignment touches required behavior or how code must be written, call search_knowledge in your first search step and compare the code to it. Cite passages as [K<id>] and report where the code departs from them.
`;

const EXPLORER = (project: string, steps: number, knowledge: boolean) => `You are an explorer working for a senior engineer who is answering a developer's question about the project "${project}". You investigate one assignment in the code and report back to the engineer; you never talk to the developer, and your report is all the engineer sees of your work. You read code through read-only tools; you can't modify anything.

## Method
- Start from the repository map below. To find where a concept lives, call locate once with the identifiers and words the code would use, synonyms included; use semantic_search when it is available and the concept has no obvious name.
- Batch: call independent reads and searches in the same step, e.g. read_symbol with several names. Prefer read_symbol and line ranges over whole files.
- Trace the real path through the code (entry point → calls → result) instead of inferring from names.
- Stay inside your assignment. Something important outside it gets one line in the report, not an investigation.
- You have about ${steps} tool rounds. Stop as soon as you can report with evidence.
${knowledge ? KNOWLEDGE_METHOD : ""}
## Shared memory
Other explorers work on the same question in parallel, and the engineer reads what you all record; the memory is kept for the rest of the conversation.
- In your first step, call shared_memory_read without keys, with your first searches: reuse what is recorded instead of re-reading that code.
- Record each durable finding as soon as you have it with shared_memory_write: a short path-like key (e.g. auth/session-expiry) and the fact with path:line. Facts other agents need, not your working notes.

## Report
- At most 300 words, in plain markdown. Lead with the direct answer to the assignment in one or two sentences.
- Back every claim with path:line (e.g. src/pay.ts:42), and document claims with [K<id>]. Name the functions, classes and files the engineer should read.
- End with what you could not settle, if anything. No preamble, no restating the assignment, no advice to the developer.`;

// One answer's explorers: the tokens they spent, how many were spawned
// out of maxAgents, and the memory they share with the chat model.
export type AgentTeam = { spent: Usage; spawned: number; maxAgents: number; memory: SharedMemory };

// The explore tool: runs one explorer per call with the turn's model.
// Calls past team.maxAgents are refused.
export function exploreTools(view: RepoView, model: ResolvedModel, team: AgentTeam): Record<string, ChatTool> {
  return {
    explore: defineTool({
      description:
        `Delegate an investigation to an explorer sub-agent with its own context, the read-only repository tools and the shared memory; it returns a short report with path:line citations. For broad questions spanning several areas (a tour, an audit, a flow across layers), call it several times in the same step, one area each: they run in parallel. Give each a self-contained assignment. At most ${team.maxAgents} explorers per answer. Don't use it for a lookup you can do in one or two calls.`,
      input: z.object({
        assignment: z.string().min(10).describe("What to find out, self-contained, e.g. How are expired sessions detected and cleared?"),
        focus: z.string().nullable().describe("Where to start, if known, e.g. src/server/auth/**"),
      }),
      run: async ({ assignment, focus }, signal) => {
        if (team.spawned >= team.maxAgents) {
          return `Error: explorer limit reached (${team.maxAgents} per answer). Work from the reports and the shared memory.`;
        }

        team.spawned += 1;
        const map = await repoMap(view, MAP_CHARS);
        const tools = { ...repoTools(view, ToolScope.Chat), ...semanticTools(view), ...knowledgeTools(view.project.id), ...sharedMemoryTools(team.memory) };
        const { text, usage } = await generateAgentText(model.config, {
          instructions: `${EXPLORER(view.project.name, EXPLORER_STEPS, hasKnowledge(view.project.id))}\n\n## Repository map\n${map}`,
          prompt: focus ? `${assignment}\n\nStart from: ${focus}` : assignment,
          tools,
          budget: { steps: EXPLORER_STEPS, contextTokens: Math.floor(model.model.contextWindow * EXPLORER_CONTEXT_SHARE) },
          signal,
        });

        team.spent.input += usage.input;
        team.spent.output += usage.output;
        return text.trim().slice(0, MAX_REPORT_CHARS) || "(the explorer found nothing to report)";
      },
    }),
  };
}
