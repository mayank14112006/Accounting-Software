import fs from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import { afterEach, describe, expect, it } from "vitest";
import { getDb, sqliteOf } from "@/db/index.ts";
import { VOUCHER_TYPES } from "@/db/schema/accounting.ts";
import { ensureDefaultWorkspace, getTrialBalance, writeAuditLog } from "../accounting/engine.ts";
import { assertCanTradeSide, assertMayPostWithoutApproval, requireApiAuth } from "../api-utils.ts";
import { AUTH_COOKIE_NAME, NAME_MAX_FAILED_ATTEMPTS, countLoginLockSlots, createSessionToken, getLoginLockStatus, nameLockKey, recordFailedLoginAttempt, resetLoginAttempts, setOwnerPassword } from "../auth.ts";
import { listBatchPostedVouchers, listBatchVoucherTypesToPost, postConfirmedBankRows } from "./bank-import.ts";
import { createCostCentre, getVoucherCostCentre } from "./cost-centres.ts";
import { getFeatureSwitches } from "./customisation.ts";
import { updateLedgerAccount } from "./masters.ts";
import { definitionNeedsAccountsAccess, getBuilderOptions, normaliseDefinition } from "./report-builder.ts";
import { createItemVoucher } from "./vouchers.ts";
import { tdsVoucherType } from "./tds.ts";
import { createZipBuffer, type ZipEntry } from "../backup/zip.ts";
import { validateAndRestoreBackupZip } from "../backup/restore.ts";
import { MAIN_COMPANY_ID, closeCompanyDbs, companiesDir, createCompany, findCompanyDbByCustomerToken, flushCompanyDbs, getCompanyDb, listCompanies, listCompanyFiles, renameCompany, setCompanyActive } from "../companies.ts";
import {
  ALL_PERMISSIONS,
  OWNER_ACTOR,
  ROLE_DEFAULTS,
  allows,
  apiRule,
  can,
  cleanPermissions,
  counterActionPermission,
  openingBalanceRefusal,
  homePathFor,
  maySeeCosts,
  pageRule,
  permissionForVoucherType,
  voucherChangeRefusal,
  type Actor,
} from "../permissions.ts";
import { COMPANY_COOKIE_NAME, enterRequest, resolveCompanyId } from "../request-context.ts";
import { actorFromToken, actorOf, checkTeamLogin, createTeamUser, hasTeamUsers, listTeamUsers, teamUsernameExists, updateTeamUser } from "../team.ts";
import { decideApproval, describeApproval, dryRunVoucher, getApprovalMenuState, getApprovalSettings, listApprovals, requestApproval, saveApprovalSettings, voucherNeedsApproval } from "./approvals.ts";
import { createCustomerLink, getCustomerView } from "./collect.ts";
import { saveFeatureSwitches } from "./customisation.ts";
import { createVoucherSchema, estimateVoucherAmountPaise, postVoucherBody, withoutLineCosts } from "./voucher-api.ts";
import { BIZ, assertAllInvariants, makeBankBatch, makeGoods, makeParty, runMixedOperations, setupTempDb, type TestDb, type TestSqlite } from "./test-kit.ts";

/** Makes a temporary database the app's main database for the length of a test. */
function setupApp() {
  const t = setupTempDb("acc-stage8-");
  const before = { db: globalThis.__appDb, sqlite: globalThis.__appSqlite, path: process.env.DATABASE_PATH, companies: globalThis.__companyDbs };
  process.env.DATABASE_PATH = t.dbPath;
  globalThis.__appDb = t.db;
  globalThis.__appSqlite = t.sqlite;
  globalThis.__companyDbs = new Map();
  ensureDefaultWorkspace(t.db);
  return {
    ...t,
    cleanup: () => {
      closeCompanyDbs();
      globalThis.__appDb = before.db;
      globalThis.__appSqlite = before.sqlite;
      globalThis.__companyDbs = before.companies;
      if (before.path === undefined) delete process.env.DATABASE_PATH;
      else process.env.DATABASE_PATH = before.path;
      t.cleanup();
    },
  };
}

let cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.reverse()) c();
  cleanups = [];
});
function app() {
  const a = setupApp();
  cleanups.push(a.cleanup);
  return a;
}

/** Sales invoices in the books (an item's opening stock is a voucher of its own, so it is left out). */
const voucherCount = (sqlite: TestSqlite) => (sqlite.prepare("SELECT COUNT(*) AS n FROM vouchers WHERE voucher_type = 'sales'").get() as { n: number }).n;
const stockRows = (sqlite: TestSqlite) => (sqlite.prepare("SELECT COUNT(*) AS n FROM stock_movements").get() as { n: number }).n;

function request(method: string, url: string, token?: string | null, company?: string) {
  const cookies = [token ? `${AUTH_COOKIE_NAME}=${token}` : "", company ? `${COMPANY_COOKIE_NAME}=${company}` : ""].filter(Boolean).join("; ");
  return new NextRequest(`http://localhost${url}`, { method, headers: cookies ? { cookie: cookies } : {} });
}
const statusOf = (res: ReturnType<typeof requireApiAuth>) => (res ? res.status : 200);

function saleBody(partyId: string, itemId: string, date: string, extra: Record<string, unknown> = {}) {
  return createVoucherSchema.parse({
    voucherType: "sales",
    voucherDate: date,
    partyId,
    lines: [{ itemId, qtyMilli: 2_000, rateTenK: 1_000_000, gstRateBps: 1800 }],
    ...extra,
  });
}

const billingActor: Actor = { userId: "u1", name: "Bina", role: "billing", permissions: ROLE_DEFAULTS.billing };
const viewerActor: Actor = { userId: "u2", name: "Vik", role: "viewer", permissions: ROLE_DEFAULTS.viewer };
const accountantActor: Actor = { userId: "u3", name: "Asha", role: "accountant", permissions: ROLE_DEFAULTS.accountant };

/** Every `route.ts` under src/app/api, as the address it answers and the methods it exports. */
function listApiRoutes(): Array<{ file: string; url: string; methods: string[]; source: string }> {
  const root = path.join(process.cwd(), "src", "app", "api");
  const out: Array<{ file: string; url: string; methods: string[]; source: string }> = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name === "route.ts") {
        const source = fs.readFileSync(full, "utf8");
        const rel = path.relative(root, dir).split(path.sep).join("/");
        const url = `/api/${rel}`.replace(/\[[^\]]+\]/g, "x1");
        const methods = [...source.matchAll(/export async function (GET|POST|PUT|PATCH|DELETE)\b/g)].map((m) => m[1]!);
        out.push({ file: rel, url, methods, source });
      }
    }
  };
  walk(root);
  return out;
}

function listPages(): Array<{ file: string; source: string }> {
  const root = path.join(process.cwd(), "src", "app");
  const out: Array<{ file: string; source: string }> = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name === "page.tsx") out.push({ file: path.relative(root, full).split(path.sep).join("/"), source: fs.readFileSync(full, "utf8") });
    }
  };
  walk(root);
  return out;
}

describe("Stage 8 roles and permissions", () => {
  it("a billing user can make invoices but cannot see profit, edit old vouchers or change settings", () => {
    // Can make invoices and take money.
    expect(allows(pageRule("/vouchers/new", "?type=sales"), billingActor)).toBe(true);
    expect(allows(apiRule("POST", "/api/vouchers"), billingActor)).toBe(true);
    expect(can(billingActor, permissionForVoucherType("sales"))).toBe(true);
    expect(can(billingActor, permissionForVoucherType("receipt"))).toBe(true);
    // Not purchases or journals.
    expect(can(billingActor, permissionForVoucherType("purchase"))).toBe(false);
    expect(can(billingActor, permissionForVoucherType("journal"))).toBe(false);
    expect(allows(pageRule("/vouchers/new", "?type=purchase"), billingActor)).toBe(false);

    // Cannot see profit: the screens, their Excel files, the ledgers, the dashboard and the full export.
    for (const key of ["profit-loss", "balance-sheet", "trial-balance", "day-book", "cash-bank"]) {
      expect(allows(pageRule(`/reports/${key}`), billingActor), key).toBe(false);
      expect(allows(apiRule("GET", `/api/reports/${key}/export`), billingActor), key).toBe(false);
    }
    expect(allows(pageRule("/reports/ledger/abc"), billingActor)).toBe(false);
    expect(allows(apiRule("GET", "/api/reports/tally-xml/export"), billingActor)).toBe(false);
    expect(allows(pageRule("/"), billingActor)).toBe(false);
    expect(homePathFor(billingActor)).toBe("/sales");
    expect(maySeeCosts(billingActor)).toBe(false);
    expect(allows(pageRule("/items"), billingActor)).toBe(false);
    expect(allows(pageRule("/reports/stock-summary"), billingActor)).toBe(false);

    // Cannot change settings, customisation, the print designer, price lists, users or backups.
    for (const p of ["/settings", "/settings/customise", "/settings/print", "/settings/pricing", "/settings/masters", "/settings/year-end", "/settings/team"]) {
      expect(allows(pageRule(p), billingActor), p).toBe(false);
    }
    for (const [m, p] of [
      ["PUT", "/api/settings/business"],
      ["POST", "/api/customise"],
      ["POST", "/api/print-templates"],
      ["POST", "/api/pricing"],
      ["POST", "/api/settings/period-locks"],
      ["POST", "/api/team"],
      ["GET", "/api/team"],
      ["GET", "/api/backup"],
      ["POST", "/api/backup"],
      ["POST", "/api/demo"],
      ["POST", "/api/auth/change-password"],
      ["POST", "/api/compliance"],
    ] as const) {
      expect(allows(apiRule(m, p), billingActor), `${m} ${p}`).toBe(false);
    }

    // Cannot edit or cancel an old voucher, but can correct today's.
    const today = "2026-12-22";
    expect(voucherChangeRefusal(billingActor, { voucherType: "sales", voucherDate: "2026-12-21" }, today, false)).toMatch(/only entries dated today/);
    expect(voucherChangeRefusal(billingActor, { voucherType: "sales", voucherDate: today }, today, false)).toBeNull();
    expect(voucherChangeRefusal(billingActor, { voucherType: "purchase", voucherDate: today }, today, false)).toMatch(/do not have access/);
    // Where sales need approval, only an approver may change one.
    expect(voucherChangeRefusal(billingActor, { voucherType: "sales", voucherDate: today }, today, true)).toMatch(/need approval/);
    expect(voucherChangeRefusal(accountantActor, { voucherType: "sales", voucherDate: "2026-04-01" }, today, true)).toBeNull();
    expect(voucherChangeRefusal(OWNER_ACTOR, { voucherType: "journal", voucherDate: "2026-04-01" }, today, true)).toBeNull();
    expect(voucherChangeRefusal(viewerActor, { voucherType: "sales", voucherDate: today }, today, false)).toMatch(/view only/);
  });

  it("role defaults: accountant has everything but users and backups, view only never approves or edits", () => {
    expect(ROLE_DEFAULTS.accountant).not.toContain("team");
    expect(ROLE_DEFAULTS.accountant).toContain("reportsFinancial");
    expect(ROLE_DEFAULTS.viewer).not.toContain("approve");
    expect(ROLE_DEFAULTS.viewer).not.toContain("editOld");
    // What the owner ticks is cleaned: nobody but the owner gets "team".
    expect(cleanPermissions([...ALL_PERMISSIONS, "made-up"], "accountant")).not.toContain("team");
    expect(cleanPermissions([...ALL_PERMISSIONS], "viewer")).not.toContain("approve");
    expect(cleanPermissions(["sales", "nonsense"], "billing")).toEqual(["sales"]);
    expect(allows(pageRule("/reports/profit-loss"), accountantActor)).toBe(true);
    expect(allows(pageRule("/settings/team"), accountantActor)).toBe(false);
    expect(allows(apiRule("GET", "/api/backup"), accountantActor)).toBe(false);
    // An address nobody listed is refused for everyone but the owner.
    expect(apiRule("GET", "/api/something-new")).toBeNull();
    expect(allows(apiRule("GET", "/api/something-new"), accountantActor)).toBe(false);
    expect(allows(apiRule("GET", "/api/something-new"), OWNER_ACTOR)).toBe(true);
    expect(allows(pageRule("/something-new"), accountantActor)).toBe(false);
  });

  it("every API address has a rule and runs the sign-in and permission check", () => {
    const routes = listApiRoutes();
    expect(routes.length).toBeGreaterThan(40);
    const publicOnes = new Set(["auth/login", "auth/logout", "auth/setup", "auth/status", "health"]);
    for (const r of routes) {
      expect(r.methods.length, `${r.file} exports a method`).toBeGreaterThan(0);
      if (publicOnes.has(r.file)) {
        for (const m of r.methods) expect(apiRule(m, r.url), `${m} ${r.url}`).toBe("public");
        continue;
      }
      // Every handler in the file starts with the guard.
      const guards = (r.source.match(/requireApiAuth\(req\)/g) ?? []).length;
      expect(guards, `${r.file}: one guard per handler`).toBe(r.methods.length);
      for (const m of r.methods) {
        const rule = apiRule(m, r.url);
        if (r.file === "auth/change-password") {
          expect(rule, "only the owner changes the owner password").toBeNull();
          continue;
        }
        expect(rule, `${m} ${r.url} has no rule, so only the owner could use it`).not.toBeNull();
        expect(rule, `${m} ${r.url} must not be open without sign-in`).not.toBe("public");
        // No address that changes data is open to every signed-in user, except a person's own display choices and choosing a company.
        if (m !== "GET" && rule === "any") expect(["/api/preferences", "/api/team/companies/switch"]).toContain(r.url);
      }
    }
  });

  it("every screen has a rule and opens only through the gate", () => {
    const pages = listPages();
    expect(pages.length).toBeGreaterThan(30);
    for (const p of pages) {
      const url = "/" + p.file.replace(/\/?page\.tsx$/, "").replace(/\[[^\]]+\]/g, "x1");
      const rule = pageRule(url === "/" ? "/" : url, "?type=sales");
      expect(rule, `${url} has no rule`).not.toBeNull();
      if (rule === "public") {
        expect(["/login", "/no-access", "/p/x1"]).toContain(url);
        continue;
      }
      expect(/getDb\(\)|guardPage\(\)/.test(p.source), `${p.file} must open the books through the gate`).toBe(true);
      // The gate sends people away by throwing; a screen must not swallow that.
      const beforeGate = p.source.slice(0, p.source.search(/getDb\(\)|guardPage\(\)/));
      expect((beforeGate.match(/try \{/g) ?? []).length, `${p.file}: gate inside try`).toBe((beforeGate.match(/\} catch/g) ?? []).length);
    }
  });
});

describe("Stage 8 sign-in for team members", () => {
  it("a made-up cookie is refused; team members sign in with their own name and password", () => {
    const { db } = app();
    setOwnerPassword(db, BIZ, "owner-pass-1");
    expect(hasTeamUsers()).toBe(false);
    const bina = createTeamUser({ name: "Bina", username: "Bina.K", role: "billing", password: "bina-pass-1" });
    expect(bina.username).toBe("bina.k");
    expect(bina.permissions).toEqual(ROLE_DEFAULTS.billing);
    expect(hasTeamUsers()).toBe(true);
    expect(checkTeamLogin("bina.k", "wrong")).toBeNull();
    expect(checkTeamLogin("nobody", "bina-pass-1")).toBeNull();
    expect(checkTeamLogin("BINA.K", "bina-pass-1")?.id).toBe(bina.id);
    // The password is never stored as typed.
    const stored = (sqliteOf(db).prepare("SELECT password_hash AS h FROM app_users WHERE id = ?").get(bina.id) as { h: string }).h;
    expect(stored).not.toContain("bina-pass-1");

    expect(() => createTeamUser({ name: "Other", username: "bina.k", role: "viewer", password: "abcdef" })).toThrow(/already taken/);
    expect(() => createTeamUser({ name: "Other", username: "owner", role: "viewer", password: "abcdef" })).toThrow(/kept for the owner/);
    expect(() => createTeamUser({ name: "Other", username: "ok.name", role: "owner", password: "abcdef" })).toThrow(/one owner/);
    expect(() => createTeamUser({ name: "Other", username: "ok.name", role: "viewer", password: "123" })).toThrow(/at least 6/);
    expect(() => createTeamUser({ name: "Other", username: "a b", role: "viewer", password: "abcdef" })).toThrow(/3 to 30 characters/);

    const token = createSessionToken(db, BIZ, bina.name, bina.id);
    const ownerToken = createSessionToken(db, BIZ, "Owner");
    expect(actorFromToken("made-up-value")).toBeNull();
    expect(actorFromToken(undefined)).toBeNull();
    expect(actorFromToken(token.slice(0, -2) + "xx")).toBeNull();
    expect(actorFromToken(token)?.role).toBe("billing");
    expect(actorFromToken(ownerToken)?.role).toBe("owner");

    // The guard on every address.
    expect(statusOf(requireApiAuth(request("GET", "/api/parties")))).toBe(401);
    expect(statusOf(requireApiAuth(request("GET", "/api/parties", "anything")))).toBe(401);
    expect(statusOf(requireApiAuth(request("GET", "/api/parties", token)))).toBe(200);
    expect(statusOf(requireApiAuth(request("POST", "/api/vouchers", token)))).toBe(200);
    expect(statusOf(requireApiAuth(request("GET", "/api/reports/profit-loss/export", token)))).toBe(403);
    expect(statusOf(requireApiAuth(request("PUT", "/api/settings/business", token)))).toBe(403);
    expect(statusOf(requireApiAuth(request("POST", "/api/customise", token)))).toBe(403);
    expect(statusOf(requireApiAuth(request("GET", "/api/team", token)))).toBe(403);
    expect(statusOf(requireApiAuth(request("POST", "/api/auth/change-password", token)))).toBe(403);
    expect(statusOf(requireApiAuth(request("GET", "/api/reports/profit-loss/export", ownerToken)))).toBe(200);
    expect(statusOf(requireApiAuth(request("POST", "/api/auth/change-password", ownerToken)))).toBe(200);

    // A view-only person reads but never changes.
    const vik = createTeamUser({ name: "Vik", username: "vik", role: "viewer", password: "vik-pass-1" });
    const vikToken = createSessionToken(db, BIZ, vik.name, vik.id);
    expect(statusOf(requireApiAuth(request("GET", "/api/reports/profit-loss/export", vikToken)))).toBe(200);
    expect(statusOf(requireApiAuth(request("POST", "/api/vouchers", vikToken)))).toBe(403);
    expect(statusOf(requireApiAuth(request("POST", "/api/parties", vikToken)))).toBe(403);
    expect(statusOf(requireApiAuth(request("PATCH", "/api/preferences", vikToken)))).toBe(200);

    // Changing what a person may do signs them out everywhere; so does stopping their access.
    updateTeamUser(bina.id, { permissions: ["sales"] });
    expect(actorFromToken(token)).toBeNull();
    expect(statusOf(requireApiAuth(request("GET", "/api/parties", token)))).toBe(401);
    const token2 = createSessionToken(db, BIZ, bina.name, bina.id);
    expect(actorFromToken(token2)?.permissions).toEqual(["sales"]);
    updateTeamUser(bina.id, { isActive: false });
    expect(actorFromToken(createSessionToken(db, BIZ, bina.name, bina.id))).toBeNull();
    expect(checkTeamLogin("bina.k", "bina-pass-1")).toBeNull();
    expect(listTeamUsers().find((u) => u.id === bina.id)?.isActive).toBe(false);
  });

  it("the edit log records who did it", () => {
    const { db, sqlite } = app();
    const asha = createTeamUser({ name: "Asha", username: "asha", role: "accountant", password: "asha-pass-1" });
    enterRequest({ actor: { ...actorOf(asha), companyIds: null }, companyId: MAIN_COMPANY_ID });
    writeAuditLog(db, { businessId: BIZ, entityType: "party", entityId: "p1", action: "create", actorName: "Owner" });
    const row = sqlite.prepare("SELECT actor_name AS a FROM audit_logs WHERE entity_id = 'p1'").get() as { a: string };
    expect(row.a).toBe("Asha");
  });
});

describe("Stage 8 more than one company", () => {
  it("each company has its own books, and a person opens only the companies they were given", () => {
    const { db, sqlite } = app();
    setOwnerPassword(db, BIZ, "owner-pass-1");
    const main = makeParty(db, "Main Customer", "customer");
    const item = makeGoods(db, "Main Item");
    postVoucherBody(db, BIZ, saleBody(main.id, item.id, "2026-12-01"));
    expect(voucherCount(sqlite)).toBe(1);

    const second = createCompany("Second Traders");
    expect(second.id).toMatch(/^c_[a-f0-9]{12}$/);
    expect(() => createCompany("second traders")).toThrow(/already exists/);
    expect(() => createCompany("  ")).toThrow(/Enter the company/);
    expect(listCompanies().map((c) => c.name)).toContain("Second Traders");

    const db2 = getCompanyDb(second.id);
    const sqlite2 = sqliteOf(db2);
    expect(ensureDefaultWorkspace(db2).businessName).toBe("Second Traders");
    // The new company starts empty, with its own chart of accounts.
    expect(voucherCount(sqlite2)).toBe(0);
    expect((sqlite2.prepare("SELECT COUNT(*) AS n FROM parties").get() as { n: number }).n).toBe(0);
    expect((sqlite2.prepare("SELECT COUNT(*) AS n FROM accounts").get() as { n: number }).n).toBeGreaterThan(10);
    const p2 = makeParty(db2, "Second Customer", "customer");
    const i2 = makeGoods(db2, "Second Item");
    postVoucherBody(db2, BIZ, saleBody(p2.id, i2.id, "2026-12-02"));
    postVoucherBody(db2, BIZ, saleBody(p2.id, i2.id, "2026-12-03"));
    expect(voucherCount(sqlite2)).toBe(2);
    expect(voucherCount(sqlite)).toBe(1);
    expect(sqlite.prepare("SELECT 1 FROM parties WHERE name = 'Second Customer'").get()).toBeUndefined();
    assertAllInvariants(db, sqlite);
    assertAllInvariants(db2, sqlite2);

    // The request decides which books an address works on.
    const bina = createTeamUser({ name: "Bina", username: "bina", role: "billing", password: "bina-pass-1", companyIds: [second.id] });
    const token = createSessionToken(db, BIZ, bina.name, bina.id);
    expect(statusOf(requireApiAuth(request("GET", "/api/parties", token, second.id)))).toBe(200);
    expect(voucherCount(sqliteOf(getDb()))).toBe(2);
    // She was not given the first company: asking for it lands her in her own.
    expect(statusOf(requireApiAuth(request("GET", "/api/parties", token, MAIN_COMPANY_ID)))).toBe(200);
    expect(voucherCount(sqliteOf(getDb()))).toBe(2);
    expect(statusOf(requireApiAuth(request("GET", "/api/parties", token, "c_000000000000")))).toBe(200);
    expect(voucherCount(sqliteOf(getDb()))).toBe(2);
    // The owner opens either.
    const ownerToken = createSessionToken(db, BIZ, "Owner");
    expect(statusOf(requireApiAuth(request("GET", "/api/parties", ownerToken)))).toBe(200);
    expect(voucherCount(sqliteOf(getDb()))).toBe(1);
    expect(statusOf(requireApiAuth(request("GET", "/api/parties", ownerToken, second.id)))).toBe(200);
    expect(voucherCount(sqliteOf(getDb()))).toBe(2);
    // A made-up company name in the cookie can never reach a file outside the list.
    expect(statusOf(requireApiAuth(request("GET", "/api/parties", ownerToken, "../../other")))).toBe(200);
    expect(voucherCount(sqliteOf(getDb()))).toBe(1);

    // A customer's view-only link finds its own company.
    saveFeatureSwitches(db2, BIZ, { gettingPaid: true });
    const linkToken = createCustomerLink(db2, BIZ, p2.id);
    expect(findCompanyDbByCustomerToken(linkToken)).toBe(db2);
    expect(findCompanyDbByCustomerToken("x".repeat(30))).toBeNull();

    // Renaming changes the name in the list and on that company's own bills, and nowhere else.
    renameCompany(second.id, "Second Traders LLP");
    expect(listCompanies().find((c) => c.id === second.id)?.name).toBe("Second Traders LLP");
    expect(ensureDefaultWorkspace(db2).businessName).toBe("Second Traders LLP");
    expect(ensureDefaultWorkspace(db).businessName).not.toBe("Second Traders LLP");
    expect(() => renameCompany(second.id, ensureDefaultWorkspace(db).businessName)).toThrow(/already exists/);

    // A hidden company leaves the list but keeps its file.
    setCompanyActive(second.id, false);
    expect(listCompanies().some((c) => c.id === second.id)).toBe(false);
    expect(listCompanies(true).some((c) => c.id === second.id)).toBe(true);
    expect(() => setCompanyActive(MAIN_COMPANY_ID, false)).toThrow(/cannot be hidden/);
    expect(fs.existsSync(listCompanyFiles()[0]!.fullPath)).toBe(true);
  });

  it("a backup holds every company and a restore brings each one back", () => {
    const { db, sqlite, dbPath, tmpDir } = app();
    makeParty(db, "Main Customer", "customer");
    const second = createCompany("Second Traders");
    const db2 = getCompanyDb(second.id);
    makeParty(db2, "Kept In Backup", "customer");

    sqlite.pragma("wal_checkpoint(TRUNCATE)");
    flushCompanyDbs();
    const entries: ZipEntry[] = [{ name: "app.db", data: fs.readFileSync(dbPath) }];
    for (const c of listCompanyFiles()) entries.push({ name: `companies/${c.fileName}`, data: fs.readFileSync(c.fullPath) });
    // A name a company file never has is ignored on restore.
    entries.push({ name: "companies/other-name.db", data: Buffer.from("SQLite format 3\0junk") });
    const zip = createZipBuffer(entries);
    // A backup that tries to write outside its own folders is refused outright.
    const evil = createZipBuffer([...entries, { name: "companies/../../evil.db", data: Buffer.from("SQLite format 3\0junk") }]);
    expect(() => validateAndRestoreBackupZip({ zipBuffer: evil, dbPath, uploadsDir: path.join(tmpDir, "uploads"), companiesDir: companiesDir() })).toThrow(/unsafe name/);

    // After the backup, the second company gets another party; the restore must undo that.
    makeParty(db2, "Added After Backup", "customer");
    const file = listCompanyFiles()[0]!.fullPath;
    validateAndRestoreBackupZip({
      zipBuffer: zip,
      dbPath,
      uploadsDir: path.join(tmpDir, "uploads"),
      companiesDir: companiesDir(),
      closeActiveDb: () => {
        closeCompanyDbs();
        sqlite.close();
        globalThis.__appDb = undefined;
        globalThis.__appSqlite = undefined;
      },
    });
    expect(fs.existsSync(path.join(companiesDir(), "other-name.db"))).toBe(false);
    expect(fs.existsSync(path.join(path.dirname(tmpDir), "evil.db"))).toBe(false);
    const restored = sqliteOf(getCompanyDb(second.id));
    expect(fs.existsSync(file)).toBe(true);
    expect(restored.prepare("SELECT 1 FROM parties WHERE name = 'Kept In Backup'").get()).toBeTruthy();
    expect(restored.prepare("SELECT 1 FROM parties WHERE name = 'Added After Backup'").get()).toBeUndefined();
    globalThis.__appSqlite?.close();
  });
});

describe("Stage 8 approval before posting", () => {
  it("is off to begin with; a request posts nothing until an approver accepts it", () => {
    const { db, sqlite } = app();
    expect(getApprovalSettings(db, BIZ).voucherTypes).toEqual([]);
    expect(getApprovalMenuState(db, BIZ)).toEqual({ enabled: false, pending: 0 });
    for (const t of VOUCHER_TYPES) expect(voucherNeedsApproval(db, BIZ, t)).toBe(false);

    const cust = makeParty(db, "Approval Customer", "customer");
    const item = makeGoods(db, "Approval Item", 1800, 50_000);
    expect(() => saveApprovalSettings(db, BIZ, { voucherTypes: ["made_up"] })).toThrow(/from the list/);
    saveApprovalSettings(db, BIZ, { voucherTypes: ["sales", "payment"] });
    expect(voucherNeedsApproval(db, BIZ, "sales")).toBe(true);
    expect(voucherNeedsApproval(db, BIZ, "purchase")).toBe(false);

    const body = saleBody(cust.id, item.id, "2026-12-10", { idempotencyKey: "req-1" });
    // 2 x 100.00 + 18% = 236.00
    expect(estimateVoucherAmountPaise(body)).toBe(23_600);
    const stockBefore = stockRows(sqlite);
    const tbBefore = getTrialBalance(db, { businessId: BIZ, asOfDate: "2027-03-31" });
    // The dry run gives the exact amount the voucher would be posted for.
    expect(dryRunVoucher(db, BIZ, body).amountPaise).toBe(23_600);
    const req = requestApproval(db, BIZ, { voucherType: "sales", amountPaise: estimateVoucherAmountPaise(body), partyId: cust.id, voucherDate: body.voucherDate, payload: body, requestedBy: "Bina" });
    expect(req.status).toBe("pending");
    expect(req.summary).toBe("Sales invoice for Approval Customer dated 10/12/2026");
    // The same save sent twice files one request.
    expect(requestApproval(db, BIZ, { voucherType: "sales", amountPaise: 23_600, partyId: cust.id, voucherDate: body.voucherDate, payload: body, requestedBy: "Bina" }).id).toBe(req.id);
    // Nothing is in the books, the stock or the numbering.
    expect(voucherCount(sqlite)).toBe(0);
    expect(stockRows(sqlite)).toBe(stockBefore);
    expect(getTrialBalance(db, { businessId: BIZ, asOfDate: "2027-03-31" }).totalDebitPaise).toBe(tbBefore.totalDebitPaise);
    expect(getApprovalMenuState(db, BIZ)).toEqual({ enabled: true, pending: 1 });
    expect(listApprovals(db, BIZ, { status: "pending", requestedBy: "Someone Else" }).totalCount).toBe(0);
    expect(listApprovals(db, BIZ, { status: "pending", requestedBy: "Bina" }).totalCount).toBe(1);
    const shown = describeApproval(db, BIZ, req.id);
    expect(shown.details.find((d) => d.label === "Party")?.value).toBe("Approval Customer");
    expect(shown.lines).toEqual([{ name: "Approval Item", qty: "2", rate: "100.00" }]);

    // Refusing needs a reason and posts nothing.
    const second = requestApproval(db, BIZ, { voucherType: "sales", amountPaise: 23_600, partyId: cust.id, voucherDate: "2026-12-11", payload: saleBody(cust.id, item.id, "2026-12-11"), requestedBy: "Bina" });
    expect(() => decideApproval(db, BIZ, second.id, { decision: "reject", decidedBy: "Asha" })).toThrow(/short reason/);
    const refused = decideApproval(db, BIZ, second.id, { decision: "reject", note: "Wrong rate", decidedBy: "Asha" });
    expect(refused.status).toBe("rejected");
    expect(refused.decisionNote).toBe("Wrong rate");
    expect(voucherCount(sqlite)).toBe(0);

    // Approving posts it as an ordinary voucher, first in its series.
    const approved = decideApproval(db, BIZ, req.id, { decision: "approve", decidedBy: "Asha" });
    expect(approved.status).toBe("approved");
    expect(approved.voucherNumber).toBe("INV/0001");
    expect(approved.decidedBy).toBe("Asha");
    expect(voucherCount(sqlite)).toBe(1);
    expect(() => decideApproval(db, BIZ, req.id, { decision: "approve", decidedBy: "Asha" })).toThrow(/already decided/);
    expect(() => decideApproval(db, BIZ, second.id, { decision: "approve", decidedBy: "Asha" })).toThrow(/already decided/);
    expect(voucherCount(sqlite)).toBe(1);
    assertAllInvariants(db, sqlite);

    // Screens that post in one step (counter billing, uploads, recurring invoices) cannot be used to
    // get round approval: they are refused for anyone who is not an approver.
    enterRequest({ actor: { ...billingActor, companyIds: null }, companyId: MAIN_COMPANY_ID });
    expect(() => assertMayPostWithoutApproval(db, BIZ, ["sales", "receipt"])).toThrow(/Sales invoices need approval/);
    expect(() => assertMayPostWithoutApproval(db, BIZ, ["payment", "journal"])).toThrow(/Payments need approval/);
    expect(() => assertMayPostWithoutApproval(db, BIZ, ["purchase"])).not.toThrow();
    enterRequest({ actor: { ...accountantActor, companyIds: null }, companyId: MAIN_COMPANY_ID });
    expect(() => assertMayPostWithoutApproval(db, BIZ, ["sales", "receipt"])).not.toThrow();
    // Quotations and sales orders are for sales people; purchase orders and goods receipts for purchases.
    enterRequest({ actor: { ...billingActor, companyIds: null }, companyId: MAIN_COMPANY_ID });
    expect(() => assertCanTradeSide("sales")).not.toThrow();
    expect(() => assertCanTradeSide("purchase")).toThrow(/do not have access/);
    enterRequest({ actor: { ...OWNER_ACTOR, companyIds: null }, companyId: MAIN_COMPANY_ID });

    const log = sqlite.prepare("SELECT reason FROM audit_logs WHERE entity_type = 'approval' ORDER BY created_at").all() as Array<{ reason: string }>;
    expect(log.map((l) => l.reason).join(" | ")).toMatch(/Sent for approval.*Refused.*Wrong rate.*Approved.*entered by Bina/);
  });

  it("a request that could never be posted is refused when it is made, and one that has gone stale stays pending", () => {
    const { db, sqlite } = app();
    const cust = makeParty(db, "Stale Customer", "customer");
    const item = makeGoods(db, "Stale Item", 1800, 5_000);
    saveApprovalSettings(db, BIZ, { voucherTypes: ["sales"] });
    // No party: refused at once, exactly as a direct save would be.
    const bad = createVoucherSchema.parse({ voucherType: "sales", voucherDate: "2026-12-10", lines: [{ itemId: item.id, qtyMilli: 1_000, rateTenK: 1_000_000, gstRateBps: 1800 }] });
    expect(() => dryRunVoucher(db, BIZ, bad)).toThrow(/Party is required/);
    expect(voucherCount(sqlite)).toBe(0);

    // A request for a date that is then locked cannot be approved; it stays pending and nothing is posted.
    const body = saleBody(cust.id, item.id, "2026-12-10");
    dryRunVoucher(db, BIZ, body);
    const req = requestApproval(db, BIZ, { voucherType: "sales", amountPaise: 23_600, partyId: cust.id, voucherDate: body.voucherDate, payload: body, requestedBy: "Bina" });
    sqlite
      .prepare("INSERT INTO period_locks (id, business_id, from_date, to_date, reason, locked_at) VALUES ('lock1', ?, '2026-12-01', '2026-12-31', 'test', ?)")
      .run(BIZ, new Date().toISOString());
    expect(() => decideApproval(db, BIZ, req.id, { decision: "approve", decidedBy: "Asha" })).toThrow(/locked/);
    expect(listApprovals(db, BIZ, { status: "pending" }).totalCount).toBe(1);
    expect(voucherCount(sqlite)).toBe(0);
    assertAllInvariants(db, sqlite);
  });
});

describe("Stage 8 gate", () => {
  it("the five invariants hold through 500+ mixed operations with approvals, two companies and bank imports", () => {
    const main = app();
    let requested = 0;
    let approvedCount = 0;
    let refusedCount = 0;
    let otherCompanyOps = 0;
    let second: { db: TestDb; sqlite: TestSqlite; partyId: string; itemId: string } | null = null;
    const run = runMixedOperations({
      seed: 80808,
      count: 700,
      extraShare: 0.25,
      prefix: "acc-stage8-gate-",
      setup: (ctx) => {
        // The mixed run uses its own database; make it the app's main one so companies sit beside it.
        process.env.DATABASE_PATH = sqliteOf(ctx.db).name;
        globalThis.__appDb = ctx.db;
        globalThis.__appSqlite = ctx.sqlite;
        globalThis.__companyDbs = new Map();
        saveApprovalSettings(ctx.db, BIZ, { voucherTypes: ["sales", "payment", "journal"] });
        const company = createCompany("Gate Second Company");
        const db2 = getCompanyDb(company.id) as TestDb;
        second = { db: db2, sqlite: sqliteOf(db2) as TestSqlite, partyId: makeParty(db2, "Gate Second Customer", "customer").id, itemId: makeGoods(db2, "Gate Second Item").id };
      },
      extraOp: (ctx, _i, date) => {
        const { db, rnd, pick } = ctx;
        const r = rnd();
        if (r < 0.45) {
          // A billing user's sale: checked, then filed for approval.
          const body = saleBody(pick(ctx.customers).id, pick(ctx.goods).id, date, { lines: [{ itemId: pick(ctx.goods).id, qtyMilli: 1_000 * (1 + Math.floor(rnd() * 3)), rateTenK: 1_200_000, gstRateBps: 1800 }] });
          try {
            dryRunVoucher(db, BIZ, body);
          } catch {
            return false;
          }
          requestApproval(db, BIZ, { voucherType: "sales", amountPaise: estimateVoucherAmountPaise(body), partyId: body.partyId ?? null, voucherDate: date, payload: body, requestedBy: "Bina" });
          requested += 1;
          return true;
        }
        if (r < 0.85) {
          const pending = listApprovals(db, BIZ, { status: "pending", pageSize: 200 }).rows;
          if (pending.length === 0) return false;
          const target = pick(pending);
          if (rnd() < 0.75) {
            try {
              decideApproval(db, BIZ, target.id, { decision: "approve", decidedBy: "Asha" });
              approvedCount += 1;
            } catch {
              // Stock or a lock changed since the request: it stays pending.
              return false;
            }
          } else {
            decideApproval(db, BIZ, target.id, { decision: "reject", note: "Not now", decidedBy: "Asha" });
            refusedCount += 1;
          }
          return true;
        }
        // Work in the other company at the same time.
        postVoucherBody(second!.db, BIZ, saleBody(second!.partyId, second!.itemId, date));
        otherCompanyOps += 1;
        return true;
      },
    });
    cleanups.push(() => {
      closeCompanyDbs();
      run.cleanup();
    });
    try {
      expect(run.stats.created + run.stats.edited + run.stats.cancelled + run.stats.bankRows + run.stats.extra).toBeGreaterThanOrEqual(500);
      expect(run.stats.edited).toBeGreaterThan(8);
      expect(run.stats.cancelled).toBeGreaterThan(4);
      expect(run.stats.bankRows).toBeGreaterThan(12);
      expect(requested).toBeGreaterThan(20);
      expect(approvedCount).toBeGreaterThan(10);
      expect(refusedCount).toBeGreaterThan(2);
      expect(otherCompanyOps).toBeGreaterThan(5);
      assertAllInvariants(run.db, run.sqlite);
      assertAllInvariants(second!.db, second!.sqlite);
      // Every approved request has a live voucher; pending and refused ones have none.
      const rows = run.sqlite.prepare("SELECT status, voucher_id AS v FROM approval_requests").all() as Array<{ status: string; v: string | null }>;
      for (const row of rows) {
        if (row.status === "approved") expect(run.sqlite.prepare("SELECT 1 FROM vouchers WHERE id = ?").get(row.v)).toBeTruthy();
        else expect(row.v).toBeNull();
      }
      expect(rows.filter((r) => r.status === "approved").length).toBe(approvedCount);
      // The second company holds only its own sales.
      expect(voucherCount(second!.sqlite)).toBe(otherCompanyOps);
    } finally {
      void main;
    }
  }, 240_000);
});

describe("Stage 8 review pass 1: faults found by an independent review", () => {
  it("a 'preview only' flag can never post a receipt, payment or journal", () => {
    const { db, sqlite } = app();
    const cust = makeParty(db, "Preview Customer", "customer");
    const cash = (sqlite.prepare("SELECT a.id FROM accounts a JOIN account_groups g ON g.id = a.group_id WHERE g.code = 'CASH_IN_HAND' LIMIT 1").get() as { id: string }).id;
    const before = (sqlite.prepare("SELECT COUNT(*) AS n FROM vouchers").get() as { n: number }).n;
    const receipt = postVoucherBody(db, BIZ, createVoucherSchema.parse({ voucherType: "receipt", voucherDate: "2026-12-10", partyId: cust.id, cashBankAccountId: cash, amountPaise: 50_000, previewWarnings: true }));
    expect(receipt).toEqual({ status: 200, json: { warnings: [] } });
    const journal = postVoucherBody(db, BIZ, createVoucherSchema.parse({ voucherType: "journal", voucherDate: "2026-12-10", previewWarnings: true, journalLines: [] }));
    expect(journal).toEqual({ status: 200, json: { warnings: [] } });
    expect((sqlite.prepare("SELECT COUNT(*) AS n FROM vouchers").get() as { n: number }).n).toBe(before);
  });

  it("opening balances, bank undo and TDS follow the same rules as any other entry", () => {
    const { db, sqlite } = app();
    // An opening balance posts a journal dated at the start of the year: journals and old entries are needed.
    expect(openingBalanceRefusal(billingActor, false)).toMatch(/opening balance/i);
    expect(openingBalanceRefusal(accountantActor, false)).toBeNull();
    expect(openingBalanceRefusal(accountantActor, true)).toBeNull();
    expect(openingBalanceRefusal({ ...accountantActor, permissions: accountantActor.permissions.filter((p) => p !== "approve") }, true)).toMatch(/approval/);
    expect(openingBalanceRefusal(OWNER_ACTOR, true)).toBeNull();
    // TDS deducted by a customer is a receipt; deducted by us is a payment.
    expect(tdsVoucherType("deducted_by_customer")).toBe("receipt");
    expect(tdsVoucherType("deducted_by_us")).toBe("payment");

    // Undoing a bank import cancels its vouchers, so each of them is checked like a cancellation.
    const cust = makeParty(db, "Undo Customer", "customer");
    const batch = makeBankBatch(db);
    batch.addRow({ txnDate: "2026-12-01", narration: "NEFT in", creditPaise: 40_000, partyId: cust.id });
    postConfirmedBankRows(db, BIZ, batch.batchId);
    const posted = listBatchPostedVouchers(db, BIZ, batch.batchId);
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ voucherType: "receipt", voucherDate: "2026-12-01" });
    const uploader: Actor = { userId: "u9", name: "Uma", role: "accountant", permissions: ["uploads", "money"] };
    expect(voucherChangeRefusal(uploader, posted[0]!, "2026-12-22", false)).toMatch(/only entries dated today/);
    expect(voucherChangeRefusal(uploader, posted[0]!, "2026-12-01", true)).toMatch(/need approval/);
    void sqlite;
  });

  it("a person with no company they may open is refused, never given the first company", () => {
    const { db } = app();
    setOwnerPassword(db, BIZ, "owner-pass-1");
    const second = createCompany("Only Company B");
    expect(() => createTeamUser({ name: "Nobody", username: "nobody", role: "billing", password: "abcdef1", companyIds: [] })).toThrow(/at least one company/);
    const bina = createTeamUser({ name: "Bina", username: "bina", role: "billing", password: "bina-pass-1", companyIds: [second.id] });
    const token = createSessionToken(db, BIZ, bina.name, bina.id);
    expect(statusOf(requireApiAuth(request("GET", "/api/parties", token)))).toBe(200);
    setCompanyActive(second.id, false);
    expect(resolveCompanyId({ role: "billing", companyIds: [second.id] }, undefined)).toBeNull();
    expect(statusOf(requireApiAuth(request("GET", "/api/parties", token)))).toBe(403);
    expect(statusOf(requireApiAuth(request("GET", "/api/parties", token, MAIN_COMPANY_ID)))).toBe(403);
    expect(() => updateTeamUser(bina.id, { companyIds: [] })).toThrow(/at least one company/);
  });

  it("a disguised address gets the same rule as the plain one", () => {
    expect(allows(pageRule("/reports/profit-los%73"), billingActor)).toBe(false);
    const other: Actor = { userId: "u7", name: "Rep", role: "accountant", permissions: ["reportsOther"] };
    expect(allows(pageRule("/reports/sales-register"), other)).toBe(true);
    expect(allows(pageRule("/reports/profit-los%73"), other)).toBe(false);
    expect(allows(pageRule("/reports/%70rofit-loss"), other)).toBe(false);
    expect(allows(apiRule("GET", "/api/reports/profit-los%73/export"), other)).toBe(false);
    expect(allows(apiRule("GET", "/api/reports/trial%2Dbalance/export"), other)).toBe(false);
    expect(allows(apiRule("GET", "/api/%62ackup"), other)).toBe(false);
    // An address that cannot be decoded is owner only.
    expect(apiRule("GET", "/api/reports/%E0%A4%A/export")).toBeNull();
    expect(pageRule("/reports/%E0%A4%A")).toBeNull();
  });

  it("counter settings need the settings permission; approval requests belong to the person, not the name", () => {
    const { db } = app();
    expect(counterActionPermission("saveSettings")).toBe("settings");
    expect(counterActionPermission("sale")).toBe("sales");
    saveApprovalSettings(db, BIZ, { voucherTypes: ["sales"] });
    const cust = makeParty(db, "Owner Of Request", "customer");
    const item = makeGoods(db, "Request Item");
    const body = saleBody(cust.id, item.id, "2026-12-10");
    const mine = requestApproval(db, BIZ, { voucherType: "sales", amountPaise: 23_600, partyId: cust.id, voucherDate: body.voucherDate, payload: body, requestedBy: "Sam", requestedById: "usr_a" });
    // Two people with the same display name do not see each other's requests.
    expect(listApprovals(db, BIZ, { requestedById: "usr_a" }).totalCount).toBe(1);
    expect(listApprovals(db, BIZ, { requestedById: "usr_b" }).totalCount).toBe(0);
    expect(mine.requestedById).toBe("usr_a");
  });

  it("sign-in guessing is capped per sign-in name even when the caller changes its apparent address", () => {
    const { db } = app();
    setOwnerPassword(db, BIZ, "owner-pass-1");
    // 30 wrong guesses for one name from 30 different "addresses" lock that name.
    let locked = false;
    for (let i = 0; i < NAME_MAX_FAILED_ATTEMPTS; i++) {
      recordFailedLoginAttempt(db, BIZ, `10.0.0.${i}`);
      locked = recordFailedLoginAttempt(db, BIZ, nameLockKey("owner"), NAME_MAX_FAILED_ATTEMPTS).locked;
    }
    expect(locked).toBe(true);
    expect(getLoginLockStatus(db, BIZ, nameLockKey("owner")).locked).toBe(true);
    // Another name is not affected, and the store of attempts does not grow without limit.
    expect(getLoginLockStatus(db, BIZ, nameLockKey("bina")).locked).toBe(false);
    for (let i = 0; i < 700; i++) recordFailedLoginAttempt(db, BIZ, `172.16.${Math.floor(i / 250)}.${i % 250}`);
    expect(countLoginLockSlots(db, BIZ)).toBeLessThanOrEqual(520);
    // A signed-in session keeps working while the name is locked.
    expect(actorFromToken(createSessionToken(db, BIZ, "Owner"))?.role).toBe("owner");
  });

  it("a restore checks every company file and keeps a safety copy of each", () => {
    const { db, sqlite, dbPath, tmpDir } = app();
    const second = createCompany("Restore Check Co");
    makeParty(getCompanyDb(second.id), "Must Survive", "customer");
    sqlite.pragma("wal_checkpoint(TRUNCATE)");
    flushCompanyDbs();
    const file = listCompanyFiles()[0]!;
    const good = fs.readFileSync(file.fullPath);
    // A company file that is cut short is refused, and nothing at all is replaced.
    const broken = createZipBuffer([{ name: "app.db", data: fs.readFileSync(dbPath) }, { name: `companies/${file.fileName}`, data: good.subarray(0, Math.floor(good.length / 2)) }]);
    expect(() => validateAndRestoreBackupZip({ zipBuffer: broken, dbPath, uploadsDir: path.join(tmpDir, "uploads"), companiesDir: companiesDir() })).toThrow(/company file that is damaged, so nothing was restored/);
    expect(sqliteOf(getCompanyDb(second.id)).prepare("SELECT 1 FROM parties WHERE name = 'Must Survive'").get()).toBeTruthy();
    // A good restore leaves a safety copy of the company file it replaced.
    const ok = createZipBuffer([{ name: "app.db", data: fs.readFileSync(dbPath) }, { name: `companies/${file.fileName}`, data: good }]);
    validateAndRestoreBackupZip({
      zipBuffer: ok, dbPath, uploadsDir: path.join(tmpDir, "uploads"), companiesDir: companiesDir(),
      closeActiveDb: () => {
        closeCompanyDbs();
        sqlite.close();
        globalThis.__appDb = undefined;
        globalThis.__appSqlite = undefined;
      },
    });
    expect(fs.readdirSync(companiesDir()).some((f) => f.startsWith(`${file.fileName}.pre-restore-`))).toBe(true);
    globalThis.__appSqlite?.close();
    void db;
  });
});

describe("Review pass 2: access faults found by a second independent review", () => {
  it("a save sent again changes nothing, and a key typed by a person cannot name one of the app's own postings", () => {
    const { db, sqlite } = app();
    saveFeatureSwitches(db, BIZ, { costCentres: true });
    const centre = createCostCentre(db, BIZ, "Replay Centre");
    const cust = makeParty(db, "Replay Customer", "customer");
    const item = makeGoods(db, "Replay Item");
    // A voucher the app posted itself, with the kind of key it uses for an uploaded bill.
    const internal = createItemVoucher(db, { businessId: BIZ, voucherType: "sales", voucherDate: "2026-12-01", partyId: cust.id, idempotencyKey: "billdoc_doc123", lines: [{ itemId: item.id, qtyMilli: 1_000, rateTenK: 1_000_000, gstRateBps: 1800 }] }).voucher;
    const before = voucherCount(sqlite);
    // Someone sends that same key from a screen, with a cost centre: it must not touch the app's voucher.
    const sent = postVoucherBody(db, BIZ, saleBody(cust.id, item.id, "2026-12-02", { idempotencyKey: "billdoc_doc123", costCentreId: centre.id }));
    const made = sent.json.voucher as { id: string };
    expect(made.id).not.toBe(internal.id);
    expect(voucherCount(sqlite)).toBe(before + 1);
    expect(getVoucherCostCentre(db, internal.id)).toBeNull();
    expect(getVoucherCostCentre(db, made.id)?.name).toBe("Replay Centre");
    // The same save sent twice: one voucher, and the second send cannot change its cost centre.
    const other = createCostCentre(db, BIZ, "Other Centre");
    const again = postVoucherBody(db, BIZ, saleBody(cust.id, item.id, "2026-12-02", { idempotencyKey: "billdoc_doc123", costCentreId: other.id }));
    expect((again.json.voucher as { id: string }).id).toBe(made.id);
    expect(voucherCount(sqlite)).toBe(before + 1);
    expect(getVoucherCostCentre(db, made.id)?.name).toBe("Replay Centre");
    // Sent again as a different kind of entry: refused.
    const cash = (sqlite.prepare("SELECT a.id FROM accounts a JOIN account_groups g ON g.id = a.group_id WHERE g.code = 'CASH_IN_HAND' LIMIT 1").get() as { id: string }).id;
    expect(() => postVoucherBody(db, BIZ, createVoucherSchema.parse({ voucherType: "receipt", voucherDate: "2026-12-02", partyId: cust.id, cashBankAccountId: cash, amountPaise: 100, idempotencyKey: "billdoc_doc123" }))).toThrow(/already saved/);
  });

  it("costs, accounts-only reports, open bills and ledger openings are kept from those without access", () => {
    const { db } = app();
    // The cost of goods on each line is blanked for someone who may not see costs.
    expect(withoutLineCosts([{ id: "l1", cogsPaise: 4200 }, { id: "l2", cogsPaise: null }])).toEqual([{ id: "l1", cogsPaise: 0 }, { id: "l2", cogsPaise: 0 }]);
    // Receipts, payments, journals and contras in the report builder are the day book: accounts access only.
    const f = getFeatureSwitches(db, BIZ);
    const dates = { fromDate: "2026-04-01", toDate: "2027-03-31" };
    expect(definitionNeedsAccountsAccess(normaliseDefinition({ dataset: "vouchers", filters: { ...dates, voucherTypes: ["journal", "payment"] } }, f))).toBe(true);
    expect(definitionNeedsAccountsAccess(normaliseDefinition({ dataset: "vouchers", filters: { ...dates, voucherTypes: ["sales", "purchase"] } }, f))).toBe(false);
    expect(definitionNeedsAccountsAccess(normaliseDefinition({ dataset: "lines", filters: dates }, f))).toBe(false);
    expect(getBuilderOptions(f, { accountsAccess: false }).find((d) => d.key === "vouchers")!.voucherTypes.map((t) => t.key)).toEqual(["sales", "bill_of_supply", "credit_note", "purchase", "debit_note"]);
    expect(getBuilderOptions(f, { accountsAccess: true }).find((d) => d.key === "vouchers")!.voucherTypes).toHaveLength(9);
    // A party's unpaid bills are not for someone who only looks after items.
    const itemsOnly: Actor = { userId: "u5", name: "Stock", role: "accountant", permissions: ["items"] };
    expect(allows(apiRule("GET", "/api/parties/p1/open-bills"), itemsOnly)).toBe(false);
    expect(allows(apiRule("GET", "/api/parties/p1/open-bills"), billingActor)).toBe(true);
    // A party ledger's opening balance is changed on the party, never through the ledger list.
    const cust = makeParty(db, "Ledger Guard", "customer");
    const ledgerId = (sqliteOf(db).prepare("SELECT account_id AS a FROM parties WHERE id = ?").get(cust.id) as { a: string }).a;
    expect(() => updateLedgerAccount(db, BIZ, ledgerId, { openingBalancePaise: 500_000, openingBalanceSide: "dr" })).toThrow(/belongs to a party/);
    // The customer's own page shows the kind of entry, never the business's notes.
    saveFeatureSwitches(db, BIZ, { gettingPaid: true });
    const item = makeGoods(db, "Private Note Item");
    createItemVoucher(db, { businessId: BIZ, voucherType: "sales", voucherDate: "2026-12-05", partyId: cust.id, narration: "internal: charge 10% extra, slow payer", lines: [{ itemId: item.id, qtyMilli: 1_000, rateTenK: 1_000_000, gstRateBps: 1800 }] });
    const view = getCustomerView(db, createCustomerLink(db, BIZ, cust.id), "2026-12-22")!;
    expect(view.entries.map((e) => e.narration)).toEqual(["Invoice"]);
    expect(JSON.stringify(view)).not.toContain("slow payer");
  });

  it("the sign-in counters for names cannot be reached through the address a request claims", () => {
    const { db } = app();
    setOwnerPassword(db, BIZ, "owner-pass-1");
    for (let i = 0; i < 10; i++) recordFailedLoginAttempt(db, BIZ, nameLockKey("owner"), NAME_MAX_FAILED_ATTEMPTS);
    // What the sign-in address does with a claimed source of "name:owner": it is stored under "src:", so clearing it leaves the name's count.
    resetLoginAttempts(db, BIZ, "src:name:owner");
    expect(getLoginLockStatus(db, BIZ, nameLockKey("owner")).attempts).toBe(10);
    recordFailedLoginAttempt(db, BIZ, "src:name:owner");
    expect(getLoginLockStatus(db, BIZ, nameLockKey("owner")).attempts).toBe(10);
    expect(teamUsernameExists("nobody-here")).toBe(false);
    createTeamUser({ name: "Real", username: "real.user", role: "viewer", password: "abcdef1" });
    expect(teamUsernameExists("REAL.user")).toBe(true);
  });

  it("a statement's lines need the permission for each kind of entry they will post", () => {
    const { db } = app();
    const cust = makeParty(db, "Kinds Customer", "customer");
    const batch = makeBankBatch(db);
    batch.addRow({ txnDate: "2026-12-01", narration: "in", creditPaise: 10_000, partyId: cust.id });
    batch.addRow({ txnDate: "2026-12-02", narration: "out", debitPaise: 5_000, partyId: cust.id });
    batch.addRow({ txnDate: "2026-12-03", narration: "not confirmed", debitPaise: 5_000, partyId: cust.id, confirmed: false });
    expect(listBatchVoucherTypesToPost(db, BIZ, batch.batchId).sort()).toEqual(["payment", "receipt"]);
  });

  it("a restore refuses a backup whose company file is damaged at the start or missing", () => {
    const { db, sqlite, dbPath, tmpDir } = app();
    const second = createCompany("Complete Backup Co");
    makeParty(getCompanyDb(second.id), "Still Here", "customer");
    sqlite.pragma("wal_checkpoint(TRUNCATE)");
    flushCompanyDbs();
    const file = listCompanyFiles()[0]!;
    const main = fs.readFileSync(dbPath);
    const restore = (entries: ZipEntry[]) => validateAndRestoreBackupZip({ zipBuffer: createZipBuffer(entries), dbPath, uploadsDir: path.join(tmpDir, "uploads"), companiesDir: companiesDir() });
    expect(() => restore([{ name: "app.db", data: main }, { name: `companies/${file.fileName}`, data: Buffer.from("this is not a database at all, just text that is long enough") }])).toThrow(/damaged, so nothing was restored/);
    expect(() => restore([{ name: "app.db", data: main }])).toThrow(/missing the file of one of its companies/);
    expect(sqliteOf(getCompanyDb(second.id)).prepare("SELECT 1 FROM parties WHERE name = 'Still Here'").get()).toBeTruthy();
    void db;
  });
});
