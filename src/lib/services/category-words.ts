import { sqliteOf, type AppDb } from "@/db/index.ts";
import { newId } from "../accounting/engine.ts";
import { ValidationError } from "../accounting/errors.ts";
import { DEFAULT_CATEGORIES, type Category } from "../understand/categories.ts";

/**
 * The words that mark a bank line as a category ("zomato" means food). The app ships with Indian
 * defaults; a business can change the list for any category in Settings. Only the words are
 * saved, never the account a category posts to.
 */
const KEY = "category_words";

function saved(db: AppDb, businessId: string): Record<string, string[]> {
  const row = sqliteOf(db).prepare("SELECT value_json AS v FROM settings WHERE business_id = ? AND key = ?").get(businessId, KEY) as { v: string } | undefined;
  if (!row) return {};
  try {
    const v = JSON.parse(row.v) as Record<string, unknown>;
    return Object.fromEntries(Object.entries(v).filter(([, list]) => Array.isArray(list)).map(([k, list]) => [k, (list as unknown[]).map(String)]));
  } catch {
    return {};
  }
}

/** The categories with this business's own words in place of the defaults, where it changed them. */
export function getCategories(db: AppDb, businessId: string): Category[] {
  const own = saved(db, businessId);
  return DEFAULT_CATEGORIES.map((c) => (own[c.key] ? { ...c, keywords: own[c.key]! } : c));
}

/** For the Settings screen: every category that is recognised by words, with its words and whether they were changed. */
export function listCategoryWords(db: AppDb, businessId: string): Array<{ key: string; label: string; words: string[]; changed: boolean }> {
  const own = saved(db, businessId);
  return DEFAULT_CATEGORIES.filter((c) => c.keywords.length > 0).map((c) => ({ key: c.key, label: c.label, words: own[c.key] ?? c.keywords, changed: Boolean(own[c.key]) }));
}

/** Saves the words of one category; an empty list puts the defaults back. */
export function saveCategoryWords(db: AppDb, businessId: string, categoryKey: string, words: readonly string[] | null): void {
  if (!DEFAULT_CATEGORIES.some((c) => c.key === categoryKey)) throw new ValidationError("Choose a category from the list.");
  const clean = [...new Set((words ?? []).map((w) => w.trim().toLowerCase().replace(/\s+/g, " ")).filter((w) => w.length >= 2))].slice(0, 200);
  if (clean.some((w) => w.length > 40)) throw new ValidationError("Keep each word or phrase under 40 letters.");
  const own = saved(db, businessId);
  if (clean.length === 0) delete own[categoryKey];
  else own[categoryKey] = clean;
  const sqlite = sqliteOf(db);
  const now = new Date().toISOString();
  const existing = sqlite.prepare("SELECT id FROM settings WHERE business_id = ? AND key = ?").get(businessId, KEY) as { id: string } | undefined;
  if (existing) sqlite.prepare("UPDATE settings SET value_json = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(own), now, existing.id);
  else sqlite.prepare("INSERT INTO settings (id, business_id, key, value_json, updated_at) VALUES (?, ?, ?, ?, ?)").run(newId("set"), businessId, KEY, JSON.stringify(own), now);
}
