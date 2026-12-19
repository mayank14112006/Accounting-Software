import { en } from "./en.ts";
import { hi } from "./hi.ts";

export type AppLocale = "en" | "hi";

export function getNavLabel(locale: AppLocale, key: keyof typeof en.nav): string {
  if (locale === "hi") {
    const val = hi.nav[key];
    if (typeof val === "string") return val;
  }
  return en.nav[key];
}

export function getAppString(locale: AppLocale, key: keyof typeof en.app): string {
  if (locale === "hi") {
    const val = hi.app[key];
    if (typeof val === "string") return val;
  }
  return en.app[key];
}

export { en, hi };
