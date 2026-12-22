import { AsyncLocalStorage } from "node:async_hooks";
import { cookies, headers, type UnsafeUnwrappedCookies, type UnsafeUnwrappedHeaders } from "next/headers";
import { redirect } from "next/navigation";
import type { AppDb } from "@/db/index.ts";
import { getControlDb } from "@/db/index.ts";
import { AUTH_COOKIE_NAME } from "./auth.ts";
import { MAIN_COMPANY_ID, companyExists, getCompanyDb, listCompanies, type Company } from "./companies.ts";
import { allows, apiRule, homePathFor, pageRule, type Actor } from "./permissions.ts";
import { actorFromToken } from "./team.ts";

/**
 * Knows, for the request being served, who is signed in and which company they are working in.
 *
 * API routes call `requireApiAuth`, which checks the request and stores the answer here.
 * Screens do not go through that, so the first time a screen opens the database this module
 * checks the sign-in cookie and whether the person may open that screen, and sends them away
 * if not. Both paths use the same table of rules (src/lib/permissions.ts).
 */

export const COMPANY_COOKIE_NAME = "acc_company";
/** Set by the middleware only (it removes anything a visitor sends under these names). */
export const PATH_HEADER = "x-app-pathname";
export const SEARCH_HEADER = "x-app-search";
export const PUBLIC_PAGE_HEADER = "x-public-page";

export interface RequestStore {
  actor: Actor & { companyIds: string[] | null };
  companyId: string;
}

declare global {
  // eslint-disable-next-line no-var
  var __requestAls: AsyncLocalStorage<RequestStore> | undefined;
  // eslint-disable-next-line no-var
  var __currentActorNameHook: (() => string | null) | undefined;
}

const als = (globalThis.__requestAls ??= new AsyncLocalStorage<RequestStore>());

/** Called by `requireApiAuth` once a request has been checked. */
export function enterRequest(store: RequestStore): void {
  als.enterWith(store);
}

export function mayOpenCompany(actor: { role: string; companyIds: string[] | null }, companyId: string): boolean {
  return actor.role === "owner" || actor.companyIds === null || actor.companyIds.includes(companyId);
}

/** The company a person is working in: the one they chose, if it exists and they may open it. */
export function resolveCompanyId(actor: { role: string; companyIds: string[] | null }, chosen: string | undefined | null): string | null {
  if (chosen && companyExists(chosen) && mayOpenCompany(actor, chosen)) return chosen;
  if (mayOpenCompany(actor, MAIN_COMPANY_ID)) return MAIN_COMPANY_ID;
  const first = listCompanies().find((c) => mayOpenCompany(actor, c.id));
  // Someone whose only companies are hidden or gone has no books to open: never fall back to another company.
  return first?.id ?? null;
}

interface PageRequest {
  token: string | undefined;
  company: string | undefined;
  pathname: string | null;
  search: string;
  isPublicPage: boolean;
}

/** Reads the request being served. Returns null when there is none (tests, scripts, the build). */
function readRequest(): PageRequest | null {
  try {
    const h = headers() as unknown as UnsafeUnwrappedHeaders;
    const c = cookies() as unknown as UnsafeUnwrappedCookies;
    return {
      token: c.get(AUTH_COOKIE_NAME)?.value,
      company: c.get(COMPANY_COOKIE_NAME)?.value,
      pathname: h.get(PATH_HEADER),
      search: h.get(SEARCH_HEADER) ?? "",
      isPublicPage: h.get(PUBLIC_PAGE_HEADER) === "1",
    };
  } catch (err) {
    // Next signals "not inside a request" with an error; anything else must not be swallowed.
    if (err instanceof Error && /outside a request scope|requestAsyncStorage|called outside/i.test(err.message)) return null;
    throw err;
  }
}

/** Who is signed in for this request, or null. */
export function currentActor(): (Actor & { companyIds: string[] | null }) | null {
  const store = als.getStore();
  if (store) return store.actor;
  const req = readRequest();
  if (!req) return null;
  return actorFromToken(req.token);
}

/**
 * The database for the request being served. For a screen this is also the gate: not signed in
 * goes to the sign-in page, and a screen the person may not open goes to "no access".
 */
function requestDb(): AppDb {
  const store = als.getStore();
  if (store) return getCompanyDb(store.companyId);

  const req = readRequest();
  if (!req) return getControlDb();

  // A customer's view-only page: no sign-in. The page finds its own company from the link.
  if (req.isPublicPage) return getControlDb();

  const path = req.pathname ?? "";
  if (path.startsWith("/api/")) {
    // API routes that need a sign-in call requireApiAuth first and never reach this point.
    if (apiRule("GET", path) === "public") return getControlDb();
    throw new Error("This address was opened without its sign-in check.");
  }

  const rule = path ? pageRule(path, req.search) : null;
  // The sign-in page and the "no access" page need no sign-in.
  if (rule === "public") return getControlDb();
  const actor = actorFromToken(req.token);
  if (!actor) redirect(`/login?next=${encodeURIComponent(path + req.search)}`);
  if (!allows(rule, actor)) {
    const home = homePathFor(actor);
    redirect(path === "/" && home !== "/" ? home : "/no-access");
  }
  const companyId = resolveCompanyId(actor, req.company);
  if (!companyId) redirect("/no-access");
  return getCompanyDb(companyId);
}

globalThis.__requestDbHook = requestDb;
globalThis.__currentActorNameHook = () => {
  try {
    return currentActor()?.name ?? null;
  } catch {
    return null;
  }
};

/** For a screen: the signed-in person. Opening the database first has already checked the sign-in. */
export function pageActor(): Actor & { companyIds: string[] | null } {
  const actor = currentActor();
  if (!actor) redirect("/login");
  return actor;
}

/** For a screen that reads nothing itself: runs the sign-in and permission check. */
export function guardPage(): void {
  requestDb();
}

export interface PageSession {
  actor: (Actor & { companyIds: string[] | null }) | null;
  /** null when the person has no company they may open. */
  companyId: string | null;
  companies: Company[];
}

/** For the app's frame (menu, company switcher): who is signed in and which companies they may open. */
export async function getPageSession(): Promise<PageSession> {
  const c = await cookies();
  const actor = actorFromToken(c.get(AUTH_COOKIE_NAME)?.value);
  if (!actor) return { actor: null, companyId: null, companies: [] };
  const companyId = resolveCompanyId(actor, c.get(COMPANY_COOKIE_NAME)?.value);
  return { actor, companyId, companies: listCompanies().filter((co) => mayOpenCompany(actor, co.id)) };
}
