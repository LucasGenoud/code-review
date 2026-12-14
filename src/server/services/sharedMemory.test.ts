import { expect, it } from "vitest";
import { createSharedMemory, sharedMemoryTools } from "./sharedMemory";

it("writes, lists, reads and deletes shared values", async () => {
  const memory = createSharedMemory();
  const { shared_memory_write: write, shared_memory_read: read } = sharedMemoryTools(memory);

  expect(await read.run({ keys: null })).toBe("(shared memory is empty)");
  expect(await write.run({ key: "auth/expiry", value: "TTL in src/auth.ts:3" })).toBe("Saved auth/expiry.");
  expect(await read.run({ keys: null })).toBe("auth/expiry: TTL in src/auth.ts:3");
  expect(await read.run({ keys: ["auth/expiry", "nope"] })).toBe("## auth/expiry\nTTL in src/auth.ts:3\n\n## nope\n(no such key)");

  // An empty value deletes the key.
  expect(await write.run({ key: "auth/expiry", value: " " })).toBe("Deleted auth/expiry.");
  expect(memory.size).toBe(0);
});

it("refuses new keys once full", async () => {
  const memory = createSharedMemory();
  const { shared_memory_write: write } = sharedMemoryTools(memory);
  for (let i = 0; i < 100; i++) {
    await write.run({ key: `k${i}`, value: "v" });
  }

  expect(await write.run({ key: "extra", value: "v" })).toMatch(/^Error: memory full/);
  expect(await write.run({ key: "k0", value: "w" })).toBe("Saved k0.");
});
