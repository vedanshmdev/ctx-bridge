// Child process used by the concurrent-writer test: writes N states into a shared dir.
import { writeState } from "../../src/core/store.js";
import { makeState } from "./fixtures.js";

const [dir, id, count] = process.argv.slice(2) as [string, string, string];
for (let i = 0; i < Number(count); i++) {
  writeState(dir, makeState({ seq: Number(id) * 1000 + i, goal: `writer ${id} write ${i} ` + "x".repeat(5000) }));
}
