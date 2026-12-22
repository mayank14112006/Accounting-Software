import type { Metadata } from "next";
import { Suspense } from "react";
import { cookies, headers } from "next/headers";
import { Inter } from "next/font/google";
import "./globals.css";
import { AppShell } from "@/components/layout/app-shell";
import { LoginClient } from "@/components/auth/login-client";
import { en } from "@/lib/i18n/en";
import { getControlDb } from "@/db/index.ts";
import { MAIN_COMPANY_ID, getCompanyDb } from "@/lib/companies.ts";
import { getPageSession, type PageSession } from "@/lib/request-context.ts";
import { hasTeamUsers } from "@/lib/team.ts";
import { getApprovalMenuState } from "@/lib/services/approvals.ts";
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
  let menuFeatures = { orders: false, counterBilling: false, gettingPaid: false, insights: false };

  let hasTeam = false;
  let session: PageSession = { actor: null, companyId: null, companies: [] };
  let approvals = { enabled: false, pending: 0 };

  try {
    // Sign-in, users and the list of companies are read from the main database.
    const control = getControlDb();
    const workspace = ensureDefaultWorkspace(control);
    businessName = workspace.businessName;
    fyLabel = workspace.fyLabel;
    prefs = getUiPreferences(control, workspace.businessId);
    needsSetup = !isOwnerPasswordSet(control, workspace.businessId);
    hasTeam = hasTeamUsers(control);
    session = await getPageSession();
    isAuthenticated = Boolean(session.actor);
    if (session.actor && session.companyId) {
      // The menu reflects the company being worked in.
      const companyDb = getCompanyDb(session.companyId);
      const company = ensureDefaultWorkspace(companyDb);
      businessName = company.businessName;
      fyLabel = company.fyLabel;
      const switches = getFeatureSwitches(companyDb, company.businessId);
      menuFeatures = { orders: switches.orders, counterBilling: switches.counterBilling, gettingPaid: switches.gettingPaid, insights: switches.insights };
      approvals = getApprovalMenuState(companyDb, company.businessId);
    }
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
            user={session.actor ? { name: session.actor.name, role: session.actor.role, permissions: session.actor.permissions } : undefined}
            companies={session.companies.map((c) => ({ id: c.id, name: c.name }))}
            companyId={session.companyId ?? undefined}
            approvals={approvals}
          >
            {children}
          </AppShell>
        ) : (
          <Suspense>
            <LoginClient needsSetup={needsSetup} hasTeam={hasTeam} businessName={businessName} />
          </Suspense>
        )}
      </body>
    </html>
  );
}
