"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowLeft, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Input } from "@/components/ui/input";
import { PaginationBar } from "@/components/ui/pagination-bar";
import { SearchCombobox, type ComboboxOption } from "@/components/ui/search-combobox";
import { Select } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { formatDateDDMMYYYY } from "@/lib/accounting/money";

interface PayeeRow {
  id: string;
  payeeName: string;
  upiId: string | null;
  direction: string;
  partyId: string | null;
  partyName: string | null;
  categoryKey: string | null;
  timesConfirmed: number;
  lastUsedAt: string;
  means: string;
}

interface Paged {
  rows: PayeeRow[];
  totalCount: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

interface WordRow {
  key: string;
  label: string;
  words: string[];
  changed: boolean;
}

/**
 * Known payees: who each remembered bank payee is. These answers are used first on every
 * statement, so a wrong one is corrected or removed here.
 */
export function KnownPayeesClient({
  initial,
  initialSearch,
  choices,
  initialWords,
  canChange,
}: {
  initial: Paged;
  initialSearch: string;
  choices: Array<{ key: string; label: string }>;
  initialWords: WordRow[];
  canChange: boolean;
}) {
  const router = useRouter();
  const [search, setSearch] = React.useState(initialSearch);
  const [busy, setBusy] = React.useState<string | null>(null);
  const [msg, setMsg] = React.useState<string | null>(null);
  const [err, setErr] = React.useState<string | null>(null);
  const [toDelete, setToDelete] = React.useState<PayeeRow | null>(null);
  const [editing, setEditing] = React.useState<{ id: string; kind: "party" | "category" | "same"; partyId: string; partyLabel: string; categoryKey: string; sameAs: string } | null>(null);
  const [words, setWords] = React.useState(initialWords);
  const [wordsOpen, setWordsOpen] = React.useState<string | null>(null);
  const [wordsText, setWordsText] = React.useState("");

  const go = (page: number, q = search) => router.push(`/settings/payees?page=${page}${q.trim() ? `&search=${encodeURIComponent(q.trim())}` : ""}`);

  const post = async (key: string, body: Record<string, unknown>, ok: string): Promise<Record<string, unknown> | null> => {
    setBusy(key);
    setMsg(null);
    setErr(null);
    try {
      const res = await fetch("/api/payees", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const data = (await res.json()) as Record<string, unknown>;
      if (!res.ok) {
        setErr((data.error as string) ?? "That could not be saved.");
        return null;
      }
      setMsg(ok);
      router.refresh();
      return data;
    } catch {
      setErr("That could not be saved. Check that the app is running and try again.");
      return null;
    } finally {
      setBusy(null);
    }
  };

  const searchParties = React.useCallback(async (q: string): Promise<ComboboxOption[]> => {
    const res = await fetch(`/api/parties?limit=20&search=${encodeURIComponent(q)}`);
    if (!res.ok) return [];
    const data = (await res.json()) as { parties: Array<{ id: string; name: string }> };
    return data.parties.map((p) => ({ value: p.id, label: p.name }));
  }, []);

  const saveEdit = async () => {
    if (!editing) return;
    if (editing.kind === "same") {
      if (!editing.sameAs) return;
      if (await post(`e-${editing.id}`, { action: "merge", keepId: editing.sameAs, otherId: editing.id }, "Done. Both spellings now mean the same.")) setEditing(null);
      return;
    }
    const answer = editing.kind === "party" ? { kind: "party", partyId: editing.partyId } : { kind: "category", categoryKey: editing.categoryKey };
    if ((editing.kind === "party" && !editing.partyId) || (editing.kind === "category" && !editing.categoryKey)) return;
    if (await post(`e-${editing.id}`, { action: "update", id: editing.id, answer }, "Saved. The next statement will use this.")) setEditing(null);
  };

  return (
    <div className="space-y-4">
      <div>
        <Link href="/settings" className="inline-flex items-center gap-1 text-xs text-[var(--color-muted-foreground)] hover:text-[var(--color-foreground)]">
          <ArrowLeft className="h-3.5 w-3.5" />
          <span>Settings</span>
        </Link>
        <h1 className="mt-1 text-xl font-semibold tracking-tight">Known payees</h1>
        <p className="text-sm text-[var(--color-muted-foreground)]">
          Each time you say who a bank payee is, it is remembered here and used first on your next statement. Correct an entry if it is wrong, or remove it to be asked again.
        </p>
      </div>

      {msg && <div role="status" className="rounded-[6px] border border-[#bbf7d0] bg-[var(--color-success-soft)] px-3 py-2 text-xs text-[var(--color-success)]">{msg}</div>}
      {err && <div role="alert" className="rounded-[6px] border border-[#fecaca] bg-[var(--color-danger-soft)] px-3 py-2 text-xs text-[var(--color-danger)]">{err}</div>}

      <Card className="overflow-hidden">
        <CardHeader className="flex-row flex-wrap items-center justify-between gap-2">
          <CardTitle className="font-semibold text-[var(--color-foreground)]">{initial.totalCount} remembered</CardTitle>
          <form
            className="flex items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              go(1);
            }}
          >
            <Input className="h-8 w-56 text-xs" placeholder="Search a payee, UPI id or party" aria-label="Search known payees" value={search} onChange={(e) => setSearch(e.target.value)} />
            <Button type="submit" size="sm" variant="outline">
              Search
            </Button>
          </form>
        </CardHeader>
        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>As the bank writes it</TableHead>
                <TableHead>UPI id</TableHead>
                <TableHead>Means</TableHead>
                <TableHead className="text-right">Times used</TableHead>
                <TableHead>Last used</TableHead>
                {canChange && <TableHead className="text-right">Change</TableHead>}
              </TableRow>
            </TableHeader>
            <TableBody>
              {initial.rows.length === 0 && (
                <TableRow>
                  <TableCell colSpan={canChange ? 6 : 5} className="py-6 text-center text-xs text-[var(--color-muted-foreground)]">
                    {initialSearch ? "No known payee matches your search." : "Nothing is remembered yet. Answer a payee on a bank statement and it appears here."}
                  </TableCell>
                </TableRow>
              )}
              {initial.rows.map((r) => (
                <React.Fragment key={r.id}>
                  <TableRow>
                    <TableCell className="text-xs font-medium">{r.payeeName}</TableCell>
                    <TableCell className="text-xs font-mono">{r.upiId ?? ""}</TableCell>
                    <TableCell className="text-xs">
                      {r.means}
                      {r.direction !== "both" ? <span className="text-[var(--color-muted-foreground)]"> ({r.direction === "in" ? "money in" : "money out"})</span> : null}
                    </TableCell>
                    <TableCell className="text-right text-xs tabular-nums">{r.timesConfirmed}</TableCell>
                    <TableCell className="text-xs tabular-nums">{formatDateDDMMYYYY(r.lastUsedAt.slice(0, 10))}</TableCell>
                    {canChange && (
                      <TableCell className="text-right whitespace-nowrap">
                        <Button
                          size="sm"
                          variant="ghost"
                          className="h-7 px-2 text-xs"
                          disabled={busy !== null}
                          onClick={() => setEditing({ id: r.id, kind: r.partyId ? "party" : "category", partyId: r.partyId ?? "", partyLabel: r.partyName ?? "", categoryKey: r.categoryKey ?? choices[0]?.key ?? "", sameAs: "" })}
                        >
                          Correct
                        </Button>
                        <Button size="icon" variant="ghost" className="h-7 w-7" disabled={busy !== null} aria-label={`Remove ${r.payeeName}`} onClick={() => setToDelete(r)}>
                          <Trash2 className="h-3.5 w-3.5" />
                        </Button>
                      </TableCell>
                    )}
                  </TableRow>
                  {editing?.id === r.id && (
                    <TableRow>
                      <TableCell colSpan={6} className="bg-[var(--color-surface-muted)]/40">
                        <div className="flex flex-wrap items-end gap-3 py-1 text-xs">
                          <div className="space-y-1">
                            <div className="text-[var(--color-muted-foreground)]">&quot;{r.payeeName}&quot; is</div>
                            <Select className="h-8 text-xs" aria-label="What this payee is" value={editing.kind} onChange={(e) => setEditing({ ...editing, kind: e.target.value as "party" | "category" | "same" })}>
                              <option value="party">A customer or supplier</option>
                              <option value="category">A kind of expense or income</option>
                              <option value="same">The same as another payee in this list</option>
                            </Select>
                          </div>
                          {editing.kind === "party" && (
                            <div className="w-64">
                              <SearchCombobox value={editing.partyId} selectedLabel={editing.partyLabel || undefined} placeholder="Search party..." onSearch={searchParties} onSelect={(val, opt) => setEditing({ ...editing, partyId: val, partyLabel: opt?.label ?? "" })} />
                            </div>
                          )}
                          {editing.kind === "category" && (
                            <Select className="h-8 w-64 text-xs" aria-label="Which kind" value={editing.categoryKey} onChange={(e) => setEditing({ ...editing, categoryKey: e.target.value })}>
                              {choices.map((c) => (
                                <option key={c.key} value={c.key}>
                                  {c.label}
                                </option>
                              ))}
                            </Select>
                          )}
                          {editing.kind === "same" && (
                            <Select className="h-8 w-64 text-xs" aria-label="The same as" value={editing.sameAs} onChange={(e) => setEditing({ ...editing, sameAs: e.target.value })}>
                              <option value="">Choose…</option>
                              {initial.rows
                                .filter((o) => o.id !== r.id)
                                .map((o) => (
                                  <option key={o.id} value={o.id}>
                                    {o.payeeName} ({o.means})
                                  </option>
                                ))}
                            </Select>
                          )}
                          <Button size="sm" className="h-8" disabled={busy !== null} onClick={() => void saveEdit()}>
                            {busy === `e-${r.id}` ? "Saving…" : "Save"}
                          </Button>
                          <Button size="sm" variant="ghost" className="h-8" onClick={() => setEditing(null)}>
                            Cancel
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  )}
                </React.Fragment>
              ))}
            </TableBody>
          </Table>
        </div>
        <PaginationBar page={initial.page} pageSize={initial.pageSize} totalCount={initial.totalCount} totalPages={initial.totalPages} onPageChange={(p) => go(p)} />
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="font-semibold text-[var(--color-foreground)]">Words that tell the app what a line is</CardTitle>
        </CardHeader>
        <CardContent className="space-y-2">
          <p className="text-xs text-[var(--color-muted-foreground)]">
            A bank line that holds one of these words is suggested as that kind of entry (you still confirm it). A word matches only as a whole word. Add the names you see in your own
            statements.
          </p>
          <div className="divide-y divide-[var(--color-border)] rounded-[6px] border border-[var(--color-border)]">
            {words.map((w) => (
              <div key={w.key} className="p-2 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <span className="font-medium">{w.label}</span>
                    {w.changed && <span className="ml-2 text-[var(--color-muted-foreground)]">(your own list)</span>}
                    <div className="truncate text-[var(--color-muted-foreground)]">{w.words.join(", ")}</div>
                  </div>
                  {canChange && wordsOpen !== w.key && (
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-7 text-xs"
                      onClick={() => {
                        setWordsOpen(w.key);
                        setWordsText(w.words.join(", "));
                      }}
                    >
                      Change the words
                    </Button>
                  )}
                </div>
                {wordsOpen === w.key && (
                  <div className="mt-2 space-y-2">
                    <Textarea aria-label={`Words for ${w.label}`} rows={3} value={wordsText} onChange={(e) => setWordsText(e.target.value)} />
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        size="sm"
                        disabled={busy !== null}
                        onClick={async () => {
                          const list = wordsText.split(/[,\n]+/).map((x) => x.trim()).filter(Boolean);
                          const data = await post(`w-${w.key}`, { action: "words", categoryKey: w.key, words: list }, "Saved.");
                          if (data) {
                            setWords(data.words as WordRow[]);
                            setWordsOpen(null);
                          }
                        }}
                      >
                        {busy === `w-${w.key}` ? "Saving…" : "Save"}
                      </Button>
                      {w.changed && (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={busy !== null}
                          onClick={async () => {
                            const data = await post(`w-${w.key}`, { action: "words", categoryKey: w.key, words: null }, "The usual words are back.");
                            if (data) {
                              setWords(data.words as WordRow[]);
                              setWordsOpen(null);
                            }
                          }}
                        >
                          Put the usual words back
                        </Button>
                      )}
                      <Button size="sm" variant="ghost" onClick={() => setWordsOpen(null)}>
                        Cancel
                      </Button>
                    </div>
                  </div>
                )}
              </div>
            ))}
          </div>
        </CardContent>
      </Card>

      <ConfirmDialog
        open={Boolean(toDelete)}
        title="Remove this payee?"
        description={toDelete ? `"${toDelete.payeeName}" will no longer be recognised by itself. Your next statement will ask who it is again. Entries already in your books are not changed.` : ""}
        confirmLabel="Remove"
        variant="danger"
        busy={busy === "delete"}
        onCancel={() => setToDelete(null)}
        onConfirm={async () => {
          if (!toDelete) return;
          await post("delete", { action: "delete", id: toDelete.id }, "Removed.");
          setToDelete(null);
        }}
      />
    </div>
  );
}
