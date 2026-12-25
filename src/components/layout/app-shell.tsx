"use client";

import * as React from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import {
  BarChart3,
  BellRing,
  ChevronDown,
  ClipboardList,
  FileSpreadsheet,
  HandCoins,
  LogOut,
  ShieldCheck,
  ScanLine,
  HelpCircle,
  Home,
  Menu,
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
import { ROLE_LABELS, allows, can, pageRule, permissionForVoucherType, type Actor, type Permission, type Role } from "@/lib/permissions";

interface NavItem {
  href: string;
  key: keyof typeof en.nav;
  icon: React.ComponentType<{ className?: string }>;
}

const SIDEBAR_ITEMS: NavItem[] = [
  { href: "/", key: "dashboard", icon: Home },
  { href: "/uploads", key: "uploads", icon: Upload },
  { href: "/sales", key: "sales", icon: ReceiptText },
  { href: "/purchases", key: "purchases", icon: ShoppingCart },
  { href: "/vouchers", key: "vouchers", icon: FileSpreadsheet },
  { href: "/parties", key: "parties", icon: Users },
  { href: "/items", key: "items", icon: Package },
  { href: "/reports", key: "reports", icon: BarChart3 },
  { href: "/settings", key: "settings", icon: Settings },
];

const MOBILE_PRIMARY_ITEMS: NavItem[] = [
  SIDEBAR_ITEMS[0]!, // Dashboard
  SIDEBAR_ITEMS[2]!, // Sales
  SIDEBAR_ITEMS[5]!, // Parties
  SIDEBAR_ITEMS[6]!, // Items & Stock
];

/** Screens that appear in the menu only when their feature is switched on in Settings > Customise. */
const ORDERS_ITEM: NavItem = { href: "/orders", key: "orders", icon: ClipboardList };
const COUNTER_ITEM: NavItem = { href: "/counter", key: "counter", icon: ScanLine };
const COLLECT_ITEM: NavItem = { href: "/collect", key: "collect", icon: HandCoins };
const APPROVALS_ITEM: NavItem = { href: "/approvals", key: "approvals", icon: ShieldCheck };
const ALERTS_ITEM: NavItem = { href: "/alerts", key: "alerts", icon: BellRing };

const MOBILE_MORE_ITEMS: NavItem[] = [
  SIDEBAR_ITEMS[1]!, // Upload & Review
  SIDEBAR_ITEMS[3]!, // Purchases
  SIDEBAR_ITEMS[4]!, // Vouchers
  SIDEBAR_ITEMS[7]!, // Reports
  SIDEBAR_ITEMS[8]!, // Settings
];

const NEW_MENU_ITEMS = [
  { label: en.vouchers.types.sales, href: "/vouchers/new?type=sales", type: "sales" },
  { label: en.vouchers.types.bill_of_supply, href: "/vouchers/new?type=bill_of_supply", type: "bill_of_supply" },
  { label: en.vouchers.types.purchase, href: "/vouchers/new?type=purchase", type: "purchase" },
  { label: en.vouchers.types.receipt, href: "/vouchers/new?type=receipt", type: "receipt" },
  { label: en.vouchers.types.payment, href: "/vouchers/new?type=payment", type: "payment" },
  { label: en.vouchers.types.credit_note, href: "/vouchers/new?type=credit_note", type: "credit_note" },
  { label: en.vouchers.types.debit_note, href: "/vouchers/new?type=debit_note", type: "debit_note" },
  { label: en.vouchers.types.journal, href: "/vouchers/new?type=journal", type: "journal" },
  { label: en.vouchers.types.contra, href: "/vouchers/new?type=contra", type: "contra" },
];

export interface AppShellProps {
  children: React.ReactNode;
  businessName?: string;
  fyLabel?: string;
  initialLocale?: AppLocale;
  initialTheme?: "light" | "dark";
  initialUiMode?: "simple" | "pro";
  /** Optional screens the business has switched on. */
  features?: { orders: boolean; counterBilling: boolean; gettingPaid?: boolean; insights?: boolean };
  /** Who is signed in. The menu shows only what this person may open. */
  user?: { name: string; role: Role; permissions: Permission[] };
  /** Companies this person may open, and the one being worked in. */
  companies?: Array<{ id: string; name: string }>;
  companyId?: string;
  /** Whether approvals are in use, and how many requests are waiting. */
  approvals?: { enabled: boolean; pending: number };
}

export function AppShell({
  children,
  businessName = en.app.defaultBusinessName,
  fyLabel = en.app.defaultFyLabel,
  initialTheme = "light",
  features,
  user,
  companies = [],
  companyId,
  approvals,
}: AppShellProps) {
  const actor: Actor = user
    ? { userId: user.role === "owner" ? null : "member", name: user.name, role: user.role, permissions: user.permissions }
    : { userId: null, name: "Owner", role: "owner", permissions: [] };
  const mayOpen = (item: NavItem) => allows(pageRule(item.href), actor);
  const extraItems: NavItem[] = [
    ...(features?.orders ? [ORDERS_ITEM] : []),
    ...(features?.counterBilling ? [COUNTER_ITEM] : []),
    ...(features?.gettingPaid ? [COLLECT_ITEM] : []),
    ...(approvals?.enabled ? [APPROVALS_ITEM] : []),
    ...(features?.insights ? [ALERTS_ITEM] : []),
  ];
  // Optional screens sit just above Reports and Settings. Screens the person may not open are left out.
  const sidebarItems: NavItem[] = [...SIDEBAR_ITEMS.slice(0, 7), ...extraItems, ...SIDEBAR_ITEMS.slice(7)].filter(mayOpen);
  const mobileAll: NavItem[] = [...MOBILE_PRIMARY_ITEMS, ...MOBILE_MORE_ITEMS.slice(0, 3), ...extraItems, ...MOBILE_MORE_ITEMS.slice(3)].filter(mayOpen);
  const mobilePrimaryItems = mobileAll.slice(0, 4);
  const mobileMoreItems = mobileAll.slice(4);
  const newMenuItems = NEW_MENU_ITEMS.filter((i) => actor.role !== "viewer" && can(actor, permissionForVoucherType(i.type)));
  const mayUpload = actor.role !== "viewer" && can(actor, "uploads");
  const [switching, setSwitching] = React.useState(false);
  const [switchError, setSwitchError] = React.useState<string | null>(null);
  const [signingOut, setSigningOut] = React.useState(false);

  const switchCompany = async (id: string) => {
    if (!id || id === companyId) return;
    setSwitching(true);
    setSwitchError(null);
    try {
      const res = await fetch("/api/team/companies/switch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ companyId: id }),
      });
      if (res.ok) {
        const data = (await res.json()) as { home?: string };
        // A full reload, so nothing from the other company stays on screen.
        window.location.assign(data.home ?? "/");
        return;
      }
    } catch {
      // fall through and let the person try again
    }
    setSwitchError("That company could not be opened. Please try again.");
    setSwitching(false);
  };

  const signOut = async () => {
    setSigningOut(true);
    await fetch("/api/auth/logout", { method: "POST" }).catch(() => {});
    window.location.assign("/login");
  };

  const accountBox = (
    <div className="space-y-2">
      {companies.length > 1 ? (
        <label className="block">
          <span className="sr-only">Company</span>
          <select
            aria-label="Company"
            value={companyId}
            disabled={switching}
            onChange={(e) => void switchCompany(e.target.value)}
            className="w-full h-8 rounded-[6px] border border-[var(--color-border)] bg-[var(--color-background)] px-2 text-xs font-medium text-[var(--color-foreground)]"
          >
            {companies.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </label>
      ) : (
        <div className="truncate font-medium text-[var(--color-foreground)]">{businessName}</div>
      )}
      <div>{switching ? "Opening company…" : fyLabel}</div>
      {switchError && <div role="alert" className="text-[var(--color-danger)]">{switchError}</div>}
      {user && (
        <div className="flex items-center justify-between gap-2 pt-2 border-t border-[var(--color-border)]">
          <div className="min-w-0">
            <div className="truncate text-[var(--color-foreground)]">{user.name}</div>
            <div className="text-[11px]">{ROLE_LABELS[user.role]}</div>
          </div>
          <Button variant="ghost" size="sm" onClick={() => void signOut()} disabled={signingOut} aria-label="Sign out" title="Sign out">
            <LogOut className="h-3.5 w-3.5" />
            <span>{signingOut ? "Signing out…" : "Sign out"}</span>
          </Button>
        </div>
      )}
    </div>
  );
  const pathname = usePathname();
  const router = useRouter();
  // Display English consistently until forms and reports are fully translated into Hindi.
  const locale: AppLocale = "en";
  const [theme, setTheme] = React.useState<"light" | "dark">(initialTheme);
  const [mobileMenuOpen, setMobileMenuOpen] = React.useState(false);

  const toggleTheme = async (next: "light" | "dark") => {
    setTheme(next);
    document.documentElement.setAttribute("data-theme", next);
    await fetch("/api/preferences", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ theme: next }),
    }).catch(() => {});
  };

  const [shortcutsOpen, setShortcutsOpen] = React.useState(false);
  const [newMenuOpen, setNewMenuOpen] = React.useState(false);
  const [searchOpen, setSearchOpen] = React.useState(false);
  const [searchQuery, setSearchQuery] = React.useState("");
  const [searching, setSearching] = React.useState(false);
  const [searchResults, setSearchResults] = React.useState<{
    parties: Array<{ id: string; name: string; subtitle: string; href: string }>;
    items: Array<{ id: string; name: string; subtitle: string; href: string }>;
    vouchers: Array<{ id: string; name: string; subtitle: string; href: string }>;
    accounts: Array<{ id: string; name: string; subtitle: string; href: string }>;
    tracked?: Array<{ id: string; name: string; subtitle: string; href: string }>;
  }>({ parties: [], items: [], vouchers: [], accounts: [] });

  React.useEffect(() => {
    if (!searchOpen || !searchQuery.trim()) {
      setSearchResults({ parties: [], items: [], vouchers: [], accounts: [] });
      return;
    }
    // Only the answer to the latest typing is shown: an earlier, slower answer is dropped.
    let current = true;
    setSearching(true);
    const timer = setTimeout(() => {
      fetch(`/api/search?q=${encodeURIComponent(searchQuery)}`)
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => {
          if (current && d && Array.isArray(d.parties)) setSearchResults(d);
        })
        .catch(() => {})
        .finally(() => {
          if (current) setSearching(false);
        });
    }, 120);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [searchOpen, searchQuery]);

  const firstSearchHit = React.useMemo(() => {
    return (
      searchResults.parties[0] ??
      searchResults.items[0] ??
      searchResults.vouchers[0] ??
      searchResults.accounts[0] ??
      null
    );
  }, [searchResults]);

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
        if (mobileMenuOpen) setMobileMenuOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [searchOpen, shortcutsOpen, newMenuOpen, mobileMenuOpen, router]);

  return (
    <div className="min-h-screen flex bg-[var(--color-background)] text-[var(--color-foreground)]">
      {/* Desktop Left Sidebar */}
      <aside className="no-print hidden md:flex md:w-60 md:flex-col md:fixed md:inset-y-0 border-r border-[var(--color-border)] bg-[var(--color-surface)]">
        <div className="h-14 flex items-center px-4 border-b border-[var(--color-border)]">
          <div className="flex flex-col leading-tight">
            <span className="text-sm font-semibold tracking-tight text-[var(--color-foreground)]">
              {getAppString(locale, "name")}
            </span>
            <span className="text-[11px] text-[var(--color-subtle-foreground)]">
              {getAppString(locale, "subtitle")}
            </span>
          </div>
        </div>

        <nav className="flex-1 overflow-y-auto p-2 space-y-0.5" aria-label={en.nav.dashboard}>
          {sidebarItems.map((item) => {
            const Icon = item.icon;
            const isActive =
              item.href === "/"
                ? pathname === "/"
                : pathname === item.href || pathname.startsWith(`${item.href}/`);
            return (
              <Link
                key={item.href}
                href={item.href}
                className={cn(
                  "flex items-center gap-2.5 rounded-[6px] px-3 py-2 text-sm transition-colors",
                  isActive
                    ? "bg-[var(--color-primary-soft)] text-[var(--color-primary)] font-medium"
                    : "text-[var(--color-muted-foreground)] hover:bg-[var(--color-surface-muted)] hover:text-[var(--color-foreground)]"
                )}
              >
                <Icon className="h-4 w-4 shrink-0" />
                <span>{getNavLabel(locale, item.key)}</span>
                {item.href === "/approvals" && approvals && approvals.pending > 0 && (
                  <Badge variant="neutral" className="ml-auto">{approvals.pending}</Badge>
                )}
              </Link>
            );
          })}
        </nav>

        <div className="p-3 border-t border-[var(--color-border)] text-xs text-[var(--color-subtle-foreground)]">{accountBox}</div>
      </aside>

      {/* Main Content Area */}
      <div className="flex-1 flex flex-col md:pl-60 min-w-0">
        {/* Top Bar */}
        <header className="no-print sticky top-0 z-20 h-14 flex items-center justify-between gap-3 px-4 md:px-6 border-b border-[var(--color-border)] bg-[var(--color-surface)]">
          <div className="flex items-center gap-2.5 min-w-0">
            <span className="text-sm font-semibold truncate">{businessName}</span>
            <Badge variant="neutral" className="hidden sm:inline-flex">{fyLabel}</Badge>
          </div>

          <div className="flex items-center gap-2 relative">
            <button
              type="button"
              onClick={() => setSearchOpen(true)}
              aria-label={en.nav.searchPlaceholder}
              className="flex items-center gap-2 h-8 sm:w-52 lg:w-64 rounded-[6px] border border-[var(--color-border)] bg-[var(--color-background)] px-2 text-xs text-[var(--color-subtle-foreground)] hover:border-[var(--color-border-strong)] cursor-pointer"
            >
              <Search className="h-3.5 w-3.5 shrink-0" />
              <span className="hidden sm:inline truncate flex-1 text-left">
                {en.nav.searchPlaceholder}
              </span>
              <kbd className="hidden sm:inline rounded border border-[var(--color-border)] bg-[var(--color-surface)] px-1 text-[10px] font-mono">
                {en.nav.searchShortcut}
              </kbd>
            </button>

            {mayUpload && (
              <Link href="/uploads" className="hidden sm:inline-flex">
                <Button size="sm" variant="default">
                  <Upload className="h-3.5 w-3.5" />
                  <span>{en.nav.uploadFab}</span>
                </Button>
              </Link>
            )}

            {newMenuItems.length > 0 && (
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
                  <div className="absolute right-0 mt-1 w-48 rounded-[8px] border border-[var(--color-border)] bg-[var(--color-surface)] py-1 z-40 shadow-md">
                    {newMenuItems.map((item) => (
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
            )}

            <Button
              variant="ghost"
              size="icon"
              aria-label="Toggle dark mode"
              title="Toggle dark mode"
              onClick={() => void toggleTheme(theme === "light" ? "dark" : "light")}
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
        <main className="flex-1 p-4 md:p-6 pb-24 md:pb-8 max-w-[1440px] w-full mx-auto">
          {user?.role === "viewer" && (
            <div role="note" className="no-print mb-3 rounded-[6px] border border-[var(--color-border)] bg-[var(--color-surface-muted)] px-3 py-2 text-xs text-[var(--color-muted-foreground)]">
              Your sign-in is view only. You can open and print everything you have access to, but nothing you enter will be saved.
            </div>
          )}
          {children}
        </main>
      </div>

      {/* Mobile Bottom Navigation with Full "More" Menu */}
      <nav
        aria-label="Mobile navigation"
        className="no-print md:hidden fixed bottom-0 inset-x-0 z-20 h-16 border-t border-[var(--color-border)] bg-[var(--color-surface)] grid"
        style={{ gridTemplateColumns: `repeat(${mobilePrimaryItems.length + 1}, minmax(0, 1fr))` }}
      >
        {mobilePrimaryItems.map((item) => {
          const Icon = item.icon;
          const isActive =
            item.href === "/"
              ? pathname === "/"
              : pathname === item.href || pathname.startsWith(`${item.href}/`);
          return (
            <Link
              key={item.href}
              href={item.href}
              onClick={() => setMobileMenuOpen(false)}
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
        <button
          type="button"
          onClick={() => setMobileMenuOpen((prev) => !prev)}
          aria-expanded={mobileMenuOpen}
          className={cn(
            "flex flex-col items-center justify-center gap-1 text-[11px]",
            mobileMenuOpen || mobileMoreItems.some((i) => pathname === i.href || pathname.startsWith(`${i.href}/`))
              ? "text-[var(--color-primary)] font-medium"
              : "text-[var(--color-subtle-foreground)]"
          )}
        >
          <Menu className="h-4 w-4" />
          <span>More</span>
        </button>
      </nav>

      {/* Mobile "More" Drawer */}
      {mobileMenuOpen && (
        <div
          className="no-print md:hidden fixed inset-0 z-40 bg-black/30 flex items-end"
          role="dialog"
          aria-modal="true"
          aria-label="More menu"
          onClick={() => setMobileMenuOpen(false)}
        >
          <div
            className="w-full rounded-t-[12px] border-t border-[var(--color-border)] bg-[var(--color-surface)] p-4 pb-6 space-y-2"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between pb-2 border-b border-[var(--color-border)]">
              <span className="text-sm font-semibold">Menu</span>
              <Button variant="ghost" size="icon" onClick={() => setMobileMenuOpen(false)} aria-label="Close menu">
                <X className="h-4 w-4" />
              </Button>
            </div>
            <div className="grid grid-cols-1 gap-1">
              {mobileMoreItems.map((item) => {
                const Icon = item.icon;
                const isActive = pathname === item.href || pathname.startsWith(`${item.href}/`);
                return (
                  <Link
                    key={item.href}
                    href={item.href}
                    onClick={() => setMobileMenuOpen(false)}
                    className={cn(
                      "flex items-center gap-3 rounded-[6px] px-3 py-2.5 text-sm",
                      isActive
                        ? "bg-[var(--color-primary-soft)] text-[var(--color-primary)] font-medium"
                        : "text-[var(--color-foreground)] hover:bg-[var(--color-surface-muted)]"
                    )}
                  >
                    <Icon className="h-4 w-4 shrink-0" />
                    <span>{getNavLabel(locale, item.key)}</span>
                    {item.href === "/approvals" && approvals && approvals.pending > 0 && (
                      <Badge variant="neutral" className="ml-auto">{approvals.pending}</Badge>
                    )}
                  </Link>
                );
              })}
            </div>
            <div className="pt-3 border-t border-[var(--color-border)] text-xs text-[var(--color-subtle-foreground)]">{accountBox}</div>
          </div>
        </div>
      )}

      {/* Global Search Modal (Ctrl+K) */}
      {searchOpen && (
        <div
          className="fixed inset-0 z-50 flex items-start justify-center bg-black/30 p-4 pt-20"
          role="dialog"
          aria-modal="true"
          onClick={() => setSearchOpen(false)}
        >
          <div
            className="w-full max-w-lg rounded-[8px] border border-[var(--color-border)] bg-[var(--color-surface)] overflow-hidden shadow-lg"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center gap-2 px-3 border-b border-[var(--color-border)]">
              <Search className="h-4 w-4 text-[var(--color-subtle-foreground)]" />
              <input
                autoFocus
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && firstSearchHit) {
                    e.preventDefault();
                    setSearchOpen(false);
                    setSearchQuery("");
                    router.push(firstSearchHit.href);
                  }
                }}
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
                ["Numbers and lots", searchResults.tracked ?? []],
              ].map(([label, list]) => {
                const itemsArr = list as Array<{ id: string; name: string; subtitle: string; href: string }>;
                if (itemsArr.length === 0) return null;
                return (
                  <div key={String(label)}>
                    <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--color-subtle-foreground)]">
                      {String(label)}
                    </div>
                    {itemsArr.map((hit) => {
                      const isFirst = firstSearchHit?.id === hit.id && firstSearchHit?.href === hit.href;
                      return (
                        <Link
                          key={hit.id}
                          href={hit.href}
                          onClick={() => {
                            setSearchOpen(false);
                            setSearchQuery("");
                          }}
                          className={cn(
                            "flex items-center justify-between px-2 py-1.5 rounded-[6px] hover:bg-[var(--color-surface-muted)]",
                            isFirst && "bg-[var(--color-surface-muted)]"
                          )}
                        >
                          <span className="font-medium truncate">{hit.name}</span>
                          <span className="text-xs text-[var(--color-subtle-foreground)] shrink-0 ml-2">
                            {hit.subtitle}
                          </span>
                        </Link>
                      );
                    })}
                  </div>
                );
              })}
              {searchQuery.trim() && searching && searchResults.parties.length + searchResults.items.length + searchResults.vouchers.length + searchResults.accounts.length === 0 && (
                <div className="py-6 text-center text-xs text-[var(--color-muted-foreground)]">Searching…</div>
              )}
              {searchQuery.trim() &&
                !searching &&
                searchResults.parties.length === 0 &&
                searchResults.items.length === 0 &&
                searchResults.vouchers.length === 0 &&
                searchResults.accounts.length === 0 &&
                (searchResults.tracked ?? []).length === 0 && (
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
