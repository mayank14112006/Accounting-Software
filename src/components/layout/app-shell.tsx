"use client";

import * as React from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import {
  BarChart3,
  ChevronDown,
  FileSpreadsheet,
  HelpCircle,
  Home,
  Moon,
  Package,
  Plus,
  ReceiptText,
  Search,
  Settings,
  ShoppingCart,
  Sun,
  Upload,
  Users,
  X,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { en } from "@/lib/i18n/en";
import { getAppString, getNavLabel, type AppLocale } from "@/lib/i18n";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";

interface NavItem {
  href: string;
  key: keyof typeof en.nav;
  icon: React.ComponentType<{ className?: string }>;
  enabled?: boolean;
}

const SIDEBAR_ITEMS: NavItem[] = [
  { href: "/", key: "dashboard", icon: Home, enabled: true },
  { href: "/uploads", key: "uploads", icon: Upload, enabled: true },
  { href: "/sales", key: "sales", icon: ReceiptText, enabled: true },
  { href: "/purchases", key: "purchases", icon: ShoppingCart, enabled: true },
  { href: "/vouchers", key: "vouchers", icon: FileSpreadsheet, enabled: true },
  { href: "/parties", key: "parties", icon: Users, enabled: true },
  { href: "/items", key: "items", icon: Package, enabled: true },
  { href: "/reports", key: "reports", icon: BarChart3, enabled: true },
  { href: "/settings", key: "settings", icon: Settings, enabled: true },
];

const MOBILE_NAV_ITEMS: NavItem[] = [
  SIDEBAR_ITEMS[0]!,
  SIDEBAR_ITEMS[2]!,
  SIDEBAR_ITEMS[5]!,
  SIDEBAR_ITEMS[6]!,
  SIDEBAR_ITEMS[4]!,
];

const NEW_MENU_ITEMS = [
  { label: en.vouchers.types.sales, href: "/vouchers/new?type=sales" },
  { label: en.vouchers.types.bill_of_supply, href: "/vouchers/new?type=bill_of_supply" },
  { label: en.vouchers.types.purchase, href: "/vouchers/new?type=purchase" },
  { label: en.vouchers.types.receipt, href: "/vouchers/new?type=receipt" },
  { label: en.vouchers.types.payment, href: "/vouchers/new?type=payment" },
  { label: en.vouchers.types.credit_note, href: "/vouchers/new?type=credit_note" },
  { label: en.vouchers.types.debit_note, href: "/vouchers/new?type=debit_note" },
  { label: en.vouchers.types.journal, href: "/vouchers/new?type=journal" },
  { label: en.vouchers.types.contra, href: "/vouchers/new?type=contra" },
];

export interface AppShellProps {
  children: React.ReactNode;
  businessName?: string;
  fyLabel?: string;
  initialLocale?: AppLocale;
  initialTheme?: "light" | "dark";
  initialUiMode?: "simple" | "pro";
}

export function AppShell({
  children,
  businessName = en.app.defaultBusinessName,
  fyLabel = en.app.defaultFyLabel,
  initialLocale = "en",
  initialTheme = "light",
  initialUiMode = "simple",
}: AppShellProps) {
  const pathname = usePathname();
  const router = useRouter();
  const [locale, setLocale] = React.useState<AppLocale>(initialLocale);
  const [theme, setTheme] = React.useState<"light" | "dark">(initialTheme);
  const [uiMode, setUiMode] = React.useState<"simple" | "pro">(initialUiMode);

  const togglePref = async (patch: { locale?: AppLocale; theme?: "light" | "dark"; uiMode?: "simple" | "pro" }) => {
    if (patch.locale) setLocale(patch.locale);
    if (patch.theme) {
      setTheme(patch.theme);
      document.documentElement.setAttribute("data-theme", patch.theme);
    }
    if (patch.uiMode) setUiMode(patch.uiMode);
    await fetch("/api/preferences", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    }).catch(() => {});
  };
  const [shortcutsOpen, setShortcutsOpen] = React.useState(false);
  const [newMenuOpen, setNewMenuOpen] = React.useState(false);
  const [searchOpen, setSearchOpen] = React.useState(false);
  const [searchQuery, setSearchQuery] = React.useState("");
  const [searchResults, setSearchResults] = React.useState<{
    parties: Array<{ id: string; name: string; subtitle: string; href: string }>;
    items: Array<{ id: string; name: string; subtitle: string; href: string }>;
    vouchers: Array<{ id: string; name: string; subtitle: string; href: string }>;
    accounts: Array<{ id: string; name: string; subtitle: string; href: string }>;
  }>({ parties: [], items: [], vouchers: [], accounts: [] });

  React.useEffect(() => {
    if (!searchOpen || !searchQuery.trim()) {
      setSearchResults({ parties: [], items: [], vouchers: [], accounts: [] });
      return;
    }
    const timer = setTimeout(() => {
      fetch(`/api/search?q=${encodeURIComponent(searchQuery)}`)
        .then((r) => r.json())
        .then((d) => setSearchResults(d))
        .catch(() => {});
    }, 150);
    return () => clearTimeout(timer);
  }, [searchOpen, searchQuery]);

  React.useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const isEditable =
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable);

      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setSearchOpen((prev) => !prev);
        return;
      }

      if (event.altKey && !event.ctrlKey && !event.metaKey) {
        const key = event.key.toLowerCase();
        if (key === "s") {
          event.preventDefault();
          router.push("/vouchers/new?type=sales");
          return;
        }
        if (key === "p") {
          event.preventDefault();
          router.push("/vouchers/new?type=purchase");
          return;
        }
        if (key === "r") {
          event.preventDefault();
          router.push("/vouchers/new?type=receipt");
          return;
        }
      }

      if (event.key === "?" && !isEditable) {
        event.preventDefault();
        setShortcutsOpen((prev) => !prev);
      } else if (event.key === "Escape") {
        if (searchOpen) setSearchOpen(false);
        if (shortcutsOpen) setShortcutsOpen(false);
        if (newMenuOpen) setNewMenuOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [searchOpen, shortcutsOpen, newMenuOpen, router]);

  return (
    <div className="min-h-screen flex bg-[var(--color-background)] text-[var(--color-foreground)]">
      {/* Desktop Left Sidebar */}
      <aside className="no-print hidden md:flex md:w-60 md:flex-col md:fixed md:inset-y-0 border-r border-[var(--color-border)] bg-[var(--color-surface)]">
        <div className="h-14 flex items-center justify-between px-4 border-b border-[var(--color-border)]">
          <div className="flex flex-col leading-tight">
            <span className="text-sm font-semibold tracking-tight text-[var(--color-foreground)]">
              {getAppString(locale, "name")}
            </span>
            <span className="text-[11px] text-[var(--color-subtle-foreground)]">
              {getAppString(locale, "subtitle")}
            </span>
          </div>
          <Badge variant="primary">{getAppString(locale, "localFirstBadge")}</Badge>
        </div>

        <nav className="flex-1 overflow-y-auto p-2 space-y-0.5" aria-label={en.nav.dashboard}>
          {SIDEBAR_ITEMS.map((item) => {
            const Icon = item.icon;
            const isActive =
              item.href === "/"
                ? pathname === "/"
                : pathname === item.href || pathname.startsWith(`${item.href}/`);
            return (
              <Link
                key={item.href}
                href={item.enabled ? item.href : "#"}
                aria-disabled={!item.enabled}
                onClick={(e) => {
                  if (!item.enabled) e.preventDefault();
                }}
                className={cn(
                  "flex items-center justify-between rounded-[6px] px-3 py-2 text-sm transition-colors",
                  isActive
                    ? "bg-[var(--color-primary-soft)] text-[var(--color-primary)] font-medium"
                    : item.enabled
                      ? "text-[var(--color-muted-foreground)] hover:bg-[var(--color-surface-muted)] hover:text-[var(--color-foreground)]"
                      : "text-[var(--color-subtle-foreground)]/70 cursor-not-allowed"
                )}
              >
                <span className="flex items-center gap-2.5">
                  <Icon className="h-4 w-4 shrink-0" />
                  <span>{getNavLabel(locale, item.key)}</span>
                </span>
                {!item.enabled && (
                  <span className="text-[10px] uppercase tracking-wider text-[var(--color-subtle-foreground)]">
                    {en.home.comingSoonLabel}
                  </span>
                )}
              </Link>
            );
          })}
        </nav>

        <div className="p-3 border-t border-[var(--color-border)] text-xs text-[var(--color-subtle-foreground)]">
          <div className="truncate font-medium text-[var(--color-foreground)]">
            {businessName}
          </div>
          <div className="mt-0.5">{fyLabel}</div>
        </div>
      </aside>

      {/* Main Content Area */}
      <div className="flex-1 flex flex-col md:pl-60 min-w-0">
        {/* Top Bar */}
        <header className="no-print sticky top-0 z-20 h-14 flex items-center justify-between gap-4 px-4 md:px-6 border-b border-[var(--color-border)] bg-[var(--color-surface)]">
          <div className="flex items-center gap-3 min-w-0">
            <span className="text-sm font-semibold truncate">{businessName}</span>
            <Badge variant="neutral">{fyLabel}</Badge>
          </div>

          <div className="flex items-center gap-2 relative">
            <button
              type="button"
              onClick={() => setSearchOpen(true)}
              className="hidden sm:flex items-center gap-2 h-8 w-56 lg:w-72 rounded-[6px] border border-[var(--color-border)] bg-[var(--color-background)] px-2.5 text-xs text-[var(--color-subtle-foreground)] hover:border-[var(--color-border-strong)] cursor-pointer"
            >
              <Search className="h-3.5 w-3.5 shrink-0" />
              <span className="truncate flex-1 text-left">
                {en.nav.searchPlaceholder}
              </span>
              <kbd className="rounded border border-[var(--color-border)] bg-[var(--color-surface)] px-1 text-[10px] font-mono">
                {en.nav.searchShortcut}
              </kbd>
            </button>

            <div className="relative">
              <Button
                variant="outline"
                size="sm"
                onClick={() => setNewMenuOpen((prev) => !prev)}
              >
                <Plus className="h-3.5 w-3.5" />
                <span>{en.nav.newMenu.replace("+ ", "")}</span>
                <ChevronDown className="h-3 w-3" />
              </Button>
              {newMenuOpen && (
                <>
                  <div
                    className="fixed inset-0 z-30"
                    onClick={() => setNewMenuOpen(false)}
                  />
                  <div className="absolute right-0 mt-1 w-48 rounded-[8px] border border-[var(--color-border)] bg-[var(--color-surface)] py-1 z-40">
                    {NEW_MENU_ITEMS.map((item) => (
                      <Link
                        key={item.href}
                        href={item.href}
                        onClick={() => setNewMenuOpen(false)}
                        className="block px-3 py-1.5 text-sm text-[var(--color-foreground)] hover:bg-[var(--color-surface-muted)]"
                      >
                        {item.label}
                      </Link>
                    ))}
                  </div>
                </>
              )}
            </div>

            <Button
              variant="ghost"
              size="sm"
              className="h-8 px-2 text-[11px] hidden sm:inline-flex"
              onClick={() => void togglePref({ uiMode: uiMode === "simple" ? "pro" : "simple" })}
              title="Toggle Simple / Pro mode"
            >
              {uiMode === "pro" ? "Pro" : "Simple"}
            </Button>

            <Button
              variant="ghost"
              size="sm"
              className="h-8 px-2 text-[11px]"
              onClick={() => void togglePref({ locale: locale === "en" ? "hi" : "en" })}
              title="Switch English / Hindi"
            >
              {locale === "en" ? "हिं" : "EN"}
            </Button>

            <Button
              variant="ghost"
              size="icon"
              aria-label="Toggle dark mode"
              title="Toggle dark mode"
              onClick={() => void togglePref({ theme: theme === "light" ? "dark" : "light" })}
            >
              {theme === "light" ? <Moon className="h-4 w-4" /> : <Sun className="h-4 w-4" />}
            </Button>

            <Button
              variant="ghost"
              size="icon"
              aria-label={en.nav.shortcutsButton}
              title={en.nav.shortcutsButton}
              onClick={() => setShortcutsOpen(true)}
            >
              <HelpCircle className="h-4 w-4" />
            </Button>
          </div>
        </header>

        {/* Page Content */}
        <main className="flex-1 p-4 md:p-6 pb-24 md:pb-16 max-w-[1440px] w-full mx-auto">
          {children}
        </main>
      </div>

      {/* Floating + Upload action (desktop & mobile) */}
      <div className="no-print fixed right-4 bottom-20 md:right-6 md:bottom-6 z-30">
        <Link href="/uploads">
          <Button
            size="lg"
            className="rounded-[8px] border border-[#0b4a59]"
          >
            <Upload className="h-4 w-4" />
            <span>{en.nav.uploadFab}</span>
          </Button>
        </Link>
      </div>

      {/* Mobile Bottom Navigation */}
      <nav
        aria-label={en.nav.dashboard}
        className="no-print md:hidden fixed bottom-0 inset-x-0 z-20 h-16 border-t border-[var(--color-border)] bg-[var(--color-surface)] grid grid-cols-5"
      >
        {MOBILE_NAV_ITEMS.map((item) => {
          const Icon = item.icon;
          const isActive =
            item.href === "/"
              ? pathname === "/"
              : pathname === item.href || pathname.startsWith(`${item.href}/`);
          return (
            <Link
              key={item.href}
              href={item.enabled ? item.href : "#"}
              aria-disabled={!item.enabled}
              onClick={(e) => {
                if (!item.enabled) e.preventDefault();
              }}
              className={cn(
                "flex flex-col items-center justify-center gap-1 text-[11px]",
                isActive
                  ? "text-[var(--color-primary)] font-medium"
                  : "text-[var(--color-subtle-foreground)]"
              )}
            >
              <Icon className="h-4 w-4" />
              <span className="truncate max-w-full px-1">{getNavLabel(locale, item.key)}</span>
            </Link>
          );
        })}
      </nav>

      {/* Global Search Modal (Ctrl+K) */}
      {searchOpen && (
        <div
          className="fixed inset-0 z-50 flex items-start justify-center bg-black/30 p-4 pt-20"
          role="dialog"
          aria-modal="true"
          onClick={() => setSearchOpen(false)}
        >
          <div
            className="w-full max-w-lg rounded-[8px] border border-[var(--color-border)] bg-[var(--color-surface)] overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center gap-2 px-3 border-b border-[var(--color-border)]">
              <Search className="h-4 w-4 text-[var(--color-subtle-foreground)]" />
              <input
                autoFocus
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={en.nav.searchPlaceholder}
                className="flex-1 h-11 text-sm bg-transparent outline-none"
              />
              <Button variant="ghost" size="icon" onClick={() => setSearchOpen(false)} aria-label={en.shortcuts.close}>
                <X className="h-4 w-4" />
              </Button>
            </div>
            <div className="max-h-80 overflow-y-auto p-2 space-y-2 text-sm">
              {[
                ["Parties", searchResults.parties],
                ["Items", searchResults.items],
                ["Vouchers", searchResults.vouchers],
                ["Ledgers", searchResults.accounts],
              ].map(([label, list]) => {
                const itemsArr = list as Array<{ id: string; name: string; subtitle: string; href: string }>;
                if (itemsArr.length === 0) return null;
                return (
                  <div key={String(label)}>
                    <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--color-subtle-foreground)]">
                      {String(label)}
                    </div>
                    {itemsArr.map((hit) => (
                      <Link
                        key={hit.id}
                        href={hit.href}
                        onClick={() => {
                          setSearchOpen(false);
                          setSearchQuery("");
                        }}
                        className="flex items-center justify-between px-2 py-1.5 rounded-[6px] hover:bg-[var(--color-surface-muted)]"
                      >
                        <span className="font-medium truncate">{hit.name}</span>
                        <span className="text-xs text-[var(--color-subtle-foreground)] shrink-0 ml-2">
                          {hit.subtitle}
                        </span>
                      </Link>
                    ))}
                  </div>
                );
              })}
              {searchQuery.trim() &&
                searchResults.parties.length === 0 &&
                searchResults.items.length === 0 &&
                searchResults.vouchers.length === 0 &&
                searchResults.accounts.length === 0 && (
                  <div className="py-6 text-center text-xs text-[var(--color-muted-foreground)]">
                    No matching records found.
                  </div>
                )}
            </div>
          </div>
        </div>
      )}

      {/* Keyboard Shortcuts Modal */}
      {shortcutsOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4"
          role="dialog"
          aria-modal="true"
          aria-label={en.shortcuts.title}
          onClick={() => setShortcutsOpen(false)}
        >
          <div
            className="w-full max-w-md rounded-[8px] border border-[var(--color-border)] bg-[var(--color-surface)] p-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between pb-3 border-b border-[var(--color-border)]">
              <h2 className="text-sm font-semibold">{en.shortcuts.title}</h2>
              <Button
                variant="ghost"
                size="icon"
                aria-label={en.shortcuts.close}
                onClick={() => setShortcutsOpen(false)}
              >
                <X className="h-4 w-4" />
              </Button>
            </div>
            <ul className="mt-3 space-y-2 text-sm">
              {en.shortcuts.items.map((item) => (
                <li key={item.key} className="flex items-center justify-between gap-4">
                  <span className="text-[var(--color-muted-foreground)]">
                    {item.desc}
                  </span>
                  <kbd className="rounded border border-[var(--color-border)] bg-[var(--color-surface-muted)] px-1.5 py-0.5 text-xs font-mono text-[var(--color-foreground)]">
                    {item.key}
                  </kbd>
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}
    </div>
  );
}
