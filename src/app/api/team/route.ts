import os from "node:os";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getControlDb, getDb } from "@/db/index.ts";
import { getRoleLimits, saveRoleLimits } from "@/lib/services/role-limits.ts";
import { ensureDefaultWorkspace, writeAuditLog } from "@/lib/accounting/engine.ts";
import { ValidationError } from "@/lib/accounting/errors.ts";
import { apiErrorResponse, requireApiAuth } from "@/lib/api-utils.ts";
import { companyExists, createCompany, listCompanies, renameCompany, setCompanyActive } from "@/lib/companies.ts";
import { PERMISSIONS, ROLE_DEFAULTS, ROLE_LABELS } from "@/lib/permissions.ts";
import { createTeamUser, getTeamUser, listTeamUsers, updateTeamUser } from "@/lib/team.ts";

/** Users, companies and the addresses for opening the books on another device. Owner only. */

const postSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("createUser"),
    name: z.string().max(60),
    username: z.string().max(40),
    role: z.string().max(20),
    password: z.string().max(128),
    permissions: z.array(z.string().max(40)).max(40).optional(),
    companyIds: z.array(z.string().max(40)).max(50).nullable().optional(),
  }),
  z.object({
    action: z.literal("updateUser"),
    id: z.string().max(60),
    name: z.string().max(60).optional(),
    role: z.string().max(20).optional(),
    password: z.string().max(128).optional(),
    permissions: z.array(z.string().max(40)).max(40).optional(),
    companyIds: z.array(z.string().max(40)).max(50).nullable().optional(),
    isActive: z.boolean().optional(),
  }),
  z.object({ action: z.literal("saveLimits"), limits: z.record(z.unknown()) }),
  z.object({ action: z.literal("createCompany"), name: z.string().max(80) }),
  z.object({ action: z.literal("renameCompany"), id: z.string().max(40), name: z.string().max(80) }),
  z.object({ action: z.literal("setCompanyActive"), id: z.string().max(40), isActive: z.boolean() }),
]);

/** Addresses on the local network where another computer or phone can open the app. */
function deviceAddresses(req: NextRequest): string[] {
  const port = req.nextUrl.port || (req.nextUrl.protocol === "https:" ? "443" : "80");
  const out: string[] = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const net of list ?? []) {
      if (net.family === "IPv4" && !net.internal) out.push(`http://${net.address}:${port}`);
    }
  }
  return out;
}

function assertCompanyIds(ids: string[] | null | undefined) {
  for (const id of ids ?? []) {
    if (!companyExists(id)) throw new ValidationError("Choose companies from the list.");
  }
}

export async function GET(req: NextRequest) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    return NextResponse.json({
      users: listTeamUsers(),
      companies: listCompanies(true),
      roles: (["accountant", "billing", "viewer"] as const).map((r) => ({ key: r, label: ROLE_LABELS[r], defaults: ROLE_DEFAULTS[r] })),
      permissions: PERMISSIONS.filter((p) => p.key !== "team"),
      addresses: deviceAddresses(req),
      // Limits are kept with the company that is open, like its other settings.
      limits: getRoleLimits(getDb(), ensureDefaultWorkspace(getDb()).businessId),
    });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

export async function POST(req: NextRequest) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const body = postSchema.parse(await req.json());
    const control = getControlDb();
    const { businessId } = ensureDefaultWorkspace(control);
    // People and companies are recorded in the main company's edit log.
    const log = (entityType: string, entityId: string, action: "create" | "alter", reason: string) =>
      writeAuditLog(control, { businessId, entityType, entityId, action, reason });

    switch (body.action) {
      case "createUser": {
        assertCompanyIds(body.companyIds);
        const user = createTeamUser(body);
        log("team_user", user.id, "create", `Added ${user.name} as ${ROLE_LABELS[user.role]}`);
        return NextResponse.json({ user }, { status: 201 });
      }
      case "updateUser": {
        assertCompanyIds(body.companyIds);
        const before = getTeamUser(body.id);
        const user = updateTeamUser(body.id, body);
        const what = [
          body.password !== undefined ? "password changed" : "",
          before.role !== user.role ? `role ${ROLE_LABELS[before.role]} to ${ROLE_LABELS[user.role]}` : "",
          before.isActive !== user.isActive ? (user.isActive ? "access restored" : "access stopped") : "",
          body.permissions !== undefined || body.companyIds !== undefined ? "access changed" : "",
        ].filter(Boolean);
        log("team_user", user.id, "alter", `Changed ${user.name}: ${what.join(", ") || "details"}`);
        return NextResponse.json({ user });
      }
      case "saveLimits": {
        const db = getDb();
        const limits = saveRoleLimits(db, ensureDefaultWorkspace(db).businessId, body.limits);
        writeAuditLog(db, { businessId: ensureDefaultWorkspace(db).businessId, entityType: "settings", entityId: "role_limits", action: "alter", reason: "Limits for accountant and billing users changed" });
        return NextResponse.json({ limits });
      }
      case "createCompany": {
        const company = createCompany(body.name);
        log("company", company.id, "create", `Added company ${company.name}`);
        return NextResponse.json({ company }, { status: 201 });
      }
      case "renameCompany": {
        if (!companyExists(body.id)) throw new ValidationError("Choose a company from the list.");
        renameCompany(body.id, body.name);
        log("company", body.id, "alter", `Renamed company to ${body.name.trim()}`);
        return NextResponse.json({ ok: true });
      }
      case "setCompanyActive": {
        setCompanyActive(body.id, body.isActive);
        log("company", body.id, "alter", body.isActive ? "Company shown again" : "Company hidden");
        return NextResponse.json({ ok: true });
      }
    }
  } catch (error) {
    return apiErrorResponse(error);
  }
}
