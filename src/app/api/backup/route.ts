import fs from "node:fs";
import path from "node:path";
import { NextRequest, NextResponse } from "next/server";
import { getSqlite, resolveDbPath } from "@/db/index.ts";
import { resolveUploadsDir } from "@/lib/services/bank-import.ts";
import { createZipBuffer, readZipBuffer, type ZipEntry } from "@/lib/backup/zip.ts";
import { apiErrorResponse } from "@/lib/api-utils.ts";

export async function GET() {
  try {
    // Flush SQLite WAL so app.db is a consistent single-file snapshot
    try {
      getSqlite().pragma("wal_checkpoint(TRUNCATE)");
    } catch {
      // ignore if already checkpointed
    }

    const dbPath = resolveDbPath();
    const entries: ZipEntry[] = [];
    if (fs.existsSync(dbPath)) {
      entries.push({ name: "app.db", data: fs.readFileSync(dbPath) });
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
  try {
    const fd = await req.formData();
    const file = fd.get("file");
    if (!(file instanceof File)) {
      return NextResponse.json({ error: "Select a backup .zip file." }, { status: 400 });
    }

    const buf = Buffer.from(await file.arrayBuffer());
    const entries = readZipBuffer(buf);
    const dbEntry = entries.find((e) => e.name === "app.db");
    if (!dbEntry) {
      return NextResponse.json({ error: "Backup archive does not contain app.db." }, { status: 400 });
    }

    // Close active SQLite handle cleanly before replacing database file
    const dbPath = resolveDbPath();
    if (globalThis.__appSqlite) {
      try {
        globalThis.__appSqlite.close();
      } catch {
        // ignore
      }
      globalThis.__appSqlite = undefined;
      globalThis.__appDb = undefined;
    }

    // Remove stale WAL/SHM sidecar files before writing restored DB
    for (const ext of ["-wal", "-shm"]) {
      if (fs.existsSync(`${dbPath}${ext}`)) fs.rmSync(`${dbPath}${ext}`, { force: true });
    }
    fs.writeFileSync(dbPath, dbEntry.data);

    const uploadsDir = resolveUploadsDir();
    let restoredFiles = 0;
    for (const entry of entries) {
      if (entry.name.startsWith("uploads/") && entry.name.length > 8) {
        const baseName = path.basename(entry.name);
        fs.writeFileSync(path.join(uploadsDir, baseName), entry.data);
        restoredFiles += 1;
      }
    }

    return NextResponse.json({
      ok: true,
      message: `Backup restored (database + ${restoredFiles} uploaded file(s)).`,
    });
  } catch (error) {
    return apiErrorResponse(error);
  }
}
