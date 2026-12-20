"use client";

import * as React from "react";
import Link from "next/link";
import { ArrowLeft, Pencil, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";

interface GroupRow {
  id: string;
  name: string;
  nature: string;
  isSystem: number;
  affectsGrossProfit: number;
}

interface LedgerRow {
  id: string;
  name: string;
  groupId: string;
  groupName: string;
  nature: string;
  isSystem: number;
  isPartyLedger: number;
}

interface UnitRow {
  id: string;
  code: string;
  name: string;
  decimalPlaces: number;
}

export function MastersClient({
  initialGroups,
  initialLedgers,
  initialUnits,
}: {
  initialGroups: GroupRow[];
  initialLedgers: LedgerRow[];
  initialUnits: UnitRow[];
}) {
  const [tab, setTab] = React.useState<"ledgers" | "groups" | "units">("ledgers");
  const [groups, setGroups] = React.useState(initialGroups);
  const [ledgers, setLedgers] = React.useState(initialLedgers);
  const [units, setUnits] = React.useState(initialUnits);
  const [msg, setMsg] = React.useState<string | null>(null);
  const [err, setErr] = React.useState<string | null>(null);

  // Ledger form
  const [ledgerId, setLedgerId] = React.useState<string | null>(null);
  const [ledgerName, setLedgerName] = React.useState("");
  const [ledgerGroupId, setLedgerGroupId] = React.useState(initialGroups[0]?.id ?? "");

  // Group form
  const [groupId, setGroupId] = React.useState<string | null>(null);
  const [groupName, setGroupName] = React.useState("");
  const [groupNature, setGroupNature] = React.useState<"asset" | "liability" | "equity" | "income" | "expense">("expense");

  // Unit form
  const [unitId, setUnitId] = React.useState<string | null>(null);
  const [unitCode, setUnitCode] = React.useState("");
  const [unitName, setUnitName] = React.useState("");
  const [unitDecimals, setUnitDecimals] = React.useState("0");

  const reloadAll = async () => {
    const [gRes, lRes, uRes] = await Promise.all([
      fetch("/api/groups", { cache: "no-store" }),
      fetch("/api/accounts?all=true", { cache: "no-store" }),
      fetch("/api/units", { cache: "no-store" }),
    ]);
    if (gRes.ok) setGroups((await gRes.json()).groups ?? []);
    if (lRes.ok) setLedgers((await lRes.json()).accounts ?? []);
    if (uRes.ok) setUnits((await uRes.json()).units ?? []);
  };

  const saveLedger = async (e: React.FormEvent) => {
    e.preventDefault();
    setMsg(null);
    setErr(null);
    const res = await fetch(ledgerId ? `/api/accounts/${ledgerId}` : "/api/accounts", {
      method: ledgerId ? "PATCH" : "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: ledgerName, groupId: ledgerGroupId }),
    });
    const data = await res.json();
    if (!res.ok) {
      setErr(data.error ?? "Failed to save ledger.");
      return;
    }
    setLedgerId(null);
    setLedgerName("");
    setMsg("Ledger saved.");
    await reloadAll();
  };

  const saveGroup = async (e: React.FormEvent) => {
    e.preventDefault();
    setMsg(null);
    setErr(null);
    const res = await fetch(groupId ? `/api/groups/${groupId}` : "/api/groups", {
      method: groupId ? "PATCH" : "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: groupName, nature: groupNature }),
    });
    const data = await res.json();
    if (!res.ok) {
      setErr(data.error ?? "Failed to save group.");
      return;
    }
    setGroupId(null);
    setGroupName("");
    setMsg("Group saved.");
    await reloadAll();
  };

  const saveUnit = async (e: React.FormEvent) => {
    e.preventDefault();
    setMsg(null);
    setErr(null);
    const res = await fetch(unitId ? `/api/units/${unitId}` : "/api/units", {
      method: unitId ? "PATCH" : "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        code: unitCode,
        name: unitName,
        decimalPlaces: Number.parseInt(unitDecimals, 10) || 0,
      }),
    });
    const data = await res.json();
    if (!res.ok) {
      setErr(data.error ?? "Failed to save unit.");
      return;
    }
    setUnitId(null);
    setUnitCode("");
    setUnitName("");
    setUnitDecimals("0");
    setMsg("Unit saved.");
    await reloadAll();
  };

  return (
    <div className="space-y-4">
      <div>
        <Link
          href="/settings"
          className="inline-flex items-center gap-1 text-xs text-[var(--color-muted-foreground)] hover:text-[var(--color-foreground)]"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          <span>Back to Settings</span>
        </Link>
        <h1 className="text-xl font-semibold tracking-tight mt-1">Ledgers, Groups &amp; Units</h1>
        <p className="text-sm text-[var(--color-muted-foreground)]">
          Create and edit accounting ledgers, account groups, and stock units.
        </p>
      </div>

      <div className="flex gap-1.5">
        <Button size="sm" variant={tab === "ledgers" ? "default" : "outline"} onClick={() => setTab("ledgers")}>Ledgers ({ledgers.length})</Button>
        <Button size="sm" variant={tab === "groups" ? "default" : "outline"} onClick={() => setTab("groups")}>Groups ({groups.length})</Button>
        <Button size="sm" variant={tab === "units" ? "default" : "outline"} onClick={() => setTab("units")}>Units ({units.length})</Button>
      </div>

      {msg && <div className="rounded-[6px] border border-[#bbf7d0] bg-[var(--color-success-soft)] px-3 py-2 text-xs text-[var(--color-success)]">{msg}</div>}
      {err && <div className="rounded-[6px] border border-[#fecaca] bg-[var(--color-danger-soft)] px-3 py-2 text-xs text-[var(--color-danger)]">{err}</div>}

      {tab === "ledgers" && (
        <Card className="overflow-hidden">
          <CardHeader><CardTitle className="font-semibold text-[var(--color-foreground)]">{ledgerId ? "Edit Ledger" : "New Ledger"}</CardTitle></CardHeader>
          <CardContent className="space-y-3">
            <form onSubmit={saveLedger} className="flex flex-wrap items-end gap-2">
              <div className="space-y-1 flex-1 min-w-[200px]">
                <Label htmlFor="ldg-name">Ledger name</Label>
                <Input id="ldg-name" required value={ledgerName} onChange={(e) => setLedgerName(e.target.value)} />
              </div>
              <div className="space-y-1 min-w-[200px]">
                <Label htmlFor="ldg-group">Group</Label>
                <Select id="ldg-group" value={ledgerGroupId} onChange={(e) => setLedgerGroupId(e.target.value)}>
                  {groups.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
                </Select>
              </div>
              <Button type="submit" size="sm"><Plus className="h-3.5 w-3.5" /><span>{ledgerId ? "Update" : "Add Ledger"}</span></Button>
              {ledgerId && <Button type="button" size="sm" variant="outline" onClick={() => { setLedgerId(null); setLedgerName(""); }}>Cancel</Button>}
            </form>
          </CardContent>
          <Table>
            <TableHeader><TableRow><TableHead>Name</TableHead><TableHead>Group</TableHead><TableHead>Nature</TableHead><TableHead className="text-right">Action</TableHead></TableRow></TableHeader>
            <TableBody>
              {ledgers.map((l) => (
                <TableRow key={l.id}>
                  <TableCell className="font-medium">{l.name}</TableCell>
                  <TableCell className="text-xs">{l.groupName}</TableCell>
                  <TableCell className="capitalize text-xs">{l.nature}</TableCell>
                  <TableCell className="text-right">
                    <Button size="sm" variant="ghost" onClick={() => { setLedgerId(l.id); setLedgerName(l.name); setLedgerGroupId(l.groupId); }}>
                      <Pencil className="h-3.5 w-3.5" />
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      )}

      {tab === "groups" && (
        <Card className="overflow-hidden">
          <CardHeader><CardTitle className="font-semibold text-[var(--color-foreground)]">{groupId ? "Edit Group" : "New Account Group"}</CardTitle></CardHeader>
          <CardContent className="space-y-3">
            <form onSubmit={saveGroup} className="flex flex-wrap items-end gap-2">
              <div className="space-y-1 flex-1 min-w-[200px]">
                <Label htmlFor="grp-name">Group name</Label>
                <Input id="grp-name" required value={groupName} onChange={(e) => setGroupName(e.target.value)} />
              </div>
              <div className="space-y-1 min-w-[160px]">
                <Label htmlFor="grp-nature">Nature</Label>
                <Select id="grp-nature" value={groupNature} onChange={(e) => setGroupNature(e.target.value as typeof groupNature)}>
                  <option value="asset">Asset</option>
                  <option value="liability">Liability</option>
                  <option value="equity">Equity</option>
                  <option value="income">Income</option>
                  <option value="expense">Expense</option>
                </Select>
              </div>
              <Button type="submit" size="sm"><Plus className="h-3.5 w-3.5" /><span>{groupId ? "Update" : "Add Group"}</span></Button>
              {groupId && <Button type="button" size="sm" variant="outline" onClick={() => { setGroupId(null); setGroupName(""); }}>Cancel</Button>}
            </form>
          </CardContent>
          <Table>
            <TableHeader><TableRow><TableHead>Name</TableHead><TableHead>Nature</TableHead><TableHead>Type</TableHead><TableHead className="text-right">Action</TableHead></TableRow></TableHeader>
            <TableBody>
              {groups.map((g) => (
                <TableRow key={g.id}>
                  <TableCell className="font-medium">{g.name}</TableCell>
                  <TableCell className="capitalize text-xs">{g.nature}</TableCell>
                  <TableCell><Badge variant="neutral">{g.isSystem === 1 ? "Standard" : "Custom"}</Badge></TableCell>
                  <TableCell className="text-right">
                    <Button size="sm" variant="ghost" onClick={() => { setGroupId(g.id); setGroupName(g.name); setGroupNature(g.nature as typeof groupNature); }}>
                      <Pencil className="h-3.5 w-3.5" />
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      )}

      {tab === "units" && (
        <Card className="overflow-hidden">
          <CardHeader><CardTitle className="font-semibold text-[var(--color-foreground)]">{unitId ? "Edit Unit" : "New Stock Unit"}</CardTitle></CardHeader>
          <CardContent className="space-y-3">
            <form onSubmit={saveUnit} className="flex flex-wrap items-end gap-2">
              <div className="space-y-1 w-28">
                <Label htmlFor="unt-code">Code</Label>
                <Input id="unt-code" required value={unitCode} onChange={(e) => setUnitCode(e.target.value.toUpperCase())} placeholder="e.g. CTN" />
              </div>
              <div className="space-y-1 flex-1 min-w-[180px]">
                <Label htmlFor="unt-name">Name</Label>
                <Input id="unt-name" required value={unitName} onChange={(e) => setUnitName(e.target.value)} placeholder="e.g. Carton" />
              </div>
              <div className="space-y-1 w-28">
                <Label htmlFor="unt-dec">Decimals</Label>
                <Input id="unt-dec" type="number" min={0} max={3} value={unitDecimals} onChange={(e) => setUnitDecimals(e.target.value)} />
              </div>
              <Button type="submit" size="sm"><Plus className="h-3.5 w-3.5" /><span>{unitId ? "Update" : "Add Unit"}</span></Button>
              {unitId && <Button type="button" size="sm" variant="outline" onClick={() => { setUnitId(null); setUnitCode(""); setUnitName(""); }}>Cancel</Button>}
            </form>
          </CardContent>
          <Table>
            <TableHeader><TableRow><TableHead>Code</TableHead><TableHead>Name</TableHead><TableHead className="text-right">Decimals</TableHead><TableHead className="text-right">Action</TableHead></TableRow></TableHeader>
            <TableBody>
              {units.map((u) => (
                <TableRow key={u.id}>
                  <TableCell className="font-mono font-medium">{u.code}</TableCell>
                  <TableCell>{u.name}</TableCell>
                  <TableCell className="text-right tabular-nums">{u.decimalPlaces}</TableCell>
                  <TableCell className="text-right">
                    <Button size="sm" variant="ghost" onClick={() => { setUnitId(u.id); setUnitCode(u.code); setUnitName(u.name); setUnitDecimals(String(u.decimalPlaces)); }}>
                      <Pencil className="h-3.5 w-3.5" />
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      )}
    </div>
  );
}
