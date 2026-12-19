import { NextResponse } from "next/server";
import { ZodError } from "zod";
import { AccountingError } from "./accounting/errors.ts";

export function apiErrorResponse(error: unknown) {
  if (error instanceof ZodError) {
    const first = error.issues[0];
    return NextResponse.json(
      {
        error: first?.message ?? "Validation failed",
        issues: error.issues,
      },
      { status: 400 }
    );
  }
  if (error instanceof AccountingError) {
    return NextResponse.json(
      { error: error.message, code: error.code },
      { status: error.statusCode }
    );
  }
  console.error("API error:", error);
  return NextResponse.json(
    { error: "Something went wrong. Please retry." },
    { status: 500 }
  );
}
