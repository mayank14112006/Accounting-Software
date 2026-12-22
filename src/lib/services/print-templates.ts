import type Database from "better-sqlite3";
import type { AppDb } from "@/db/index.ts";
import { newId, type VoucherType } from "../accounting/engine.ts";
import { ConflictError, NotFoundError, ValidationError } from "../accounting/errors.ts";
import {
  defaultPrintTemplateConfig,
  normalizePrintTemplateConfig,
  type PrintTemplateConfig,
} from "../print/template.ts";

export const PRINTABLE_VOUCHER_TYPES = [
  "sales",
  "bill_of_supply",
  "purchase",
  "credit_note",
  "debit_note",
] as const;

export interface PrintTemplateDTO {
  id: string;
  voucherType: string;
  name: string;
  isDefault: boolean;
  config: PrintTemplateConfig;
  updatedAt: string;
}

interface Row {
  id: string;
  voucher_type: string;
  name: string;
  config_json: string;
  is_default: number;
  updated_at: string;
}

function client(db: AppDb): Database.Database {
  return (db as unknown as { $client: Database.Database }).$client;
}

function toDto(r: Row): PrintTemplateDTO {
  let raw: unknown = {};
  try {
    raw = JSON.parse(r.config_json);
  } catch {
    raw = {};
  }
  return {
    id: r.id,
    voucherType: r.voucher_type,
    name: r.name,
    isDefault: r.is_default === 1,
    config: normalizePrintTemplateConfig(raw),
    updatedAt: r.updated_at,
  };
}

function assertPrintable(voucherType: string) {
  if (!(PRINTABLE_VOUCHER_TYPES as readonly string[]).includes(voucherType)) {
    throw new ValidationError("Print templates are for sales, purchase and note bills only.");
  }
}

function cleanName(name: string): string {
  const n = (name ?? "").trim();
  if (!n) throw new ValidationError("Give the template a name.");
  if (n.length > 60) throw new ValidationError("The template name can be up to 60 characters.");
  return n;
}

function assertNameFree(db: AppDb, businessId: string, voucherType: string, name: string, ignoreId?: string) {
  const row = client(db)
    .prepare(
      "SELECT id FROM print_templates WHERE business_id = ? AND voucher_type = ? AND LOWER(name) = LOWER(?) AND id <> ?"
    )
    .get(businessId, voucherType, name, ignoreId ?? "") as { id: string } | undefined;
  if (row) throw new ConflictError(`A template named "${name}" already exists for this kind of bill.`);
}

export function listPrintTemplates(db: AppDb, businessId: string, voucherType?: string): PrintTemplateDTO[] {
  const sqlite = client(db);
  const rows = (
    voucherType
      ? sqlite
          .prepare(
            "SELECT * FROM print_templates WHERE business_id = ? AND voucher_type = ? ORDER BY is_default DESC, name COLLATE NOCASE"
          )
          .all(businessId, voucherType)
      : sqlite
          .prepare("SELECT * FROM print_templates WHERE business_id = ? ORDER BY voucher_type, is_default DESC, name COLLATE NOCASE")
          .all(businessId)
  ) as Row[];
  return rows.map(toDto);
}

export function getPrintTemplate(db: AppDb, businessId: string, id: string): PrintTemplateDTO {
  const row = client(db)
    .prepare("SELECT * FROM print_templates WHERE id = ? AND business_id = ?")
    .get(id, businessId) as Row | undefined;
  if (!row) throw new NotFoundError("That print template no longer exists.");
  return toDto(row);
}

export function createPrintTemplate(
  db: AppDb,
  businessId: string,
  input: { voucherType: VoucherType | string; name: string; config?: unknown; isDefault?: boolean }
): PrintTemplateDTO {
  assertPrintable(input.voucherType);
  const name = cleanName(input.name);
  assertNameFree(db, businessId, input.voucherType, name);
  const config = input.config === undefined ? defaultPrintTemplateConfig() : normalizePrintTemplateConfig(input.config);
  const id = newId("ptp");
  const now = new Date().toISOString();
  const sqlite = client(db);
  sqlite.transaction(() => {
    if (input.isDefault) {
      sqlite
        .prepare("UPDATE print_templates SET is_default = 0 WHERE business_id = ? AND voucher_type = ?")
        .run(businessId, input.voucherType);
    }
    sqlite
      .prepare(
        "INSERT INTO print_templates (id, business_id, voucher_type, name, config_json, is_default, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
      )
      .run(id, businessId, input.voucherType, name, JSON.stringify(config), input.isDefault ? 1 : 0, now, now);
  })();
  return getPrintTemplate(db, businessId, id);
}

export function updatePrintTemplate(
  db: AppDb,
  businessId: string,
  id: string,
  patch: { name?: string; config?: unknown }
): PrintTemplateDTO {
  const current = getPrintTemplate(db, businessId, id);
  const name = patch.name !== undefined ? cleanName(patch.name) : current.name;
  if (name !== current.name) assertNameFree(db, businessId, current.voucherType, name, id);
  const config = patch.config !== undefined ? normalizePrintTemplateConfig(patch.config) : current.config;
  client(db)
    .prepare("UPDATE print_templates SET name = ?, config_json = ?, updated_at = ? WHERE id = ? AND business_id = ?")
    .run(name, JSON.stringify(config), new Date().toISOString(), id, businessId);
  return getPrintTemplate(db, businessId, id);
}

/** Makes one template the usual one for its kind of bill, or clears the choice with `isDefault = false`. */
export function setDefaultPrintTemplate(db: AppDb, businessId: string, id: string, isDefault = true): PrintTemplateDTO {
  const current = getPrintTemplate(db, businessId, id);
  const sqlite = client(db);
  sqlite.transaction(() => {
    sqlite
      .prepare("UPDATE print_templates SET is_default = 0 WHERE business_id = ? AND voucher_type = ?")
      .run(businessId, current.voucherType);
    if (isDefault) sqlite.prepare("UPDATE print_templates SET is_default = 1 WHERE id = ?").run(id);
  })();
  return getPrintTemplate(db, businessId, id);
}

export function deletePrintTemplate(db: AppDb, businessId: string, id: string): void {
  getPrintTemplate(db, businessId, id);
  const sqlite = client(db);
  sqlite.transaction(() => {
    sqlite.prepare("DELETE FROM party_print_defaults WHERE template_id = ?").run(id);
    sqlite.prepare("DELETE FROM print_templates WHERE id = ? AND business_id = ?").run(id, businessId);
  })();
}

/** Sets (or with `templateId = null` clears) the template always used for one party's bills of one kind. */
export function setPartyPrintDefault(
  db: AppDb,
  businessId: string,
  partyId: string,
  voucherType: string,
  templateId: string | null
): void {
  assertPrintable(voucherType);
  const sqlite = client(db);
  const party = sqlite.prepare("SELECT id FROM parties WHERE id = ? AND business_id = ?").get(partyId, businessId);
  if (!party) throw new NotFoundError("That party no longer exists.");
  if (templateId === null) {
    sqlite.prepare("DELETE FROM party_print_defaults WHERE party_id = ? AND voucher_type = ?").run(partyId, voucherType);
    return;
  }
  const tpl = getPrintTemplate(db, businessId, templateId);
  if (tpl.voucherType !== voucherType) {
    throw new ValidationError("That template belongs to a different kind of bill.");
  }
  sqlite
    .prepare(
      `INSERT INTO party_print_defaults (party_id, voucher_type, business_id, template_id) VALUES (?, ?, ?, ?)
       ON CONFLICT(party_id, voucher_type) DO UPDATE SET template_id = excluded.template_id`
    )
    .run(partyId, voucherType, businessId, templateId);
}

export function getPartyPrintDefault(db: AppDb, businessId: string, partyId: string, voucherType: string): string | null {
  const row = client(db)
    .prepare("SELECT template_id FROM party_print_defaults WHERE party_id = ? AND voucher_type = ? AND business_id = ?")
    .get(partyId, voucherType, businessId) as { template_id: string } | undefined;
  return row?.template_id ?? null;
}

/**
 * What the print page opens with: the party's own template if one is set, otherwise the usual
 * template for that kind of bill, otherwise none (the standard print with its quick options).
 */
export function resolvePrintTemplates(
  db: AppDb,
  businessId: string,
  voucherType: string,
  partyId: string | null
): { templates: PrintTemplateDTO[]; selectedId: string | null; partyDefaultId: string | null } {
  if (!(PRINTABLE_VOUCHER_TYPES as readonly string[]).includes(voucherType)) {
    return { templates: [], selectedId: null, partyDefaultId: null };
  }
  const templates = listPrintTemplates(db, businessId, voucherType);
  const partyDefaultId = partyId ? getPartyPrintDefault(db, businessId, partyId, voucherType) : null;
  const partyTpl = partyDefaultId ? templates.find((t) => t.id === partyDefaultId) : undefined;
  const selectedId = partyTpl?.id ?? templates.find((t) => t.isDefault)?.id ?? null;
  return { templates, selectedId, partyDefaultId: partyTpl?.id ?? null };
}

/** How much of a bill has been received (or paid) so far, for the "received and balance" block. */
export function getVoucherSettlement(
  db: AppDb,
  voucherId: string
): { originalPaise: number; pendingPaise: number } | null {
  const row = client(db)
    .prepare(
      "SELECT original_amount_paise AS originalPaise, original_amount_paise - settled_amount_paise AS pendingPaise FROM bill_references WHERE voucher_id = ? LIMIT 1"
    )
    .get(voucherId) as { originalPaise: number; pendingPaise: number } | undefined;
  return row ?? null;
}
