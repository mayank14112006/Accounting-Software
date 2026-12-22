import type { Metadata } from "next";
import { Suspense } from "react";
import { cookies, headers } from "next/headers";
import { Inter } from "next/font/google";
import "./globals.css";
import { AppShell } from "@/components/layout/app-shell";
import { LoginClient } from "@/components/auth/login-client";
import { en } from "@/lib/i18n/en";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { getUiPreferences } from "@/lib/services/preferences.ts";
import { getFeatureSwitches } from "@/lib/services/customisation.ts";
import {
  AUTH_COOKIE_NAME,
  isOwnerPasswordSet,
  verifySessionToken,
} from "@/lib/auth.ts";

const inter = Inter({
  subsets: ["latin"],
  variable: "--font-inter",
  display: "swap",
});

export const metadata: Metadata = {
  title: `${en.app.name} — ${en.app.subtitle}`,
  description: en.app.subtitle,
};

export const dynamic = "force-dynamic";

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  let businessName: string = en.app.defaultBusinessName;
  let fyLabel: string = en.app.defaultFyLabel;
  let prefs = { locale: "en" as "en" | "hi", theme: "light" as "light" | "dark", uiMode: "simple" as "simple" | "pro" };
  let isAuthenticated = false;
  let needsSetup = true;
  let menuFeatures = { orders: false, counterBilling: false, gettingPaid: false };

  try {
    const db = getDb();
    const workspace = ensureDefaultWorkspace(db);
    businessName = workspace.businessName;
    fyLabel = workspace.fyLabel;
    prefs = getUiPreferences(db, workspace.businessId);
    const switches = getFeatureSwitches(db, workspace.businessId);
    menuFeatures = { orders: switches.orders, counterBilling: switches.counterBilling, gettingPaid: switches.gettingPaid };
    needsSetup = !isOwnerPasswordSet(db, workspace.businessId);
    const cookieStore = await cookies();
    const token = cookieStore.get(AUTH_COOKIE_NAME)?.value;
    isAuthenticated = verifySessionToken(db, workspace.businessId, token).ok;
  } catch {
    // Keep defaults if database is not yet initialized
  }

  // A customer's view-only page has no menu and no sign-in; the page itself checks its link.
  const isPublicPage = (await headers()).get("x-public-page") === "1";
  if (isPublicPage) {
    return (
      <html lang="en" data-theme="light" className={inter.variable}>
        <body>{children}</body>
      </html>
    );
  }

  return (
    <html lang={prefs.locale} data-theme={prefs.theme} className={inter.variable}>
      <body>
        {isAuthenticated ? (
          <AppShell
            businessName={businessName}
            fyLabel={fyLabel}
            initialLocale={prefs.locale}
            initialTheme={prefs.theme}
            initialUiMode={prefs.uiMode}
            features={menuFeatures}
          >
            {children}
          </AppShell>
        ) : (
          <Suspense>
            <LoginClient needsSetup={needsSetup} businessName={businessName} />
          </Suspense>
        )}
      </body>
    </html>
  );
}
