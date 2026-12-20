import { NextResponse } from "next/server";
import { AUTH_COOKIE_NAME } from "@/lib/auth.ts";

export async function POST() {
  const res = NextResponse.json({ ok: true });
  res.cookies.set(AUTH_COOKIE_NAME, "", {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    maxAge: 0,
  });
  return res;
}
