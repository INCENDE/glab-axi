import { mkdtempSync, mkdirSync, lstatSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SPILL_DIR = join(tmpdir(), "glab-axi-logs");

/**
 * Create (or reuse) the stable spill directory, refusing to write through a
 * pre-planted symlink or a pre-existing directory owned by another user or
 * group/other-writable - `mkdirSync`'s `mode` does not chmod a directory that
 * already exists, so a real but unsafe directory at SPILL_DIR would otherwise
 * pass silently. `lstatSync` deliberately does not follow symlinks. Any of
 * these checks failing throws, and the caller falls back to a fresh mkdtemp
 * dir instead of writing a payload (a CI trace can carry leaked secrets)
 * through an unsafe path.
 */
function ensureSpillDir(): string {
  mkdirSync(SPILL_DIR, { recursive: true, mode: 0o700 });
  const st = lstatSync(SPILL_DIR);
  const ownedByUs = process.getuid === undefined || st.uid === process.getuid();
  if (!st.isDirectory() || !ownedByUs || (st.mode & 0o077) !== 0) {
    throw new Error("spill directory is not safe to write into");
  }
  return SPILL_DIR;
}

/**
 * Spill a whole payload to a temp file so `--full` is not the only way out of
 * a truncated read: the agent greps the file for the part it needs instead of
 * paying for all of it in context. A stable, private directory is preferred
 * so the file is findable across calls; a fresh mkdtemp dir is the fallback.
 *
 * Returns undefined when the write fails - the path is reported only if the
 * file is really there, and a read-only tmpdir must not fail a read-only
 * command.
 */
export function spillText(fileName: string, text: string): string | undefined {
  try {
    const file = join(ensureSpillDir(), fileName);
    writeFileSync(file, text);
    return file;
  } catch {
    try {
      const file = join(
        mkdtempSync(join(tmpdir(), "glab-axi-logs-")),
        fileName,
      );
      writeFileSync(file, text);
      return file;
    } catch {
      return undefined;
    }
  }
}
