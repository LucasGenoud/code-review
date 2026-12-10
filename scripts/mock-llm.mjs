#!/usr/bin/env node
// Mock OpenAI-compatible LLM for local development and UI testing.
// Returns plausible findings, summaries, descriptions, rule changes and chat
// answers derived from the prompt, so every flow works without an API key.
//
// Usage: node scripts/mock-llm.mjs [port]   (default 4010)
// In the app: Settings → add provider "OpenAI-compatible",
//   base URL http://localhost:4010/v1 (Docker: http://host.docker.internal:4010/v1),
//   model "mock-reviewer"; for semantic search, embedding model "mock-embed".
import http from "node:http";

const PORT = Number(process.argv[2] ?? 4010);
const MODEL = "mock-reviewer";
const MIN_DELAY_MS = 400;
const MAX_DELAY_MS = 1200;
const MAX_FINDINGS = 2;
const HTTP_OK = 200;
const HTTP_NOT_FOUND = 404;

// Embeddings: word counts hashed into EMBED_DIMENSIONS buckets (camelCase
// split), so texts sharing words are close. Enough to try semantic search.
const EMBED_MODEL = "mock-embed";
const EMBED_DIMENSIONS = 256;

function embedText(text) {
  const v = new Array(EMBED_DIMENSIONS).fill(0);
  const words = text.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().match(/[a-z]{3,}/g) ?? [];
  for (const w of words) {
    let h = 0;
    for (const c of w) {
      h = (h * 31 + c.charCodeAt(0)) % EMBED_DIMENSIONS;
    }
    v[h] += 1;
  }
  return v;
}

async function embeddings(req, res) {
  let raw = "";
  for await (const part of req) {
    raw += part;
  }

  const input = [JSON.parse(raw).input].flat();
  const tokens = Math.ceil(input.join(" ").length / 4);
  res.writeHead(HTTP_OK, { "content-type": "application/json" });
  res.end(JSON.stringify({ object: "list", model: EMBED_MODEL, data: input.map((t, index) => ({ object: "embedding", index, embedding: embedText(t) })), usage: { prompt_tokens: tokens, total_tokens: tokens } }));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const delay = () => sleep(MIN_DELAY_MS + Math.random() * (MAX_DELAY_MS - MIN_DELAY_MS));

function text(content) {
  if (typeof content === "string") {
    return content;
  }

  return (content ?? []).map((p) => p.text ?? "").join("");
}

// Added lines of every diff section: "## Diff of a.py (modified) …" then
// "   12 + code" → { path: "a.py", line: 12, code }.
function addedLines(prompt) {
  return prompt.split(/^## Diff of /m).slice(1).flatMap((section) => {
    const path = section.split(" ")[0];
    const diff = section.split(/^## /m)[0];
    return [...diff.matchAll(/^\s*(\d+) \+ (.*)$/gm)]
      .map((m) => ({ path, line: Number(m[1]), code: m[2] }))
      .filter((l) => l.code.trim().length > 3);
  });
}

// Review plan: changed files grouped by directory.
function reviewPlan(prompt) {
  const files = [...prompt.matchAll(/^- (\S+) \((\w+)/gm)].map((m) => m[1]);
  const byDir = new Map();
  for (const f of files) {
    const dir = f.includes("/") ? f.slice(0, f.lastIndexOf("/")) : "root";
    byDir.set(dir, [...(byDir.get(dir) ?? []), f]);
  }

  return {
    overview: `Mock overview: the change touches ${files.length} file(s): ${files.slice(0, 5).join(", ")}.`,
    groups: [...byDir].map(([dir, paths]) => ({ title: `Mock group ${dir}`, files: paths, focus: "Check how these files use each other (mock)." })),
  };
}

function findings(system, prompt) {
  const rules = [...prompt.matchAll(/^- \[(R\d+)\] \((\w+)\) (.*)$/gm)];
  if (rules.length === 0) {
    return { findings: [] };
  }

  const bugs = /bugs only/i.test(system);
  const picks = addedLines(prompt).filter((_, i) => i % 3 === 0).slice(0, MAX_FINDINGS);

  return {
    findings: picks.map((l, i) => {
      const [, key, severity, ruleText] = rules[i % rules.length];
      const fixable = /print\(|console\.log|==\s*None|var /.test(l.code);
      return {
        path: l.path,
        rule: key,
        title: bugs ? `Possible failure in line ${l.line}` : `Violates: ${ruleText.slice(0, 50)}`,
        severity,
        startLine: l.line,
        endLine: l.line,
        quote: l.code,
        explanation: `Mock review: this line may conflict with "${ruleText}".`,
        replacement: fixable
          ? l.code.replace("print(", "logging.info(").replace("console.log", "logger.debug").replace("== None", "is None").replace("var ", "let ")
          : null,
        failure: bugs ? "Called with empty input → raises an exception (mock)" : null,
        confidence: bugs ? "possible" : null,
      };
    }),
  };
}

function ruleChanges(prompt) {
  const dismissed = [...prompt.matchAll(/^#(\d+) \[(R\d+)\]/gm)];
  if (dismissed.length === 0) {
    return { changes: [] };
  }

  const [, id, rule] = dismissed[0];
  return {
    changes: [
      {
        kind: "edit",
        rule,
        category: null,
        name: "Rule with exceptions",
        description: "Same rule, except in test files and scripts (mock suggestion)",
        severity: null,
        rationale: "The dismissed finding was in code where the rule doesn't matter.",
        findings: [Number(id)],
      },
    ],
  };
}

// Rules from the knowledge base: one rule per passage stating an
// obligation ("must", "never", "need"…); the merge keeps every candidate.
const OBLIGATION = /\b(must|never|always|need|needs|required?|forbidden|only)\b/i;

function knowledgeRules(prompt) {
  const passages = [...prompt.matchAll(/^\[K(\d+)\] (.*)\n([\s\S]*?)(?=\n\[K\d+\] |$)/gm)];
  const rules = passages
    .filter((m) => OBLIGATION.test(m[3]))
    .map((m) => {
      const sentence = m[3].split(/(?<=[.!?])\s/).find((t) => OBLIGATION.test(t)).trim();
      return { name: `Follow: ${sentence.split(" ").slice(0, 6).join(" ")}`, description: `${sentence} Flag changed code that breaks it (mock rule).`, severity: "major", category: null, passages: [Number(m[1])] };
    });
  return { rules };
}

function knowledgeMerge(prompt) {
  const rules = [...prompt.matchAll(/^C\d+ \((\w+), [^)]*\) (.*?): (.*) \[(.*)\]$/gm)].map((m) => ({
    name: m[2],
    description: m[3],
    severity: m[1],
    category: null,
    passages: m[4].split(", ").map((k) => Number(k.slice(1))),
    rationale: "The knowledge base states this requirement (mock rationale).",
  }));
  return { rules };
}

function plain(system, prompt) {
  if (/project description/i.test(system)) {
    const name = /## Project name\n(.*)/.exec(prompt)?.[1] ?? "project";
    return `**Purpose**: ${name} (mock description).\n\n**Stack**: detected from the files list.\n\n**Structure**: see the repository tree.\n\n**Conventions**: none detected by the mock.`;
  }

  if (/recap a finished code review/i.test(system)) {
    const ids = [...prompt.matchAll(/^- (#\d+) /gm)].map((m) => m[1]);
    const verdict = ids.length ? `Mock summary: fix ${ids.length} finding(s) before merging.` : "Mock summary: no blocking issues.";
    return [verdict, "", ...ids.slice(0, 3).map((id) => `- Fix ${id} first.`)].join("\n");
  }

  // Conversation title: the question's first words, quoted to exercise cleanup.
  if (/name conversations/i.test(system)) {
    const question = /## Developer\n(.*)/.exec(prompt)?.[1] ?? "conversation";
    return `"Mock title: ${question.split(" ").slice(0, 4).join(" ")}."`;
  }

  const files = [...prompt.matchAll(/^- (\S+) \((\w+)/gm)].map((m) => m[1]);
  return `Mock overview: the change touches ${files.length} file(s): ${files.slice(0, 5).join(", ")}.`;
}

function completion(body) {
  const system = body.messages.filter((m) => m.role === "system").map((m) => text(m.content)).join("\n");
  const prompt = body.messages.filter((m) => m.role === "user").map((m) => text(m.content)).join("\n");
  const wantsJson = Boolean(body.response_format) || /Respond with JSON/.test(system);

  if (wantsJson && /"changes"/.test(JSON.stringify(body.response_format ?? "")) || /maintain the rules/.test(system)) {
    return JSON.stringify(ruleChanges(prompt));
  }

  if (/turn a team's documents into rules/.test(system)) {
    return JSON.stringify(knowledgeRules(prompt));
  }

  if (/finalize review rules/.test(system)) {
    return JSON.stringify(knowledgeMerge(prompt));
  }

  if (/lead a code review/i.test(system)) {
    return JSON.stringify(reviewPlan(prompt));
  }

  // Usage lookup before the bugs pass: nothing to look up.
  if (/"identifiers"/.test(system)) {
    return JSON.stringify({ identifiers: [] });
  }

  if (wantsJson) {
    return JSON.stringify(findings(system, prompt));
  }

  return plain(system, prompt);
}

// Orchestrator agent: spawns one task per directory, rejects the first
// finding reported back, then summarizes. One step per request.
function orchestratorTurn(body) {
  const results = body.messages.filter((m) => m.role === "tool").map((m) => text(m.content));
  const prompt = body.messages.filter((m) => m.role === "user").map((m) => text(m.content)).join("\n");

  if (results.length === 0) {
    const plan = reviewPlan(prompt);
    const tasks = plan.groups.map((g) => ({
      title: g.title,
      files: g.files,
      objective: "Check how these files use each other (mock brief).",
      outOfScope: null,
      scope: "full",
    }));
    return toolCall("spawn_reviewers", { overview: plan.overview, tasks });
  }

  const firstId = /#(\d+) /.exec(results[0])?.[1];
  if (results.length === 1 && firstId) {
    return toolCall("reject_findings", { ids: [Number(firstId)], reason: "Mock check: the code handles this case." });
  }

  return { content: "Mock orchestrator: one task per directory; rejected one finding after reading the code." };
}

function toolCall(name, args) {
  return { tool_calls: [{ id: `call-${Date.now()}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] };
}

// Asked to draw (or "draw broken", to see the error state): a Mermaid answer.
const DRAW = /diagram|draw|schema/i;
const BROKEN = /broken/i;

const DIAGRAM_ANSWER = `The diagram shows a codebase question, from the browser to the model.

\`\`\`mermaid
flowchart TD
  subgraph ui ["Browser"]
    A1["ChatPanel send()<br/>src/components/chat/chat-panel.tsx:114"]
  end
  subgraph api ["API"]
    B1["POST /chat<br/>src/app/api/projects/[id]/chat/route.ts:10"]
  end
  subgraph svc ["Services"]
    C1["projectChatResponse()<br/>src/server/services/chat.ts:206"]
    C2["relevantCode()<br/>src/server/services/retrieval.ts:120"]
  end
  subgraph drv ["Drivers"]
    D1["streamChat()<br/>src/server/drivers/llm.ts:250"]
  end
  A1 -->|"messages, mode"| B1
  B1 --> C1
  C1 -->|"question"| C2
  C1 --> D1
  D1 -->|"stream"| A1
\`\`\`

**Steps**
1. src/components/chat/chat-panel.tsx:114 sends the question.
2. src/server/services/chat.ts:206 builds the turn and attaches retrieved code.
3. src/server/drivers/llm.ts:250 streams the answer back.

Follow-ups: How is retrieved code ranked? | What happens when the model stalls?`;

const BROKEN_DIAGRAM = "Here it is:\n\n\`\`\`mermaid\nflowchart TD\n  A[\"start\" --> B(end\n\`\`\`";

function chatAnswer(body) {
  const last = [...body.messages].reverse().find((m) => m.role === "user");
  const question = text(last?.content).slice(0, 120);
  if (DRAW.test(question)) {
    return BROKEN.test(question) ? BROKEN_DIAGRAM : DIAGRAM_ANSWER;
  }

  const passage = /\[K(\d+)\] ([^\n]*)/.exec(text(last?.content));
  if (passage) {
    return `Mock answer. The knowledge base covers this in ${passage[2]} [K${passage[1]}]; the code is in src/server/services/chat.ts:206.\n\nFollow-ups: Does the code follow [K${passage[1]}]? | What else does the spec require?`;
  }

  return `Mock answer. You asked: "${question}". A real model would read the code with the tools, e.g. src/server/services/chat.ts:206 and src/server/drivers/llm.ts:250.\n\nFollow-ups: How is the answer streamed? | Where are threads saved?`;
}

// Asked for a tour: first delegates to two explorers, then answers from
// their reports. Explorers (non-streamed, "You are an explorer") report.
const TOUR = /tour/i;
const EXPLORER = "You are an explorer";

function exploreCalls(body) {
  const last = [...body.messages].reverse().find((m) => m.role === "user");
  if (!TOUR.test(text(last?.content).slice(0, 120)) || body.messages.some((m) => m.role === "tool")) {
    return null;
  }

  const call = (id, assignment) => ({ index: id, id: `explore-${id}-${Date.now()}`, type: "function", function: { name: "explore", arguments: JSON.stringify({ assignment, focus: null }) } });
  return [call(0, "How does a chat question reach the model?"), call(1, "How are answers stored and resumed?")];
}

const EXPLORER_REPORT = "Questions go through `projectChatResponse` in src/server/services/chat.ts:206, which streams via src/server/drivers/llm.ts:250. Threads are saved by src/server/drivers/chatStore.ts:30.";

function usage(body, out) {
  const prompt = Math.ceil(JSON.stringify(body.messages).length / 4);
  return { prompt_tokens: prompt, completion_tokens: Math.ceil(out.length / 4), total_tokens: prompt + Math.ceil(out.length / 4) };
}

async function stream(res, body, content) {
  res.writeHead(HTTP_OK, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  const id = `mock-${Date.now()}`;
  const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);

  for (const word of content.split(/(?<= )/)) {
    send({ id, object: "chat.completion.chunk", model: MODEL, choices: [{ index: 0, delta: { content: word } }] });
    await sleep(25);
  }

  send({ id, object: "chat.completion.chunk", model: MODEL, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: usage(body, content) });
  res.end("data: [DONE]\n\n");
}

const server = http.createServer(async (req, res) => {
  if (req.method === "GET" && req.url.endsWith("/models")) {
    res.writeHead(HTTP_OK, { "content-type": "application/json" });
    res.end(JSON.stringify({ object: "list", data: [{ id: MODEL, object: "model" }, { id: EMBED_MODEL, object: "model" }] }));
    return;
  }

  if (req.method === "POST" && req.url.endsWith("/embeddings")) {
    await embeddings(req, res);
    return;
  }

  if (req.method !== "POST" || !req.url.endsWith("/chat/completions")) {
    res.writeHead(HTTP_NOT_FOUND).end();
    return;
  }

  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
  }

  const body = JSON.parse(raw);
  await delay();

  const calls = body.stream && body.tools ? exploreCalls(body) : null;
  if (calls) {
    res.writeHead(HTTP_OK, { "content-type": "text/event-stream" });
    const id = `mock-${Date.now()}`;
    res.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", model: MODEL, choices: [{ index: 0, delta: { role: "assistant", tool_calls: calls } }] })}\n\n`);
    res.end(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", model: MODEL, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`);
    return;
  }

  if (body.stream) {
    await stream(res, body, body.tools ? chatAnswer(body) : completion(body));
    return;
  }

  if (JSON.stringify(body.messages[0] ?? {}).includes(EXPLORER)) {
    res.writeHead(HTTP_OK, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: `mock-${Date.now()}`, object: "chat.completion", model: MODEL, choices: [{ index: 0, message: { role: "assistant", content: EXPLORER_REPORT }, finish_reason: "stop" }], usage: usage(body, EXPLORER_REPORT) }));
    return;
  }

  const orchestrating = (body.tools ?? []).some((t) => t.function?.name === "spawn_reviewers");
  if (orchestrating) {
    const turn = orchestratorTurn(body);
    const message = { role: "assistant", content: turn.content ?? null, ...(turn.tool_calls ? { tool_calls: turn.tool_calls } : {}) };
    res.writeHead(HTTP_OK, { "content-type": "application/json" });
    res.end(JSON.stringify({
      id: `mock-${Date.now()}`,
      object: "chat.completion",
      model: MODEL,
      choices: [{ index: 0, message, finish_reason: turn.tool_calls ? "tool_calls" : "stop" }],
      usage: usage(body, JSON.stringify(turn)),
    }));
    return;
  }

  const content = completion(body);
  res.writeHead(HTTP_OK, { "content-type": "application/json" });
  res.end(JSON.stringify({
    id: `mock-${Date.now()}`,
    object: "chat.completion",
    model: MODEL,
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
    usage: usage(body, content),
  }));
});

server.listen(PORT, () => console.log(`Mock LLM on http://localhost:${PORT}/v1 (model "${MODEL}")`));
