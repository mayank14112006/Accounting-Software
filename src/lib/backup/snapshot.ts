import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";

/**
 * Round 6 B4 and B8: a copy of one data file for the backup.
 *
 * - It is taken with SQLite's own online backup, a few pages at a time, so people can keep saving
 *   bills while a large backup is made (reading the whole file in one go held every save up).
 * - The AI key is taken out of the copy. A backup file may be handed to an accountant or kept on
 *   a pen drive, and the key lets anyone use the owner's AI account. After a restore the key is
 *   asked for again.
 */
export async function snapshotDataFile(filePath: string): Promise<Buffer> {
  const tmp = path.join(os.tmpdir(), `acc-backup-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.db`);
  const source = new Database(filePath, { readonly: true, fileMustExist: true });
  try {
    await source.backup(tmp);
  } finally {
    source.close();
  }
  try {
    const copy = new Database(tmp);
    try {
      const hasSettings = copy.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'settings'").get();
      // One plain file, with nothing left behind in a side file. The space the key took is wiped
      // as it is removed (secure delete), so no trace of it stays in the copy. (Rewriting the whole
      // copy to be sure of that kept every bill save waiting on large books.)
      copy.pragma("journal_mode = DELETE");
      copy.pragma("secure_delete = ON");
      if (hasSettings) copy.prepare("UPDATE settings SET value_json = json_remove(value_json, '$.apiKey') WHERE key = 'ai_config' AND json_valid(value_json)").run();
    } finally {
      copy.close();
    }
    return await fs.promises.readFile(tmp);
  } finally {
    for (const f of [tmp, `${tmp}-wal`, `${tmp}-shm`]) {
      try {
        fs.rmSync(f, { force: true });
      } catch {
        // a leftover temporary file is harmless
      }
    }
  }
}
