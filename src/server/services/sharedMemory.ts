import { z } from "zod";
import { defineTool, type ChatTool } from "@/server/drivers/llm";

// Shared memory of one answer: a key-value scratchpad the chat model and
// its explorer sub-agents read and write, so findings travel between them
// without re-reading code. Lives for the answer only; nothing is stored.
//
//   chat model ──write "plan"──►┌──────────────────────┐◄──read── explorer A
//   explorer A ──write "auth/…"►│ key → value (memory) │◄──read── explorer B
//   explorer B ──write "db/…"──►└──────────────────────┘◄──read── chat model

export type SharedMemory = Map<string, string>;

const MAX_KEYS = 100;
const MAX_KEY_CHARS = 100;
const MAX_VALUE_CHARS = 8_000;
// Listing without keys: this many characters of each value.
const PREVIEW_CHARS = 120;

export function createSharedMemory(): SharedMemory {
  return new Map();
}

// shared_memory_write and shared_memory_read on `memory`.
export function sharedMemoryTools(memory: SharedMemory): Record<string, ChatTool> {
  return {
    shared_memory_write: defineTool({
      description:
        "Write a value under a key in the memory shared by you and the other agents of this answer. Overwrites the key; an empty value deletes it. Record durable findings with path:line, e.g. key auth/session-expiry, value Sessions expire after TTL in src/auth.ts:3.",
      input: z.object({
        key: z.string().trim().min(1).max(MAX_KEY_CHARS).describe("Short path-like name, e.g. auth/session-expiry"),
        value: z.string().max(MAX_VALUE_CHARS).describe("Plain text; empty deletes the key"),
      }),
      run: async ({ key, value }) => write(memory, key, value),
    }),
    shared_memory_read: defineTool({
      description:
        "Read the memory shared by you and the other agents of this answer. Without keys: every key with the start of its value. With keys: their full values.",
      input: z.object({
        keys: z.array(z.string()).nullable().describe("Keys to read; null lists all keys"),
      }),
      run: async ({ keys }) => read(memory, keys),
    }),
  };
}

function write(memory: SharedMemory, key: string, value: string): string {
  if (!value.trim()) {
    memory.delete(key);
    return `Deleted ${key}.`;
  }

  if (!memory.has(key) && memory.size >= MAX_KEYS) {
    return `Error: memory full (${MAX_KEYS} keys). Overwrite or delete a key.`;
  }

  memory.set(key, value);
  return `Saved ${key}.`;
}

// e.g. no keys → "auth/session-expiry: Sessions expire after TTL in…"
function read(memory: SharedMemory, keys: string[] | null): string {
  if (memory.size === 0) {
    return "(shared memory is empty)";
  }

  if (!keys || keys.length === 0) {
    return [...memory].map(([k, v]) => `${k}: ${preview(v)}`).join("\n");
  }

  return keys.map((k) => (memory.has(k) ? `## ${k}\n${memory.get(k)}` : `## ${k}\n(no such key)`)).join("\n\n");
}

function preview(value: string): string {
  const line = value.replace(/\s+/g, " ").trim();
  return line.length > PREVIEW_CHARS ? `${line.slice(0, PREVIEW_CHARS - 1)}…` : line;
}
