import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeAll, expect, it } from "vitest";
import type * as Chat from "./chat";
import type * as Memory from "./sharedMemory";

// Shared memory is kept per conversation, in the database.

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "prr-memory-"));
let chat: typeof Chat;
let memory: typeof Memory;
let projectId: number;

beforeAll(async () => {
  process.env.DATA_DIR = path.join(tmp, "data");
  process.env.REPO_ROOT = tmp;
  const repo = path.join(tmp, "repo");
  fs.mkdirSync(repo);
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });

  const projects = await import("./projects");
  chat = await import("./chat");
  memory = await import("./sharedMemory");
  projectId = (await projects.addProject(repo)).id;
});

it("writes, lists, reads and deletes values of one conversation", async () => {
  const thread = { threadId: chat.startThread(projectId, "How do sessions expire?").id };
  const other = { threadId: chat.startThread(projectId, "Where are keys?").id };
  const { shared_memory_write: write, shared_memory_read: read } = memory.sharedMemoryTools(thread);

  expect(await read.run({ keys: null })).toBe("(shared memory is empty)");
  expect(await write.run({ key: "auth/expiry", value: "TTL in src/auth.ts:3" })).toBe("Saved auth/expiry.");
  expect(await write.run({ key: "auth/expiry", value: "TTL of 1h in src/auth.ts:3" })).toBe("Saved auth/expiry.");

  // A later answer's tools see it; another conversation doesn't.
  expect(memory.sharedMemoryIndex(thread)).toBe("auth/expiry: TTL of 1h in src/auth.ts:3");
  expect(await memory.sharedMemoryTools(thread).shared_memory_read.run({ keys: ["auth/expiry", "nope"] })).toBe(
    "## auth/expiry\nTTL of 1h in src/auth.ts:3\n\n## nope\n(no such key)",
  );
  expect(memory.sharedMemoryIndex(other)).toBe("");

  // An empty value deletes the key.
  expect(await write.run({ key: "auth/expiry", value: " " })).toBe("Deleted auth/expiry.");
  expect(memory.sharedMemoryIndex(thread)).toBe("");
});

it("refuses new keys once full", async () => {
  const thread = { threadId: chat.startThread(projectId, "Audit").id };
  const { shared_memory_write: write } = memory.sharedMemoryTools(thread);
  for (let i = 0; i < 100; i++) {
    await write.run({ key: `k${i}`, value: "v" });
  }

  expect(await write.run({ key: "extra", value: "v" })).toMatch(/^Error: memory full/);
  expect(await write.run({ key: "k0", value: "w" })).toBe("Saved k0.");
});

it("deletes the memory with its conversation", async () => {
  const thread = { threadId: chat.startThread(projectId, "Temp").id };
  await memory.sharedMemoryTools(thread).shared_memory_write.run({ key: "a", value: "b" });

  chat.removeThread(projectId, thread.threadId);
  expect(memory.sharedMemoryIndex(thread)).toBe("");
});
