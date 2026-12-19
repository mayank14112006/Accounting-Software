import path from "node:path";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { createDatabase, type AppDb } from "./index.ts";

export function runMigrations(db: AppDb, migrationsFolder?: string): void {
  const folder = migrationsFolder ?? path.join(process.cwd(), "drizzle");
  migrate(db, { migrationsFolder: folder });
}

const isDirectRun =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));

if (isDirectRun) {
  const { sqlite, db } = createDatabase();
  try {
    runMigrations(db);
    console.log("Database migrations applied successfully.");
  } finally {
    sqlite.close();
  }
}
