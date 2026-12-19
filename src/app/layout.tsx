import type { Metadata } from "next";
import { Inter } from "next/font/google";
import "./globals.css";
import { AppShell } from "@/components/layout/app-shell";
import { en } from "@/lib/i18n/en";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";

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

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  let businessName: string = en.app.defaultBusinessName;
  let fyLabel: string = en.app.defaultFyLabel;

  try {
    const workspace = ensureDefaultWorkspace(getDb());
    businessName = workspace.businessName;
    fyLabel = workspace.fyLabel;
  } catch {
    // Keep defaults if database is not yet initialized
  }

  return (
    <html lang="en" className={inter.variable}>
      <body>
        <AppShell businessName={businessName} fyLabel={fyLabel}>
          {children}
        </AppShell>
      </body>
    </html>
  );
}
