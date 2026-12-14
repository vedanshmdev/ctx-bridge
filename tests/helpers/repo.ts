import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";

// Hermetic tests: never let git discover a parent repo above the OS temp dir
// (e.g. when the user's home folder is itself a git repo).
process.env.GIT_CEILING_DIRECTORIES = fs.realpathSync.native(os.tmpdir()).replace(/\\/g, "/");

export function git(dir: string, ...args: string[]): string {
  const r = spawnSync(
    "git",
    ["-c", "user.name=Test", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...args],
    { cwd: dir, encoding: "utf8", windowsHide: true },
  );
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}

export function tmpDir(prefix = "ctxb-git-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function write(dir: string, rel: string, content: string | Buffer): void {
  const abs = path.join(dir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

/** New repo on branch "main". With commit=true, has one commit containing a.txt and b.txt. */
export function makeRepo(opts: { commit?: boolean } = {}): string {
  const dir = tmpDir();
  git(dir, "init", "-q");
  git(dir, "symbolic-ref", "HEAD", "refs/heads/main");
  if (opts.commit !== false) {
    write(dir, "a.txt", "alpha\n");
    write(dir, "b.txt", "bravo\n");
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", "init");
  }
  return dir;
}

export function rm(dir: string): void {
  // Windows: an indexer/antivirus can briefly hold a handle (ENOTEMPTY/EBUSY/EPERM), so retry.
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
