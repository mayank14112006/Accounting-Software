import { fileURLToPath } from "node:url";
import path from "node:path";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { createDatabase, ensureCustomisationSchema, ensurePerformanceIndexes, type AppDb } from "./index.ts";

export function runMigrations(db: AppDb, migrationsFolder?: string): void {
  const folder = migrationsFolder ?? path.join(process.cwd(), "drizzle");
  migrate(db, { migrationsFolder: folder });
  const sqlite = (db as unknown as { $client?: import("better-sqlite3").Database }).$client;
  if (sqlite) {
    ensureCustomisationSchema(sqlite);
    ensurePerformanceIndexes(sqlite);
  }
}

const isDirectRun =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  const { sqlite, db } = createDatabase();
  try {
    runMigrations(db);
    console.log("Database migrations applied successfully.");
  } finally {
    sqlite.close();
  }
}
