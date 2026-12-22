import type Database from "better-sqlite3";
import type { AppDb } from "@/db/index.ts";
import { newId } from "../accounting/engine.ts";

/**
 * What the business taught the app while reviewing read bills: which supplier a printed name
 * means, and which item or ledger a supplier's line description means. Used to pre-fill that
 * supplier's next bill. Nothing here posts to the books.
 */

function client(db: AppDb): Database.Database {
  return (db as unknown as { $client: Database.Database }).$client;
}

/** Text as printed on a bill, reduced so that spacing, case and punctuation do not matter. */
export function learningKey(text: string | null | undefined): string {
  return (text ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().slice(0, 200);
}

function upsert(
  db: AppDb,
  businessId: string,
  row: { kind: "supplier" | "line"; partyId: string | null; sourceKey: string; targetPartyId?: string | null; itemId?: string | null; accountId?: string | null }
) {
  if (!row.sourceKey) return;
  const sqlite = client(db);
  const now = new Date().toISOString();
  const existing = sqlite
    .prepare(
      "SELECT id FROM bill_learned_mappings WHERE business_id = ? AND kind = ? AND COALESCE(party_id, '') = ? AND source_key = ?"
    )
    .get(businessId, row.kind, row.partyId ?? "", row.sourceKey) as { id: string } | undefined;
  if (existing) {
    sqlite
      .prepare(
        "UPDATE bill_learned_mappings SET target_party_id = ?, item_id = ?, account_id = ?, hits = hits + 1, updated_at = ? WHERE id = ?"
      )
      .run(row.targetPartyId ?? null, row.itemId ?? null, row.accountId ?? null, now, existing.id);
  } else {
    sqlite
      .prepare(
        "INSERT INTO bill_learned_mappings (id, business_id, kind, party_id, source_key, target_party_id, item_id, account_id, hits, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)"
      )
      .run(newId("blm"), businessId, row.kind, row.partyId ?? null, row.sourceKey, row.targetPartyId ?? null, row.itemId ?? null, row.accountId ?? null, now);
  }
}

/** Remembers the choices made on a bill that has just been posted. */
export function learnFromPostedBill(
  db: AppDb,
  businessId: string,
  input: {
    partyId: string;
    printedPartyName?: string | null;
    printedGstin?: string | null;
    lines: ReadonlyArray<{ printedName: string | null | undefined; itemId?: string | null; accountId?: string | null }>;
  }
): void {
  const nameKey = learningKey(input.printedPartyName);
  if (nameKey) upsert(db, businessId, { kind: "supplier", partyId: null, sourceKey: `name:${nameKey}`, targetPartyId: input.partyId });
  const gstin = (input.printedGstin ?? "").trim().toUpperCase();
  if (gstin) upsert(db, businessId, { kind: "supplier", partyId: null, sourceKey: `gstin:${gstin}`, targetPartyId: input.partyId });

  for (const l of input.lines) {
    const key = learningKey(l.printedName);
    if (!key) continue;
    // An item says everything; a ledger is only remembered for lines posted without an item.
    if (l.itemId) upsert(db, businessId, { kind: "line", partyId: input.partyId, sourceKey: key, itemId: l.itemId });
    else if (l.accountId) upsert(db, businessId, { kind: "line", partyId: input.partyId, sourceKey: key, accountId: l.accountId });
  }
}

/** The party a printed supplier name or GSTIN was matched to before, if it is still active. */
export function lookupLearnedSupplier(
  db: AppDb,
  businessId: string,
  printedName: string | null | undefined,
  printedGstin: string | null | undefined
): string | null {
  const sqlite = client(db);
  const keys: string[] = [];
  const gstin = (printedGstin ?? "").trim().toUpperCase();
  if (gstin) keys.push(`gstin:${gstin}`);
  const nameKey = learningKey(printedName);
  if (nameKey) keys.push(`name:${nameKey}`);
  for (const key of keys) {
    const row = sqlite
      .prepare(
        `SELECT m.target_party_id AS partyId FROM bill_learned_mappings m
         JOIN parties p ON p.id = m.target_party_id AND p.is_active = 1
         WHERE m.business_id = ? AND m.kind = 'supplier' AND m.source_key = ?`
      )
      .get(businessId, key) as { partyId: string } | undefined;
    if (row) return row.partyId;
  }
  return null;
}

/** For each printed line description, the item or ledger this supplier's line was posted to before. */
export function lookupLearnedLines(
  db: AppDb,
  businessId: string,
  partyId: string,
  printedNames: readonly string[]
): Array<{ itemId: string | null; accountId: string | null } | null> {
  const sqlite = client(db);
  const stmt = sqlite.prepare(
    `SELECT m.item_id AS itemId, m.account_id AS accountId,
            (SELECT is_active FROM items i WHERE i.id = m.item_id) AS itemActive,
            (SELECT is_active FROM accounts a WHERE a.id = m.account_id) AS accountActive
     FROM bill_learned_mappings m
     WHERE m.business_id = ? AND m.kind = 'line' AND m.party_id = ? AND m.source_key = ?`
  );
  return printedNames.map((name) => {
    const key = learningKey(name);
    if (!key) return null;
    const row = stmt.get(businessId, partyId, key) as
      | { itemId: string | null; accountId: string | null; itemActive: number | null; accountActive: number | null }
      | undefined;
    if (!row) return null;
    if (row.itemId && row.itemActive === 1) return { itemId: row.itemId, accountId: null };
    if (row.accountId && row.accountActive === 1) return { itemId: null, accountId: row.accountId };
    return null;
  });
}
