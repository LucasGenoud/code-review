import { z } from "zod";
import {
  deleteMemoryEntry,
  hasMemoryEntry,
  memoryEntries,
  memorySize,
  writeMemoryEntry,
  type ChatThread,
} from "@/server/drivers/chatStore";
import { defineTool, type ChatTool } from "@/server/drivers/llm";

// Shared memory of a conversation: a key-value store the chat model and its
// explorer sub-agents read and write, so findings travel between them and
// across the conversation's answers without re-reading code. Kept per
// review chat or codebase thread; deleted with it.
//
//   chat model ──write "plan"──►┌──────────────────────┐◄──read── explorer A
//   explorer A ──write "auth/…"►│ key → value (SQLite) │◄──read── explorer B
//   explorer B ──write "db/…"──►└──────────────────────┘◄──read── next answers

// The conversation whose memory the tools use.
export type SharedMemory = ChatThread;

const MAX_KEYS = 100;
const MAX_KEY_CHARS = 100;
const MAX_VALUE_CHARS = 8_000;
// Listing without keys: this many characters of each value.
const PREVIEW_CHARS = 120;
const EMPTY = "(shared memory is empty)";

// shared_memory_write and shared_memory_read on `memory`.
export function sharedMemoryTools(memory: SharedMemory): Record<string, ChatTool> {
  return {
    shared_memory_write: defineTool({
      description:
        "Write a value under a key in the memory shared by you, the other agents and the later answers of this conversation. Overwrites the key; an empty value deletes it. Record durable findings with path:line, e.g. key auth/session-expiry, value Sessions expire after TTL in src/auth.ts:3.",
      input: z.object({
        key: z.string().trim().min(1).max(MAX_KEY_CHARS).describe("Short path-like name, e.g. auth/session-expiry"),
        value: z.string().max(MAX_VALUE_CHARS).describe("Plain text; empty deletes the key"),
      }),
      run: async ({ key, value }) => write(memory, key, value),
    }),
    shared_memory_read: defineTool({
      description:
        "Read the memory shared by you, the other agents and the earlier answers of this conversation. Without keys: every key with the start of its value. With keys: their full values.",
      input: z.object({
        keys: z.array(z.string()).nullable().describe("Keys to read; null lists all keys"),
      }),
      run: async ({ keys }) => read(memory, keys),
    }),
  };
}

// Every key with the start of its value, for the question's context;
// "" when empty. e.g. "auth/session-expiry: Sessions expire after TTL in…"
export function sharedMemoryIndex(memory: SharedMemory): string {
  return memoryEntries(memory)
    .map(({ key, value }) => `${key}: ${preview(value)}`)
    .join("\n");
}

function write(memory: SharedMemory, key: string, value: string): string {
  if (!value.trim()) {
    deleteMemoryEntry(memory, key);
    return `Deleted ${key}.`;
  }

  if (!hasMemoryEntry(memory, key) && memorySize(memory) >= MAX_KEYS) {
    return `Error: memory full (${MAX_KEYS} keys). Overwrite or delete a key.`;
  }

  writeMemoryEntry(memory, key, value);
  return `Saved ${key}.`;
}

function read(memory: SharedMemory, keys: string[] | null): string {
  if (!keys || keys.length === 0) {
    return sharedMemoryIndex(memory) || EMPTY;
  }

  const values = new Map(memoryEntries(memory).map((e) => [e.key, e.value]));
  return keys.map((k) => `## ${k}\n${values.get(k) ?? "(no such key)"}`).join("\n\n");
}

function preview(value: string): string {
  const line = value.replace(/\s+/g, " ").trim();
  return line.length > PREVIEW_CHARS ? `${line.slice(0, PREVIEW_CHARS - 1)}…` : line;
}
