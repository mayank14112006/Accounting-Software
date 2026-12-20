import { describe, expect, it } from "vitest";
import {
  formatAuditAction,
  formatAuditEntity,
  formatAuditTimestampIST,
} from "./audit-format.ts";
import { en } from "../i18n/en.ts";

describe("Fix 7: plain-English audit log, IST timestamps, and no developer wording", () => {
  it("formats audit actions and entity types in plain words", () => {
    expect(formatAuditAction("create")).toBe("Created");
    expect(formatAuditAction("alter")).toBe("Edited");
    expect(formatAuditAction("cancel")).toBe("Cancelled");
    expect(formatAuditAction("lock")).toBe("Locked period");
    expect(formatAuditEntity("voucher")).toBe("Voucher");
    expect(formatAuditEntity("stock_adjustment")).toBe("Stock adjustment");
    expect(formatAuditEntity("bank_statement_batch")).toBe("Bank statement import");
  });

  it("formats UTC ISO timestamps in Asia/Kolkata (IST) DD/MM/YYYY hh:mm AM/PM", () => {
    // 2026-12-20T18:45:00Z is 2026-12-21 12:15 AM IST
    expect(formatAuditTimestampIST("2026-12-20T18:45:00.000Z")).toBe("21/12/2026 12:15 AM");
    // 2026-04-01T04:30:00Z is 2026-04-01 10:00 AM IST
    expect(formatAuditTimestampIST("2026-04-01T04:30:00.000Z")).toBe("01/04/2026 10:00 AM");
  });

  it("contains no developer wording, Phase labels, SQLite, or Ctrl+N in UI copy", () => {
    const serialized = JSON.stringify(en);
    expect(serialized).not.toMatch(/Phase\s+[0-9]/i);
    expect(serialized).not.toMatch(/SQLite/i);
    expect(serialized).not.toMatch(/\.env\.local/i);
    expect(serialized).not.toMatch(/Coming soon/i);
    expect(serialized).not.toMatch(/Workspace Modules/i);
    expect(serialized).not.toMatch(/Ctrl\+N/i);
    expect(serialized).toContain("Alt+N");
  });
});
