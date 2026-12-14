// Child process used by the concurrent-writer test: writes N states into a shared dir.
// The test is about file integrity, not latency: 24 serialized ~70 ms writes (4 cold-started processes,
// plus a loaded machine) can exceed the 5 s production lock wait, so wait generously here.
import { writeState } from "../../src/core/store.js";
import { makeState } from "./fixtures.js";

const [dir, id, count] = process.argv.slice(2) as [string, string, string];
for (let i = 0; i < Number(count); i++) {
  writeState(dir, makeState({ seq: Number(id) * 1000 + i, goal: `writer ${id} write ${i} ` + "x".repeat(5000) }), { lockTimeoutMs: 60_000 });
}
