/**
 * Local command-line owner password reset (P10).
 * Only works on the machine holding the SQLite database file.
 *
 * Usage:
 *   npm run reset-password -- "NewStrongPass#1"
 *   or: NEW_PASSWORD="NewStrongPass#1" npm run reset-password
 */
import crypto from "node:crypto";
import path from "node:path";
import readline from "node:readline";
import Database from "better-sqlite3";

function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(password, salt, 64).toString("hex");
  return `scrypt:${salt}:${derived}`;
}

async function promptPassword(): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question("Enter new owner password (min 6 characters): ", (answer) => {
      rl.close();
      resolve(answer);
    });
  });
}

async function main() {
  const argPw = process.argv[2] ?? process.env.NEW_PASSWORD ?? "";
  const password = (argPw || (await promptPassword())).trim();
  if (password.length < 6) {
    console.error("Error: Password must be at least 6 characters.");
    process.exit(1);
  }

  const dbPath = process.env.DATABASE_PATH ?? path.join(process.cwd(), "data", "app.db");
  const sqlite = new Database(dbPath);
  const biz = sqlite.prepare(`SELECT id, name FROM businesses ORDER BY created_at ASC LIMIT 1`).get() as
    | { id: string; name: string }
    | undefined;
  if (!biz) {
    console.error("Error: No business found in database. Open the app once first.");
    sqlite.close();
    process.exit(1);
  }

  const record = {
    passwordHash: hashPassword(password),
    sessionSecret: crypto.randomBytes(32).toString("hex"),
    ownerName: "Owner",
    locksBySource: {},
  };
  const now = new Date().toISOString();
  const existing = sqlite
    .prepare(`SELECT id FROM settings WHERE business_id = ? AND key = 'owner_auth'`)
    .get(biz.id) as { id: string } | undefined;

  if (existing) {
    sqlite
      .prepare(`UPDATE settings SET value_json = ?, updated_at = ? WHERE id = ?`)
      .run(JSON.stringify(record), now, existing.id);
  } else {
    const id = `set_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    sqlite
      .prepare(`INSERT INTO settings (id, business_id, key, value_json, updated_at) VALUES (?, ?, 'owner_auth', ?, ?)`)
      .run(id, biz.id, JSON.stringify(record), now);
  }

  console.log(`Owner password reset for "${biz.name}". All previous sessions signed out and sign-in locks cleared.`);
  sqlite.close();
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
