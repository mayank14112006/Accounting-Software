"use client";

import * as React from "react";
import Link from "next/link";
import { ArrowLeft, Building2, Plus, UserPlus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

interface User {
  id: string;
  name: string;
  username: string;
  role: string;
  permissions: string[];
  companyIds: string[] | null;
  isActive: boolean;
}
interface Company {
  id: string;
  name: string;
  isActive: boolean;
  isMain: boolean;
}
interface RoleInfo {
  key: string;
  label: string;
  defaults: string[];
}
interface TeamData {
  users: User[];
  companies: Company[];
  roles: RoleInfo[];
  permissions: Array<{ key: string; label: string }>;
  addresses: string[];
  limits: Record<string, RoleLimits>;
}
interface RoleLimits {
  earliestDaysBack: number | null;
  minPrice: "none" | "cost" | "under_price";
  underPricePct: number;
  maxDiscountPct: number | null;
}
const LIMITED = [
  { key: "billing", label: "Billing" },
  { key: "accountant", label: "Accountant" },
];

interface UserDraft {
  id: string | null;
  name: string;
  username: string;
  role: string;
  password: string;
  permissions: string[];
  allCompanies: boolean;
  companyIds: string[];
}

const selectClass =
  "h-9 w-full rounded-[6px] border border-[var(--color-border)] bg-[var(--color-surface)] px-2 text-sm text-[var(--color-foreground)]";

export function TeamClient() {
  const [data, setData] = React.useState<TeamData | null>(null);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [err, setErr] = React.useState<string | null>(null);
  const [msg, setMsg] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState<string | null>(null);
  const [draft, setDraft] = React.useState<UserDraft | null>(null);
  const [companyName, setCompanyName] = React.useState("");
  const [rename, setRename] = React.useState<{ id: string; name: string } | null>(null);
  const [confirm, setConfirm] = React.useState<{ title: string; description: string; label: string; danger: boolean; body: Record<string, unknown>; done: string } | null>(null);

  const load = React.useCallback(async () => {
    try {
      const res = await fetch("/api/team");
      const json = await res.json();
      if (!res.ok) {
        setLoadError(json.error ?? "The list could not be loaded.");
        return;
      }
      setData(json as TeamData);
      setLoadError(null);
    } catch {
      setLoadError("The list could not be loaded. Check that the app is running and try again.");
    }
  }, []);

  React.useEffect(() => {
    void load();
  }, [load]);

  const post = async (key: string, body: Record<string, unknown>, done: string): Promise<boolean> => {
    setBusy(key);
    setErr(null);
    setMsg(null);
    try {
      const res = await fetch("/api/team", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const json = await res.json();
      if (!res.ok) {
        setErr(json.error ?? "That could not be saved. Please try again.");
        return false;
      }
      setMsg(done);
      await load();
      return true;
    } catch {
      setErr("That could not be saved. Check that the app is running and try again.");
      return false;
    } finally {
      setBusy(null);
    }
  };

  const roleOf = (key: string) => data?.roles.find((r) => r.key === key);

  // What each role may do when making a bill. Kept as typed text until saved.
  const [limitDraft, setLimitDraft] = React.useState<Record<string, { date: string; days: string; price: string; pct: string; disc: string }> | null>(null);
  React.useEffect(() => {
    if (!data || limitDraft) return;
    const d: Record<string, { date: string; days: string; price: string; pct: string; disc: string }> = {};
    for (const r of LIMITED) {
      const l = data.limits?.[r.key] ?? { earliestDaysBack: null, minPrice: "none", underPricePct: 0, maxDiscountPct: null };
      d[r.key] = {
        date: l.earliestDaysBack === null ? "any" : l.earliestDaysBack === 0 ? "today" : "days",
        days: l.earliestDaysBack && l.earliestDaysBack > 0 ? String(l.earliestDaysBack) : "7",
        price: l.minPrice,
        pct: String(l.underPricePct || 10),
        disc: l.maxDiscountPct === null ? "" : String(l.maxDiscountPct),
      };
    }
    setLimitDraft(d);
  }, [data, limitDraft]);
  const saveLimits = async () => {
    if (!limitDraft) return;
    const limits: Record<string, RoleLimits> = {};
    for (const r of LIMITED) {
      const d = limitDraft[r.key]!;
      const days = Number.parseInt(d.days, 10);
      const pct = Number.parseInt(d.pct, 10);
      const disc = d.disc.trim() === "" ? null : Number(d.disc);
      if (d.date === "days" && !(days >= 1 && days <= 365)) return setErr(`${r.label}: days back must be a whole number from 1 to 365.`);
      if (d.price === "under_price" && !(pct >= 0 && pct <= 100)) return setErr(`${r.label}: the percentage under the item's price must be from 0 to 100.`);
      if (disc !== null && !(Number.isInteger(disc) && disc >= 0 && disc <= 100)) return setErr(`${r.label}: the highest discount must be a whole number from 0 to 100, or empty for no limit.`);
      limits[r.key] = {
        earliestDaysBack: d.date === "any" ? null : d.date === "today" ? 0 : days,
        minPrice: d.price as RoleLimits["minPrice"],
        underPricePct: d.price === "under_price" ? pct : 0,
        maxDiscountPct: disc,
      };
    }
    await post("limits", { action: "saveLimits", limits }, "The limits were saved.");
  };

  const startNew = () => {
    const role = data?.roles.find((r) => r.key === "billing") ?? data?.roles[0];
    setDraft({ id: null, name: "", username: "", role: role?.key ?? "billing", password: "", permissions: [...(role?.defaults ?? [])], allCompanies: true, companyIds: [] });
    setErr(null);
    setMsg(null);
  };

  const startEdit = (u: User) => {
    setDraft({ id: u.id, name: u.name, username: u.username, role: u.role, password: "", permissions: [...u.permissions], allCompanies: u.companyIds === null, companyIds: u.companyIds ?? [] });
    setErr(null);
    setMsg(null);
  };

  const saveDraft = async () => {
    if (!draft) return;
    const companyIds = draft.allCompanies ? null : draft.companyIds;
    if (!draft.allCompanies && draft.companyIds.length === 0) {
      setErr("Tick at least one company, or choose all companies.");
      return;
    }
    const ok = draft.id
      ? await post(
          "user",
          { action: "updateUser", id: draft.id, name: draft.name, role: draft.role, permissions: draft.permissions, companyIds, ...(draft.password ? { password: draft.password } : {}) },
          `${draft.name} was updated. They will need to sign in again.`
        )
      : await post(
          "user",
          { action: "createUser", name: draft.name, username: draft.username, role: draft.role, password: draft.password, permissions: draft.permissions, companyIds },
          `${draft.name} can now sign in with the sign-in name "${draft.username.trim().toLowerCase()}".`
        );
    if (ok) setDraft(null);
  };

  const addCompany = async () => {
    const ok = await post("company", { action: "createCompany", name: companyName }, `${companyName.trim()} was added. Choose it from the company list in the menu to start working in it.`);
    if (ok) {
      setCompanyName("");
      // The menu's company list is drawn by the server, so reload to show the new company there.
      window.location.reload();
    }
  };

  if (loadError) {
    return <div role="alert" className="rounded-[6px] border border-[#fecaca] bg-[var(--color-danger-soft)] px-3 py-2 text-sm text-[var(--color-danger)]">{loadError}</div>;
  }

  return (
    <div className="space-y-4">
      <div>
        <Link href="/settings" className="inline-flex items-center gap-1 text-xs text-[var(--color-muted-foreground)] hover:text-[var(--color-foreground)]">
          <ArrowLeft className="h-3.5 w-3.5" />
          <span>Settings</span>
        </Link>
        <h1 className="text-xl font-semibold tracking-tight">Users and companies</h1>
        <p className="text-sm text-[var(--color-muted-foreground)]">
          Give each person their own sign-in and choose what they may open. Keep the books of more than one company, each completely separate.
        </p>
      </div>

      {msg && <div role="status" className="rounded-[6px] border border-[#bbf7d0] bg-[var(--color-success-soft)] px-3 py-2 text-xs text-[var(--color-success)]">{msg}</div>}
      {err && <div role="alert" className="rounded-[6px] border border-[#fecaca] bg-[var(--color-danger-soft)] px-3 py-2 text-xs text-[var(--color-danger)]">{err}</div>}

      <Card className="overflow-hidden">
        <CardHeader className="flex flex-row items-center justify-between gap-2">
          <CardTitle className="text-sm font-semibold">Users</CardTitle>
          <Button size="sm" onClick={startNew} disabled={!data}>
            <UserPlus className="h-3.5 w-3.5" />
            <span>Add user</span>
          </Button>
        </CardHeader>
        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Name</TableHead>
                <TableHead>Sign-in name</TableHead>
                <TableHead>Role</TableHead>
                <TableHead>Companies</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="text-right">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              <TableRow>
                <TableCell className="font-medium">Owner</TableCell>
                <TableCell className="text-[var(--color-muted-foreground)]">Leave the sign-in name empty</TableCell>
                <TableCell>Owner</TableCell>
                <TableCell>All</TableCell>
                <TableCell><Badge variant="success">Active</Badge></TableCell>
                <TableCell className="text-right text-xs text-[var(--color-muted-foreground)]">Password is changed in Settings</TableCell>
              </TableRow>
              {!data && (
                <TableRow>
                  <TableCell colSpan={6} className="text-center text-sm text-[var(--color-muted-foreground)] py-6">Loading…</TableCell>
                </TableRow>
              )}
              {data?.users.map((u) => (
                <TableRow key={u.id}>
                  <TableCell className="font-medium">{u.name}</TableCell>
                  <TableCell>{u.username}</TableCell>
                  <TableCell>{roleOf(u.role)?.label ?? u.role}</TableCell>
                  <TableCell>
                    {u.companyIds === null ? "All" : u.companyIds.map((id) => data.companies.find((c) => c.id === id)?.name ?? "").filter(Boolean).join(", ") || "None"}
                  </TableCell>
                  <TableCell>{u.isActive ? <Badge variant="success">Active</Badge> : <Badge variant="neutral">Stopped</Badge>}</TableCell>
                  <TableCell className="text-right whitespace-nowrap">
                    <Button variant="outline" size="sm" onClick={() => startEdit(u)}>Change</Button>{" "}
                    <Button
                      variant={u.isActive ? "danger" : "outline"}
                      size="sm"
                      onClick={() =>
                        setConfirm(
                          u.isActive
                            ? { title: `Stop access for ${u.name}?`, description: "They are signed out at once and cannot sign in again until you restore access. Nothing they entered is removed.", label: "Stop access", danger: true, body: { action: "updateUser", id: u.id, isActive: false }, done: `${u.name} can no longer sign in.` }
                            : { title: `Restore access for ${u.name}?`, description: "They will be able to sign in again with the same sign-in name and password.", label: "Restore access", danger: false, body: { action: "updateUser", id: u.id, isActive: true }, done: `${u.name} can sign in again.` }
                        )
                      }
                    >
                      {u.isActive ? "Stop access" : "Restore access"}
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      </Card>

      {draft && data && (
        <Card>
          <CardHeader>
            <CardTitle className="text-sm font-semibold">{draft.id ? `Change ${draft.name || "user"}` : "Add a user"}</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <div className="space-y-1">
                <Label htmlFor="tu-name">Name</Label>
                <Input id="tu-name" value={draft.name} maxLength={60} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
              </div>
              <div className="space-y-1">
                <Label htmlFor="tu-username">Sign-in name</Label>
                <Input id="tu-username" value={draft.username} maxLength={30} disabled={Boolean(draft.id)} autoComplete="off" onChange={(e) => setDraft({ ...draft, username: e.target.value })} />
              </div>
              <div className="space-y-1">
                <Label htmlFor="tu-role">Role</Label>
                <select
                  id="tu-role"
                  className={selectClass}
                  value={draft.role}
                  onChange={(e) => setDraft({ ...draft, role: e.target.value, permissions: [...(roleOf(e.target.value)?.defaults ?? [])] })}
                >
                  {data.roles.map((r) => (
                    <option key={r.key} value={r.key}>{r.label}</option>
                  ))}
                </select>
              </div>
              <div className="space-y-1">
                <Label htmlFor="tu-password">{draft.id ? "New password (leave empty to keep)" : "Password"}</Label>
                <Input id="tu-password" type="password" autoComplete="new-password" value={draft.password} maxLength={128} onChange={(e) => setDraft({ ...draft, password: e.target.value })} />
              </div>
            </div>

            <fieldset className="space-y-2">
              <legend className="text-xs font-medium text-[var(--color-foreground)]">What this person may open</legend>
              {draft.role === "viewer" && <p className="text-xs text-[var(--color-muted-foreground)]">A view-only person can look at the screens ticked below but cannot add, change or cancel anything.</p>}
              <div className="grid gap-x-6 gap-y-1.5 sm:grid-cols-2">
                {data.permissions
                  .filter((p) => !(draft.role === "viewer" && (p.key === "approve" || p.key === "editOld")))
                  .map((p) => (
                    <label key={p.key} className="flex items-start gap-2 text-sm">
                      <input
                        type="checkbox"
                        className="mt-0.5"
                        checked={draft.permissions.includes(p.key)}
                        onChange={(e) =>
                          setDraft({ ...draft, permissions: e.target.checked ? [...draft.permissions, p.key] : draft.permissions.filter((k) => k !== p.key) })
                        }
                      />
                      <span>{p.label}</span>
                    </label>
                  ))}
              </div>
            </fieldset>

            {data.companies.length > 1 && (
              <fieldset className="space-y-2">
                <legend className="text-xs font-medium text-[var(--color-foreground)]">Companies</legend>
                <label className="flex items-center gap-2 text-sm">
                  <input type="checkbox" checked={draft.allCompanies} onChange={(e) => setDraft({ ...draft, allCompanies: e.target.checked })} />
                  <span>All companies, including ones added later</span>
                </label>
                {!draft.allCompanies && (
                  <div className="grid gap-x-6 gap-y-1.5 sm:grid-cols-2">
                    {data.companies.filter((c) => c.isActive).map((c) => (
                      <label key={c.id} className="flex items-center gap-2 text-sm">
                        <input
                          type="checkbox"
                          checked={draft.companyIds.includes(c.id)}
                          onChange={(e) => setDraft({ ...draft, companyIds: e.target.checked ? [...draft.companyIds, c.id] : draft.companyIds.filter((k) => k !== c.id) })}
                        />
                        <span>{c.name}</span>
                      </label>
                    ))}
                  </div>
                )}
              </fieldset>
            )}

            <div className="flex gap-2">
              <Button onClick={() => void saveDraft()} disabled={busy === "user"}>{busy === "user" ? "Saving…" : draft.id ? "Save changes" : "Add user"}</Button>
              <Button variant="outline" onClick={() => setDraft(null)} disabled={busy === "user"}>Cancel</Button>
            </div>
          </CardContent>
        </Card>
      )}

      {limitDraft && (
        <Card>
          <CardHeader>
            <CardTitle className="text-sm font-semibold">Limits when making a bill</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4 text-sm">
            <p className="text-[var(--color-muted-foreground)]">
              These apply to everyone with that role in this company. A bill beyond a limit is refused, and the person can send it to an approver instead. The owner is never limited.
            </p>
            <div className="grid gap-4 md:grid-cols-2">
              {LIMITED.map((r) => {
                const d = limitDraft[r.key]!;
                const set = (patch: Partial<typeof d>) => setLimitDraft({ ...limitDraft, [r.key]: { ...d, ...patch } });
                return (
                  <div key={r.key} className="space-y-3 rounded-[6px] border border-[var(--color-border)] p-3">
                    <div className="font-medium">{r.label}</div>
                    <div className="space-y-1">
                      <Label htmlFor={`lim-date-${r.key}`}>Earliest date of a new entry</Label>
                      <div className="flex gap-2">
                        <select id={`lim-date-${r.key}`} className={selectClass} value={d.date} onChange={(e) => set({ date: e.target.value })}>
                          <option value="any">Any date</option>
                          <option value="today">Today only</option>
                          <option value="days">Up to some days back</option>
                        </select>
                        {d.date === "days" && <Input aria-label="Days back" className="w-24" inputMode="numeric" value={d.days} onChange={(e) => set({ days: e.target.value })} />}
                      </div>
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor={`lim-price-${r.key}`}>Lowest selling price</Label>
                      <div className="flex gap-2">
                        <select id={`lim-price-${r.key}`} className={selectClass} value={d.price} onChange={(e) => set({ price: e.target.value })}>
                          <option value="none">No limit</option>
                          <option value="cost">Not below cost</option>
                          <option value="under_price">Not more than a percentage under the item&apos;s price</option>
                        </select>
                        {d.price === "under_price" && <Input aria-label="Percentage under the item's price" className="w-24" inputMode="numeric" value={d.pct} onChange={(e) => set({ pct: e.target.value })} />}
                      </div>
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor={`lim-disc-${r.key}`}>Highest discount on a line (%)</Label>
                      <Input id={`lim-disc-${r.key}`} className="w-32" inputMode="numeric" placeholder="No limit" value={d.disc} onChange={(e) => set({ disc: e.target.value })} />
                    </div>
                  </div>
                );
              })}
            </div>
            <Button onClick={() => void saveLimits()} disabled={busy === "limits"}>{busy === "limits" ? "Saving…" : "Save limits"}</Button>
          </CardContent>
        </Card>
      )}

      <Card className="overflow-hidden">
        <CardHeader>
          <CardTitle className="text-sm font-semibold">Companies</CardTitle>
        </CardHeader>
        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Company</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="text-right">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {!data && (
                <TableRow>
                  <TableCell colSpan={3} className="text-center text-sm text-[var(--color-muted-foreground)] py-6">Loading…</TableCell>
                </TableRow>
              )}
              {data?.companies.map((c) => (
                <TableRow key={c.id}>
                  <TableCell className="font-medium">
                    {rename?.id === c.id ? (
                      <span className="flex items-center gap-2">
                        <Input aria-label="Company name" value={rename.name} maxLength={80} onChange={(e) => setRename({ id: c.id, name: e.target.value })} className="max-w-xs" />
                        <Button
                          size="sm"
                          disabled={busy === "rename"}
                          onClick={async () => {
                            const ok = await post("rename", { action: "renameCompany", id: c.id, name: rename.name }, "The company was renamed.");
                            if (ok) window.location.reload();
                          }}
                        >
                          {busy === "rename" ? "Saving…" : "Save"}
                        </Button>
                        <Button size="sm" variant="outline" onClick={() => setRename(null)}>Cancel</Button>
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-2">
                        <Building2 className="h-3.5 w-3.5 text-[var(--color-muted-foreground)]" />
                        {c.name}
                      </span>
                    )}
                  </TableCell>
                  <TableCell>{c.isActive ? <Badge variant="success">In use</Badge> : <Badge variant="neutral">Hidden</Badge>}</TableCell>
                  <TableCell className="text-right whitespace-nowrap">
                    {rename?.id !== c.id && <Button variant="outline" size="sm" onClick={() => setRename({ id: c.id, name: c.name })}>Rename</Button>}{" "}
                    {!c.isMain && (
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() =>
                          setConfirm(
                            c.isActive
                              ? { title: `Hide ${c.name}?`, description: "It disappears from the company list for everyone. Its books are kept and you can show it again here at any time.", label: "Hide company", danger: true, body: { action: "setCompanyActive", id: c.id, isActive: false }, done: `${c.name} is hidden.` }
                              : { title: `Show ${c.name} again?`, description: "It returns to the company list for everyone who has access to it.", label: "Show company", danger: false, body: { action: "setCompanyActive", id: c.id, isActive: true }, done: `${c.name} is back in the company list.` }
                          )
                        }
                      >
                        {c.isActive ? "Hide" : "Show again"}
                      </Button>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
        <CardContent className="border-t border-[var(--color-border)] pt-3">
          <form
            className="flex flex-wrap items-end gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void addCompany();
            }}
          >
            <div className="space-y-1 grow max-w-sm">
              <Label htmlFor="new-company">New company name</Label>
              <Input id="new-company" value={companyName} maxLength={80} onChange={(e) => setCompanyName(e.target.value)} />
            </div>
            <Button type="submit" disabled={busy === "company" || !companyName.trim()}>
              <Plus className="h-3.5 w-3.5" />
              <span>{busy === "company" ? "Adding…" : "Add company"}</span>
            </Button>
          </form>
          <p className="mt-2 text-xs text-[var(--color-muted-foreground)]">
            A new company starts empty with its own accounts, parties, items, bills and settings. The backup in Settings includes every company.
          </p>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-sm font-semibold">Open the books on another computer or phone</CardTitle>
        </CardHeader>
        <CardContent className="space-y-2 text-sm">
          <p className="text-[var(--color-muted-foreground)]">
            While this computer is on and the app is running, any device on the same Wi-Fi or office network can open the same books in its browser. Everyone works on the one set of books kept on this computer, so nothing has to be copied or merged.
          </p>
          {!data ? (
            <p className="text-[var(--color-muted-foreground)]">Loading…</p>
          ) : data.addresses.length === 0 ? (
            <p>This computer is not connected to a network right now.</p>
          ) : (
            <ul className="space-y-1">
              {data.addresses.map((a) => (
                <li key={a} className="font-medium tabular-nums">{a}</li>
              ))}
            </ul>
          )}
          <p className="text-xs text-[var(--color-muted-foreground)]">
            Type the address above into the browser on the other device and sign in. If it does not open, allow the app through this computer&apos;s firewall. The books cannot be opened when this computer is off or away from the network, and they are not copied to the other device.
          </p>
        </CardContent>
      </Card>

      <ConfirmDialog
        open={Boolean(confirm)}
        title={confirm?.title ?? ""}
        description={confirm?.description ?? ""}
        confirmLabel={confirm?.label ?? "Confirm"}
        variant={confirm?.danger ? "danger" : "default"}
        busy={busy === "confirm"}
        onCancel={() => setConfirm(null)}
        onConfirm={async () => {
          if (!confirm) return;
          const hidesCompany = confirm.body.action === "setCompanyActive";
          const ok = await post("confirm", confirm.body, confirm.done);
          setConfirm(null);
          if (ok && hidesCompany) window.location.reload();
        }}
      />
    </div>
  );
}
