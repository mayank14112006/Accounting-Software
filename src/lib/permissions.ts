/**
 * Who may do what. One table decides every screen and every API address, so the same rule holds
 * whether a person clicks a button or calls the address directly. Anything not listed here is
 * refused for everyone except the owner.
 */

export const ROLES = ["owner", "accountant", "billing", "viewer"] as const;
export type Role = (typeof ROLES)[number];

export const ROLE_LABELS: Record<Role, string> = {
  owner: "Owner",
  accountant: "Accountant",
  billing: "Billing",
  viewer: "View only",
};

export const PERMISSIONS = [
  { key: "dashboard", label: "Dashboard" },
  { key: "sales", label: "Sales bills, quotations, orders and counter billing" },
  { key: "purchases", label: "Purchase bills and purchase orders" },
  { key: "money", label: "Receipts and payments" },
  { key: "journals", label: "Journals and contra entries" },
  { key: "editOld", label: "Change or cancel entries dated before today" },
  { key: "parties", label: "Parties" },
  { key: "items", label: "Items and stock" },
  { key: "uploads", label: "Upload and review bank statements and bills" },
  { key: "reportsFinancial", label: "Profit, balance sheet, trial balance, ledgers and costs" },
  { key: "reportsOther", label: "Registers, ageing and GST reports" },
  { key: "compliance", label: "GST return files, TDS, year-end closing and the edit log" },
  { key: "collect", label: "Getting paid: reminders, recurring invoices, interest, sharing" },
  { key: "approve", label: "Approve entries that need approval" },
  { key: "settings", label: "Settings, customisation, print designer and price lists" },
  { key: "team", label: "Users, companies, backup and devices" },
] as const;

export type Permission = (typeof PERMISSIONS)[number]["key"];
export const ALL_PERMISSIONS: Permission[] = PERMISSIONS.map((p) => p.key);

const ACCOUNTANT: Permission[] = ALL_PERMISSIONS.filter((p) => p !== "team");

/** What each role starts with. The owner can tick and untick these for each person. */
export const ROLE_DEFAULTS: Record<Role, Permission[]> = {
  owner: [...ALL_PERMISSIONS],
  accountant: ACCOUNTANT,
  billing: ["sales", "money", "parties"],
  // Sees what an accountant sees, but every change is refused (see `isReadOnly`).
  viewer: ACCOUNTANT.filter((p) => p !== "approve" && p !== "editOld"),
};

export interface Actor {
  /** null for the owner signed in with the owner password. */
  userId: string | null;
  name: string;
  role: Role;
  permissions: Permission[];
}

export const OWNER_ACTOR: Actor = { userId: null, name: "Owner", role: "owner", permissions: [...ALL_PERMISSIONS] };

export function can(actor: Pick<Actor, "role" | "permissions">, permission: Permission): boolean {
  return actor.role === "owner" || actor.permissions.includes(permission);
}

export function canAny(actor: Pick<Actor, "role" | "permissions">, permissions: readonly Permission[]): boolean {
  return actor.role === "owner" || permissions.some((p) => actor.permissions.includes(p));
}

/** A view-only user may look but never change anything. */
export function isReadOnly(actor: Pick<Actor, "role">): boolean {
  return actor.role === "viewer";
}

/** Keeps only real permission names; used when saving what the owner ticked. */
export function cleanPermissions(list: unknown, role: Role): Permission[] {
  if (role === "owner") return [...ALL_PERMISSIONS];
  if (!Array.isArray(list)) return [...ROLE_DEFAULTS[role]];
  const out = ALL_PERMISSIONS.filter((p) => list.includes(p));
  // Only the owner manages users, companies and backups; a view-only user never approves or edits.
  return out.filter((p) => p !== "team" && !(role === "viewer" && (p === "approve" || p === "editOld")));
}

export const VOUCHER_PERMISSIONS: Permission[] = ["sales", "purchases", "money", "journals"];

/** The permission needed to make or change a voucher of a type. */
export function permissionForVoucherType(voucherType: string): Permission {
  switch (voucherType) {
    case "sales":
    case "bill_of_supply":
    case "credit_note":
      return "sales";
    case "purchase":
    case "debit_note":
      return "purchases";
    case "receipt":
    case "payment":
      return "money";
    default:
      return "journals";
  }
}

/** Who may see what goods cost: buying prices, stock value and the accounting entries behind a bill. */
export function maySeeCosts(actor: Pick<Actor, "role" | "permissions">): boolean {
  return canAny(actor, ["reportsFinancial", "purchases", "items"]);
}

/**
 * Whether a person may change or cancel a posted voucher.
 * Needs the permission for that kind of voucher; a voucher dated before today also needs
 * "editOld"; and where that kind of voucher needs approval, only an approver may change it.
 */
export function voucherChangeRefusal(
  actor: Pick<Actor, "role" | "permissions">,
  voucher: { voucherType: string; voucherDate: string },
  today: string,
  needsApproval: boolean
): string | null {
  if (actor.role === "owner") return null;
  if (actor.role === "viewer") return "Your sign-in is view only, so changes are not allowed.";
  if (!can(actor, permissionForVoucherType(voucher.voucherType))) return "You do not have access to this kind of entry.";
  if (voucher.voucherDate < today && !can(actor, "editOld")) {
    return "You can change or cancel only entries dated today. Ask the owner or accountant to change an older one.";
  }
  if (needsApproval && !can(actor, "approve")) {
    return "Entries of this kind need approval, so only an approver can change or cancel them.";
  }
  return null;
}

/** Quotations, orders and challans belong to sales; purchase orders and goods receipts to purchases. */
export function permissionForTradeSide(side: string): Permission {
  return side === "purchase" ? "purchases" : "sales";
}

export const FINANCIAL_REPORT_KEYS = new Set(["trial-balance", "profit-loss", "balance-sheet", "day-book", "cash-bank", "ledger", "tally-xml", "cost-centres", "budgets"]);

/**
 * What an address needs:
 * - "public": no sign-in.
 * - "any": any signed-in user.
 * - a list: at least one of these permissions.
 * - null: not listed, so only the owner.
 */
export type Rule = "public" | "any" | Permission[] | null;

function reportRule(key: string): Rule {
  if (FINANCIAL_REPORT_KEYS.has(key)) return ["reportsFinancial"];
  if (key === "stock-summary" || key === "stock-depth" || key === "tracked") return ["items"];
  if (key === "gst-returns" || key === "tds" || key === "edit-log") return ["compliance"];
  if (key === "pending-orders") return ["sales", "purchases"];
  return ["reportsOther"];
}

const startsWith = (path: string, prefix: string) => path === prefix || path.startsWith(`${prefix}/`);

/**
 * The address as the app itself will read it. "%73" is "s" to the page that answers, so the rule
 * must be chosen from the decoded address too. An address that cannot be decoded gets no rule.
 */
function plainPath(pathname: string): string | null {
  try {
    return decodeURIComponent(pathname).replace(/\/+$/, "");
  } catch {
    return null;
  }
}

/**
 * An opening balance is a journal dated at the start of the year, and changing one cancels the
 * old journal. So it needs what any such entry needs.
 */
export function openingBalanceRefusal(actor: Pick<Actor, "role" | "permissions">, journalsNeedApproval: boolean): string | null {
  if (actor.role === "owner") return null;
  if (!can(actor, "journals") || !can(actor, "editOld")) {
    return "An opening balance can be entered or changed only by someone with access to journals and to older entries. Save without an opening balance, or ask the owner or accountant.";
  }
  if (journalsNeedApproval && !can(actor, "approve")) return "Journals need approval, so an opening balance can be entered only by someone who can approve.";
  return null;
}

/** The permission each counter-billing action needs. Its settings choose ledgers, so they are settings. */
export function counterActionPermission(action: string): Permission {
  return action === "saveSettings" ? "settings" : "sales";
}

/** The rule for an API address and method. Reading lists that forms need is open to any signed-in user. */
export function apiRule(method: string, pathname: string, search = ""): Rule {
  const m = method.toUpperCase();
  const read = m === "GET" || m === "HEAD";
  const p = plainPath(pathname);
  if (p === null) return null;
  const params = new URLSearchParams(search);

  // Only the owner changes the owner password.
  if (p === "/api/auth/change-password") return null;
  if (startsWith(p, "/api/auth") || p === "/api/health") return "public";
  if (p === "/api/preferences" || p === "/api/search") return "any";
  if (startsWith(p, "/api/team")) return p === "/api/team/companies/switch" || (read && p === "/api/team/companies") ? "any" : ["team"];
  if (startsWith(p, "/api/approvals")) return read ? [...VOUCHER_PERMISSIONS, "approve"] : ["approve"];

  // Lists that entry forms search. Costs are left out of item results for those who may not see them.
  if (p === "/api/accounts" || p === "/api/units" || p === "/api/groups") return read ? "any" : ["settings"];
  if (startsWith(p, "/api/accounts") || startsWith(p, "/api/units") || startsWith(p, "/api/groups")) return ["settings"];
  // Tracked fields: anyone signed in may look a number up while billing; setting an item up or
  // keeping a register needs items or sales.
  if (p === "/api/tracked") return read ? "any" : ["items", "sales"];
  if (p === "/api/tracked/export") return ["items"];
  if (p === "/api/items") return read ? "any" : ["items"];
  if (startsWith(p, "/api/items")) return ["items"];
  if (p === "/api/parties") return read ? "any" : ["parties"];
  // A party's unpaid bills: for those who enter vouchers, look after parties, or collect money.
  if (/^\/api\/parties\/[^/]+\/open-bills$/.test(p)) return read ? [...VOUCHER_PERMISSIONS, "parties", "collect", "uploads"] : null;
  if (/^\/api\/parties\/[^/]+\/statement-pdf$/.test(p)) return ["collect"];
  if (startsWith(p, "/api/parties")) return ["parties"];
  if (p === "/api/pricing") return read ? "any" : ["settings", "items"];
  if (p === "/api/print-templates") return read ? "any" : ["settings"];
  if (p === "/api/stock") return read && params.get("view") === "batches" ? "any" : ["items"];

  if (/^\/api\/vouchers\/[^/]+\/pdf$/.test(p)) return ["collect"];
  // The voucher routes also check the type of the voucher being made or changed.
  if (startsWith(p, "/api/vouchers")) return [...VOUCHER_PERMISSIONS];
  if (startsWith(p, "/api/trade-docs")) return ["sales", "purchases"];
  if (p === "/api/counter") return ["sales"];
  if (startsWith(p, "/api/uploads") || startsWith(p, "/api/bank-accounts") || startsWith(p, "/api/bank-rules") || startsWith(p, "/api/ai") || startsWith(p, "/api/payees")) {
    return ["uploads"];
  }
  // "About my business" is read by the upload screens and changed by those who upload or look after settings.
  if (p === "/api/about-business") return read ? "any" : ["uploads", "settings"];
  if (p === "/api/collect") return ["collect"];
  if (p === "/api/compliance") {
    const file = params.get("file");
    return file === "einvoice" || file === "eway" ? ["sales", "compliance"] : ["compliance"];
  }
  if (p === "/api/gstr2b") return ["reportsOther"];
  // Stage 9
  if (p === "/api/report-builder" || p === "/api/report-builder/run") return ["reportsOther"];
  if (p === "/api/insights") return read ? ["dashboard"] : ["settings"];
  if (p === "/api/cost-centres") return read ? "any" : ["settings"];
  // Stage 10
  if (p === "/api/trade-packs") return ["settings"];
  const exportMatch = /^\/api\/reports\/([^/]+)\/export$/.exec(p);
  if (exportMatch) return reportRule(exportMatch[1]!);
  if (p === "/api/settings/audit") return ["compliance"];
  if (p === "/api/settings/print-prefs") return read ? "any" : [...VOUCHER_PERMISSIONS, "settings"];
  if (startsWith(p, "/api/settings") || p === "/api/customise") return ["settings"];
  if (p === "/api/backup" || p === "/api/demo") return ["team"];
  return null;
}

/** The rule for a screen. `search` matters for the new-voucher screen, where the type is in the address. */
export function pageRule(pathname: string, search = ""): Rule {
  const decoded = plainPath(pathname);
  if (decoded === null) return null;
  const p = decoded || "/";
  const params = new URLSearchParams(search);
  if (p === "/login" || p === "/no-access" || startsWith(p, "/p")) return "public";
  if (p === "/") return ["dashboard"];
  if (p === "/onboarding") return ["settings"];
  if (startsWith(p, "/uploads")) return ["uploads"];
  if (p === "/sales" || p === "/counter") return ["sales"];
  if (p === "/purchases") return ["purchases"];
  if (p === "/vouchers/new") return [permissionForVoucherType(params.get("type") ?? "sales")];
  if (startsWith(p, "/vouchers")) return [...VOUCHER_PERMISSIONS];
  if (startsWith(p, "/orders")) return ["sales", "purchases"];
  if (startsWith(p, "/approvals")) return [...VOUCHER_PERMISSIONS, "approve"];
  if (startsWith(p, "/parties")) return ["parties"];
  if (startsWith(p, "/items")) return ["items"];
  if (startsWith(p, "/collect")) return ["collect"];
  if (startsWith(p, "/alerts")) return ["dashboard"];
  if (p === "/settings/cost-centres") return ["settings"];
  if (p === "/reports") return ["reportsOther", "reportsFinancial", "compliance", "items"];
  if (startsWith(p, "/reports/ledger")) return ["reportsFinancial"];
  const report = /^\/reports\/([^/]+)/.exec(p);
  if (report) return reportRule(report[1]!);
  if (p === "/settings/team") return ["team"];
  if (p === "/settings/year-end") return ["compliance"];
  if (startsWith(p, "/settings")) return ["settings"];
  return null;
}

export function allows(rule: Rule, actor: Actor | null): boolean {
  if (rule === "public") return true;
  if (!actor) return false;
  if (actor.role === "owner") return true;
  if (rule === "any") return true;
  if (rule === null) return false;
  return canAny(actor, rule);
}

/** Where a person lands after signing in: the first screen they are allowed to open. */
export function homePathFor(actor: Actor): string {
  const order: Array<[Permission, string]> = [
    ["dashboard", "/"],
    ["sales", "/sales"],
    ["purchases", "/purchases"],
    ["money", "/vouchers"],
    ["journals", "/vouchers"],
    ["parties", "/parties"],
    ["items", "/items"],
    ["uploads", "/uploads"],
    ["reportsOther", "/reports"],
    ["reportsFinancial", "/reports"],
    ["compliance", "/reports"],
    ["collect", "/collect"],
    ["settings", "/settings"],
  ];
  for (const [perm, path] of order) if (can(actor, perm)) return path;
  return "/no-access";
}
