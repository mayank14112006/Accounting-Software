import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/db/index.ts";
import {
  ensureDefaultWorkspace,
  lockPeriod,
  unlockPeriod,
} from "@/lib/accounting/engine.ts";
import { periodLockInputSchema } from "@/lib/accounting/validators.ts";
import { listPeriodLocks } from "@/lib/services/settings.ts";
import { apiErrorResponse, requireApiAuth } from "@/lib/api-utils.ts";

export async function GET(req: NextRequest) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    return NextResponse.json({ locks: listPeriodLocks(db, businessId) });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

export async function POST(req: NextRequest) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    const body = periodLockInputSchema.parse(await req.json());
    const lock = lockPeriod(db, { businessId, ...body });
    return NextResponse.json({ lock }, { status: 201 });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

export async function DELETE(req: NextRequest) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    const body = z
      .object({ lockId: z.string().min(1), reason: z.string().optional() })
      .parse(await req.json());
    const lock = unlockPeriod(db, { businessId, ...body });
    return NextResponse.json({ lock });
  } catch (error) {
    return apiErrorResponse(error);
  }
}
