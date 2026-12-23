import fs from "node:fs";
import path from "node:path";
import { NextRequest, NextResponse } from "next/server";
import { getControlDb, resolveDbPath, sqliteOf } from "@/db/index.ts";
import { closeCompanyDbs, companiesDir, flushCompanyDbs, companiesMissingFiles, listCompanyFiles } from "@/lib/companies.ts";
import { resolveUploadsDir } from "@/lib/services/bank-import.ts";
import { createZipBuffer, type ZipEntry } from "@/lib/backup/zip.ts";
import { snapshotDataFile } from "@/lib/backup/snapshot.ts";
import { validateAndRestoreBackupZip } from "@/lib/backup/restore.ts";
import { apiErrorResponse, requireApiAuth } from "@/lib/api-utils.ts";

export async function GET(req: NextRequest) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    // Flush SQLite WAL so app.db is a consistent single-file snapshot
    try {
      sqliteOf(getControlDb()).pragma("wal_checkpoint(TRUNCATE)");
    } catch {
      // ignore if already checkpointed
    }
    flushCompanyDbs();

    const dbPath = resolveDbPath();
    const entries: ZipEntry[] = [];
    if (fs.existsSync(dbPath)) {
      // B4, B8: copied with SQLite's online backup (billing is not held up) and without the AI key.
      entries.push({ name: "app.db", data: await snapshotDataFile(dbPath) });
    }
    // Every other company's data file goes into the same backup.
    // A company whose data file is missing cannot stop the others from being backed up; the backup
    // says which company it does not hold, and the Settings screen warns before the download.
    const { present, missingNames } = companiesMissingFiles(listCompanyFiles());
    for (const company of present) {
      entries.push({ name: `companies/${company.fileName}`, data: await snapshotDataFile(company.fullPath) });
    }
    if (missingNames.length > 0) {
      entries.push({
        name: "NOT-IN-THIS-BACKUP.txt",
        data: Buffer.from(
          `This backup does not hold the books of: ${missingNames.join(", ")}.\r\nThe data file of that company was missing from the computer when the backup was made.\r\nKeep your earlier backups, which may still hold it.\r\n`,
          "utf8"
        ),
      });
    }

    const uploadsDir = resolveUploadsDir();
    if (fs.existsSync(uploadsDir)) {
      for (const file of fs.readdirSync(uploadsDir)) {
        const full = path.join(uploadsDir, file);
        if (fs.statSync(full).isFile()) {
          entries.push({ name: `uploads/${file}`, data: fs.readFileSync(full) });
        }
      }
    }

    const zip = createZipBuffer(entries);
    const stamp = new Date().toISOString().slice(0, 10);
    return new NextResponse(new Uint8Array(zip), {
      status: 200,
      headers: {
        "Content-Type": "application/zip",
        "Content-Disposition": `attachment; filename="accounting-backup-${stamp}.zip"`,
      },
    });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

export async function POST(req: NextRequest) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const fd = await req.formData();
    const file = fd.get("file");
    if (!(file instanceof File)) {
      return NextResponse.json({ error: "Select a backup .zip file." }, { status: 400 });
    }

    const buf = Buffer.from(await file.arrayBuffer());
    const dbPath = resolveDbPath();
    const uploadsDir = resolveUploadsDir();

    const result = validateAndRestoreBackupZip({
      zipBuffer: buf,
      dbPath,
      uploadsDir,
      companiesDir: companiesDir(),
      closeActiveDb: () => {
        closeCompanyDbs();
        if (globalThis.__appSqlite) {
          try {
            globalThis.__appSqlite.close();
          } catch {
            // ignore
          }
          globalThis.__appSqlite = undefined;
          globalThis.__appDb = undefined;
        }
      },
    });

    return NextResponse.json({
      ok: true,
      safetyBackup: path.basename(result.safetyBackupPath),
      message: `Backup restored (${result.restoredFiles} uploaded file(s)). Safety copy saved as ${path.basename(
        result.safetyBackupPath
      )}.`,
    });
  } catch (error) {
    return apiErrorResponse(error);
  }
}
