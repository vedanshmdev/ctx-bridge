// Shared result type and safe file helpers for init/uninstall.

import * as fs from "node:fs";
import * as path from "node:path";
import { atomicWriteFile } from "../core/store.js";

export type ConfigAction = "created" | "updated" | "unchanged" | "removed" | "skipped" | "error";

export interface ConfigResult {
  target: string; // human label, e.g. "claude hooks (project)"
  file: string;
  action: ConfigAction;
  notes: string[];
}

export interface WriteOptions {
  dryRun?: boolean;
}

/** File text, or null if it does not exist. Other read errors propagate. */
export function readTextIfExists(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

/** Atomic write (tmp + rename), creating parent directories. */
export function writeTextAtomic(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  atomicWriteFile(file, text);
}

export function result(target: string, file: string, action: ConfigAction, ...notes: string[]): ConfigResult {
  return { target, file, action, notes };
}
