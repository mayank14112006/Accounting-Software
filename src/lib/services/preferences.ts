import { and, eq } from "drizzle-orm";
import type { AppDb } from "@/db/index.ts";
import { businesses, settings } from "@/db/schema/core.ts";
import { newId } from "../accounting/engine.ts";

export interface UiPreferences {
  locale: "en" | "hi";
  theme: "light" | "dark";
  uiMode: "simple" | "pro";
}

export function getUiPreferences(db: AppDb, businessId: string): UiPreferences {
  const row = db
    .select()
    .from(settings)
    .where(and(eq(settings.businessId, businessId), eq(settings.key, "ui_preferences")))
    .get();
  const biz = db
    .select({ uiMode: businesses.uiMode })
    .from(businesses)
    .where(eq(businesses.id, businessId))
    .get();

  let locale: "en" | "hi" = "en";
  let theme: "light" | "dark" = "light";
  if (row) {
    try {
      const parsed = JSON.parse(row.valueJson) as { locale?: string; theme?: string };
      if (parsed.locale === "hi") locale = "hi";
      if (parsed.theme === "dark") theme = "dark";
    } catch {
      // ignore malformed
    }
  }
  return {
    locale,
    theme,
    uiMode: biz?.uiMode === "pro" ? "pro" : "simple",
  };
}

export function updateUiPreferences(
  db: AppDb,
  businessId: string,
  patch: Partial<UiPreferences>
): UiPreferences {
  const current = getUiPreferences(db, businessId);
  const next: UiPreferences = {
    locale: patch.locale ?? current.locale,
    theme: patch.theme ?? current.theme,
    uiMode: patch.uiMode ?? current.uiMode,
  };
  const now = new Date().toISOString();

  const existing = db
    .select()
    .from(settings)
    .where(and(eq(settings.businessId, businessId), eq(settings.key, "ui_preferences")))
    .get();
  if (existing) {
    db.update(settings)
      .set({ valueJson: JSON.stringify({ locale: next.locale, theme: next.theme }), updatedAt: now })
      .where(eq(settings.id, existing.id))
      .run();
  } else {
    db.insert(settings)
      .values({
        id: newId("set"),
        businessId,
        key: "ui_preferences",
        valueJson: JSON.stringify({ locale: next.locale, theme: next.theme }),
        updatedAt: now,
      })
      .run();
  }

  if (patch.uiMode) {
    db.update(businesses)
      .set({ uiMode: patch.uiMode, updatedAt: now })
      .where(eq(businesses.id, businessId))
      .run();
  }
  return next;
}
