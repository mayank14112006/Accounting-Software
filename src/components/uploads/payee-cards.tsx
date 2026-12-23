"use client";

import * as React from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { SearchCombobox, type ComboboxOption } from "@/components/ui/search-combobox";
import { formatDateDDMMYYYY, formatINR, parseRupeesToPaise } from "@/lib/accounting/money";

/**
 * A bank statement as one card per payee. The user answers "Who is this?" once for each payee;
 * the app turns the answer into the right entry for every line and remembers it.
 * No account names, voucher types or debit and credit appear here.
 */

type Answer =
  | { kind: "party"; partyId: string; refund?: boolean }
  | { kind: "new_party"; role: "customer" | "supplier"; name: string }
  | { kind: "staff"; name: string; advance?: boolean }
  | { kind: "category"; categoryKey: string; otherBankAccountId?: string | null; interestPaise?: number | null }
  | { kind: "rule" }
  | { kind: "later" };

interface Group {
  key: string;
  payeeName: string;
  upiId: string | null;
  channel: string;
  lineCount: number;
  pendingCount: number;
  inPaise: number;
  outPaise: number;
  firstDate: string;
  lastDate: string;
  lines: Array<{ id: string; txnDate: string; narration: string; debitPaise: number; creditPaise: number; reviewStatus: string }>;
  status: "same" | "suggested" | "ask" | "later" | "done";
  suggestion: Answer | null;
  suggestionText: string | null;
  reason: string | null;
  question: string | null;
}

interface Summary {
  payees: number;
  same: number;
  suggested: number;
  ask: number;
  done: number;
  duplicateLines: number;
}

interface Choice {
  key: string;
  label: string;
  direction: string;
  expense: boolean;
}

type Who = "customer" | "supplier" | "expense" | "walk_in" | "own" | "loan" | "tax" | "move" | "staff" | "other_in" | "later";

const WHO_LABEL: Record<Who, string> = {
  customer: "A customer (they pay me)",
  supplier: "A supplier (I pay them)",
  expense: "A business expense",
  walk_in: "Walk-in sales (many small customers I do not track by name)",
  own: "My own money",
  loan: "A loan",
  tax: "Tax paid",
  move: "A transfer between my own accounts, or cash",
  staff: "Staff (salary or advance)",
  other_in: "Interest, a deposit, or a card machine collection",
  later: "Not sure, decide later",
};

const STATUS_LABEL: Record<Group["status"], string> = {
  ask: "Needs your answer",
  suggested: "Suggested",
  same: "Same as last time",
  later: "Decide later",
  done: "Answered",
};

export function PayeeCards({
  batchId,
  canAnswer,
  refreshKey,
  onChanged,
}: {
  batchId: string;
  /** False once the statement is posted or undone: the cards are shown but cannot be answered. */
  canAnswer: boolean;
  /** Changes when the lines were changed elsewhere (posted, undone), so the cards are fetched again. */
  refreshKey: number;
  /** Called after an answer, so the screen's counts and Post button follow. */
  onChanged: () => void;
}) {
  const [groups, setGroups] = React.useState<Group[] | null>(null);
  const [summary, setSummary] = React.useState<Summary | null>(null);
  const [choices, setChoices] = React.useState<Choice[]>([]);
  const [error, setError] = React.useState<string | null>(null);
  const [message, setMessage] = React.useState<string | null>(null);
  const [busyKey, setBusyKey] = React.useState<string | null>(null);
  const [openKey, setOpenKey] = React.useState<string | null>(null);
  const [show, setShow] = React.useState<"todo" | "ask" | "suggested" | "same" | "done">("todo");
  const [banks, setBanks] = React.useState<Array<{ id: string; bankName: string }>>([]);
  const [autoPost, setAutoPost] = React.useState(false);
  const [autoPosted, setAutoPosted] = React.useState<{ posted: number; payees: number } | null>(null);
  const [savingAuto, setSavingAuto] = React.useState(false);

  const toggleAutoPost = async (on: boolean) => {
    setSavingAuto(true);
    setError(null);
    try {
      const res = await fetch("/api/payees", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "autoPost", on }) });
      const data = await res.json();
      if (!res.ok) setError(data.error ?? "That could not be saved.");
      else {
        setAutoPost(Boolean(data.autoPost));
        setMessage(on ? "Switched on. From your next statement, payees you have already answered are posted by themselves and shown here as a summary." : "Switched off. Nothing is posted until you press Post.");
      }
    } catch {
      setError("That could not be saved. Check that the app is running and try again.");
    } finally {
      setSavingAuto(false);
    }
  };

  const load = React.useCallback(async () => {
    try {
      const res = await fetch(`/api/uploads/${batchId}/payees`, { cache: "no-store" });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error ?? "The payees of this statement could not be loaded.");
        return;
      }
      setGroups(data.groups as Group[]);
      setSummary(data.summary as Summary);
      setChoices(data.choices as Choice[]);
      setAutoPost(Boolean(data.autoPost));
      setAutoPosted((data.autoPosted as { posted: number; payees: number } | null) ?? null);
    } catch {
      setError("The payees of this statement could not be loaded. Check that the app is running and try again.");
    }
  }, [batchId]);

  React.useEffect(() => {
    void load();
  }, [load, refreshKey]);

  React.useEffect(() => {
    let current = true;
    void fetch("/api/bank-accounts")
      .then((r) => (r.ok ? r.json() : { bankAccounts: [] }))
      .then((d: { bankAccounts: Array<{ id: string; bankName: string }> }) => current && setBanks(d.bankAccounts))
      .catch(() => {});
    return () => {
      current = false;
    };
  }, []);

  const send = async (key: string, body: Record<string, unknown>, done: (data: { result: Record<string, number | string | null> }) => string) => {
    if (busyKey) return;
    setBusyKey(key);
    setError(null);
    setMessage(null);
    try {
      const res = await fetch(`/api/uploads/${batchId}/payees`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error ?? "That could not be saved.");
        return;
      }
      setGroups(data.groups as Group[]);
      setSummary(data.summary as Summary);
      setMessage(done(data));
      setOpenKey(null);
      onChanged();
    } catch {
      setError("That could not be saved. Check that the app is running and try again.");
    } finally {
      setBusyKey(null);
    }
  };

  const answer = (g: Group, a: Answer) =>
    send(g.key, { action: "answer", key: g.key, answer: a }, (d) => {
      const n = Number(d.result.appliedLines ?? 0);
      const left = Number(d.result.leftLines ?? 0);
      if (a.kind === "later") return `${g.payeeName}: left for later.`;
      return `${g.payeeName}: applied to ${n} line${n === 1 ? "" : "s"}${d.result.createdPartyId ? ", and added to your parties" : ""}.${left > 0 ? ` ${left} line${left === 1 ? "" : "s"} going the other way still need${left === 1 ? "s" : ""} an answer.` : ""}`;
    });

  if (error && !groups) {
    return (
      <div role="alert" className="rounded-[6px] border border-[#fecaca] bg-[var(--color-danger-soft)] px-3 py-2 text-xs text-[var(--color-danger)]">
        {error}
      </div>
    );
  }
  if (!groups || !summary) return <div className="py-8 text-center text-xs text-[var(--color-muted-foreground)]">Reading who each line is from…</div>;

  const visible = groups.filter((g) =>
    show === "todo" ? g.status === "ask" || g.status === "suggested" || g.status === "later" || g.status === "same" : show === "ask" ? g.status === "ask" || g.status === "later" : g.status === show
  );

  return (
    <div className="space-y-3">
      <Card className="p-3 space-y-2">
        <div className="text-sm">
          <strong className="tabular-nums">{summary.payees}</strong> payee{summary.payees === 1 ? "" : "s"}:{" "}
          <span className="tabular-nums">{summary.same}</span> same as last time, <span className="tabular-nums">{summary.suggested}</span> suggested,{" "}
          <span className="tabular-nums">{summary.ask}</span> need your answer
          {summary.done > 0 ? (
            <>
              , <span className="tabular-nums">{summary.done}</span> answered
            </>
          ) : null}
          .
        </div>
        {summary.duplicateLines > 0 && (
          <div className="text-xs text-[var(--color-muted-foreground)]">
            {summary.duplicateLines} line{summary.duplicateLines === 1 ? " was" : "s were"} already entered from an earlier statement and {summary.duplicateLines === 1 ? "is" : "are"} left out.
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2">
          {canAnswer && (
            <Button size="sm" disabled={summary.same === 0 || busyKey !== null} onClick={() => void send("__same", { action: "approveSame" }, (d) => `Approved ${d.result.approvedPayees} payee(s), ${d.result.approvedLines} line(s). Nothing is entered in your books until you post.`)}>
              {busyKey === "__same" ? "Approving…" : `Approve all that are the same as last time (${summary.same})`}
            </Button>
          )}
          <Button size="sm" variant="outline" disabled={summary.suggested === 0} onClick={() => setShow("suggested")}>
            Review suggested ({summary.suggested})
          </Button>
          <div className="ml-auto flex flex-wrap items-center gap-1">
            {(
              [
                ["todo", "To do"],
                ["ask", `Need your answer (${summary.ask})`],
                ["suggested", `Suggested (${summary.suggested})`],
                ["same", `Same as last time (${summary.same})`],
                ["done", `Answered (${summary.done})`],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                aria-pressed={show === key}
                onClick={() => setShow(key)}
                className={`rounded-[6px] border px-2 py-1 text-xs ${show === key ? "border-[var(--color-primary)] bg-[var(--color-primary-soft)] text-[var(--color-primary)]" : "border-[var(--color-border)] text-[var(--color-muted-foreground)]"}`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
        {autoPosted && autoPosted.posted > 0 && (
          <div className="rounded-[6px] bg-[var(--color-primary-soft)] px-3 py-2 text-xs">
            {autoPosted.posted} line{autoPosted.posted === 1 ? "" : "s"} from {autoPosted.payees} payee{autoPosted.payees === 1 ? "" : "s"} you had already answered {autoPosted.posted === 1 ? "was" : "were"} posted by
            {autoPosted.posted === 1 ? " itself" : " themselves"} when this statement was uploaded. &quot;Undo import&quot; at the top takes them back in one press.
          </div>
        )}
        {canAnswer && (
          <label className="flex items-start gap-2 text-xs text-[var(--color-muted-foreground)]">
            <input type="checkbox" className="mt-0.5" checked={autoPost} disabled={savingAuto} onChange={(e) => void toggleAutoPost(e.target.checked)} />
            <span>
              Post known payees by themselves and show me a summary. Only payees you have answered before are posted this way; suggestions always wait for you. One press on &quot;Undo import&quot; takes a
              statement back.
            </span>
          </label>
        )}
      </Card>

      {message && (
        <div role="status" className="rounded-[6px] border border-[#bbf7d0] bg-[var(--color-success-soft)] px-3 py-2 text-xs text-[var(--color-success)]">
          {message}
        </div>
      )}
      {error && (
        <div role="alert" className="rounded-[6px] border border-[#fecaca] bg-[var(--color-danger-soft)] px-3 py-2 text-xs text-[var(--color-danger)]">
          {error}
        </div>
      )}

      {visible.length === 0 && (
        <div className="py-8 text-center text-xs text-[var(--color-muted-foreground)]">
          {show === "todo" ? "Every payee has been answered. You can post the statement now." : "Nothing here."}
        </div>
      )}

      <div className="space-y-2">
        {visible.map((g) => (
          <PayeeCard
            key={g.key}
            group={g}
            choices={choices}
            banks={banks}
            canAnswer={canAnswer && g.pendingCount > 0}
            busy={busyKey === g.key}
            anyBusy={busyKey !== null}
            open={openKey === g.key}
            onToggle={() => setOpenKey(openKey === g.key ? null : g.key)}
            onAnswer={(a) => void answer(g, a)}
          />
        ))}
      </div>
    </div>
  );
}

function PayeeCard({
  group: g,
  choices,
  banks,
  canAnswer,
  busy,
  anyBusy,
  open,
  onToggle,
  onAnswer,
}: {
  group: Group;
  choices: Choice[];
  banks: Array<{ id: string; bankName: string }>;
  canAnswer: boolean;
  busy: boolean;
  anyBusy: boolean;
  open: boolean;
  onToggle: () => void;
  onAnswer: (a: Answer) => void;
}) {
  const moneyIn = g.inPaise >= g.outPaise;
  const [linesOpen, setLinesOpen] = React.useState(false);
  const [who, setWho] = React.useState<Who | "">("");
  const [partyId, setPartyId] = React.useState("");
  const [partyLabel, setPartyLabel] = React.useState("");
  // Banks write names in capitals; a new party is offered with ordinary capital letters.
  const [newName, setNewName] = React.useState(() =>
    g.payeeName === g.payeeName.toUpperCase()
      ? g.payeeName.toLowerCase().replace(/\b[a-z]/g, (ch) => ch.toUpperCase()).replace(/\b(Of|And|The)\b/g, (w, _x, at: number) => (at === 0 ? w : w.toLowerCase()))
      : g.payeeName
  );
  const [useNew, setUseNew] = React.useState(true);
  const [categoryKey, setCategoryKey] = React.useState("");
  const [bankId, setBankId] = React.useState("");
  const [interest, setInterest] = React.useState("");
  const [advance, setAdvance] = React.useState(false);

  const searchParties = React.useCallback(async (q: string): Promise<ComboboxOption[]> => {
    const res = await fetch(`/api/parties?limit=20&search=${encodeURIComponent(q)}`);
    if (!res.ok) return [];
    const data = (await res.json()) as { parties: Array<{ id: string; name: string; type?: string }> };
    return data.parties.map((p) => ({ value: p.id, label: p.name, sublabel: p.type === "supplier" ? "Supplier" : p.type === "customer" ? "Customer" : undefined }));
  }, []);

  const dirOk = (c: Choice) => c.direction === "both" || c.direction === (moneyIn ? "in" : "out");
  const pick = (keys: string[]) => choices.filter((c) => keys.includes(c.key) && dirOk(c));
  const subChoices: Choice[] =
    who === "expense"
      ? choices.filter((c) => c.expense)
      : who === "own"
        ? pick(["owner_in", "owner_out"])
        : who === "loan"
          ? pick(["loan_taken", "loan_repaid", "loan_interest", "loan_given"])
          : who === "tax"
            ? pick(["tax_gst", "tax_tds", "tax_income", "tax_pf"])
            : who === "move"
              ? pick(["own_transfer", "cash_withdrawn", "cash_deposited"])
              : who === "other_in"
                ? pick(["interest_received", "fixed_deposit", "card_settlement", "reversal"])
                : [];
  const chosenCategory = subChoices.find((c) => c.key === categoryKey)?.key ?? subChoices[0]?.key ?? "";
  // The questions offered depend on which way the money went.
  const whoOptions: Who[] = moneyIn
    ? ["customer", "walk_in", "own", "loan", "supplier", "move", "other_in", "later"]
    : ["supplier", "expense", "staff", "own", "loan", "tax", "move", "customer", "later"];

  const refundOf = (role: "customer" | "supplier") => (role === "customer" && !moneyIn) || (role === "supplier" && moneyIn);
  const build = (): Answer | null => {
    if (who === "later") return { kind: "later" };
    if (who === "walk_in") return { kind: "category", categoryKey: "walk_in_sales" };
    if (who === "customer" || who === "supplier") {
      if (useNew) return newName.trim() ? { kind: "new_party", role: who, name: newName.trim() } : null;
      return partyId ? { kind: "party", partyId, refund: true } : null;
    }
    if (who === "staff") return newName.trim() ? { kind: "staff", name: newName.trim(), advance } : null;
    if (!chosenCategory) return null;
    if (chosenCategory === "own_transfer") return bankId ? { kind: "category", categoryKey: chosenCategory, otherBankAccountId: bankId } : null;
    if (chosenCategory === "loan_repaid" && interest.trim()) return { kind: "category", categoryKey: chosenCategory, interestPaise: parseRupeesToPaise(interest) };
    return { kind: "category", categoryKey: chosenCategory };
  };
  const built = who ? build() : null;

  return (
    <Card className="p-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-semibold break-words">{g.payeeName}</span>
            <Badge variant={g.status === "ask" ? "warning" : g.status === "done" ? "success" : "neutral"}>{STATUS_LABEL[g.status]}</Badge>
          </div>
          <div className="mt-0.5 text-xs text-[var(--color-muted-foreground)]">
            {g.lineCount} line{g.lineCount === 1 ? "" : "s"}
            {g.inPaise > 0 ? (
              <>
                {" · "}Money in <span className="tabular-nums-money text-[var(--color-success)]">{formatINR(g.inPaise)}</span>
              </>
            ) : null}
            {g.outPaise > 0 ? (
              <>
                {" · "}Money out <span className="tabular-nums-money text-[var(--color-danger)]">{formatINR(g.outPaise)}</span>
              </>
            ) : null}
            {" · "}
            {g.firstDate === g.lastDate ? formatDateDDMMYYYY(g.firstDate) : `${formatDateDDMMYYYY(g.firstDate)} to ${formatDateDDMMYYYY(g.lastDate)}`}
            {g.upiId ? ` · ${g.upiId}` : ""}
          </div>
        </div>
        <button type="button" className="inline-flex items-center gap-1 text-xs text-[var(--color-primary)] hover:underline" aria-expanded={linesOpen} onClick={() => setLinesOpen(!linesOpen)}>
          {linesOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
          <span>{linesOpen ? "Hide the lines" : `Show the ${g.lineCount === 1 ? "line" : `${g.lineCount} lines`}`}</span>
        </button>
      </div>

      {linesOpen && (
        <div className="mt-2 overflow-x-auto rounded-[6px] border border-[var(--color-border)]">
          <table className="w-full min-w-[420px] text-xs">
            <thead className="bg-[var(--color-surface-muted)] text-left text-[var(--color-muted-foreground)]">
              <tr>
                <th className="px-2 py-1 w-24">Date</th>
                <th className="px-2 py-1">As written by the bank</th>
                <th className="px-2 py-1 w-28 text-right">Money in</th>
                <th className="px-2 py-1 w-28 text-right">Money out</th>
              </tr>
            </thead>
            <tbody>
              {g.lines.map((l) => (
                <tr key={l.id} className="border-t border-[var(--color-border)]">
                  <td className="px-2 py-1 tabular-nums">{formatDateDDMMYYYY(l.txnDate)}</td>
                  <td className="px-2 py-1 break-all">{l.narration}</td>
                  <td className="px-2 py-1 text-right tabular-nums-money">{l.creditPaise > 0 ? formatINR(l.creditPaise, { showSymbol: false }) : ""}</td>
                  <td className="px-2 py-1 text-right tabular-nums-money">{l.debitPaise > 0 ? formatINR(l.debitPaise, { showSymbol: false }) : ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {canAnswer && (
        <div className="mt-2 space-y-2">
          {g.question && <div className="rounded-[6px] bg-[var(--color-warning-soft)] px-3 py-2 text-xs font-medium">{g.question}</div>}
          {g.suggestion && g.suggestionText && !open && (
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span>
                {g.status === "same" ? "Last time this was" : "This looks like"}: <strong>{g.suggestionText}</strong>
                {g.reason && g.status !== "same" ? <span className="text-[var(--color-muted-foreground)]"> ({g.reason})</span> : null}
              </span>
              <Button
                size="sm"
                className="h-7 text-xs"
                disabled={anyBusy}
                onClick={() => onAnswer(g.suggestion!.kind === "party" && g.question ? { ...(g.suggestion as Extract<Answer, { kind: "party" }>), refund: true } : g.suggestion!)}
              >
                {busy ? "Saving…" : g.question ? "Yes, it is a refund" : "Yes, that is right"}
              </Button>
              <Button size="sm" variant="outline" className="h-7 text-xs" disabled={anyBusy} onClick={onToggle}>
                Something else
              </Button>
            </div>
          )}
          {!g.suggestion && !open && (
            <Button size="sm" className="h-7 text-xs" disabled={anyBusy} onClick={onToggle}>
              Who is this?
            </Button>
          )}

          {open && (
            <div className="rounded-[6px] border border-[var(--color-border)] bg-[var(--color-surface-muted)]/40 p-3 space-y-2">
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label htmlFor={`who-${g.key}`}>Who is this?</Label>
                  <Select
                    id={`who-${g.key}`}
                    value={who}
                    onChange={(e) => {
                      setWho(e.target.value as Who);
                      setCategoryKey("");
                    }}
                  >
                    <option value="">Choose…</option>
                    {whoOptions.map((w) => (
                      <option key={w} value={w}>
                        {WHO_LABEL[w]}
                      </option>
                    ))}
                  </Select>
                </div>

                {(who === "customer" || who === "supplier") && (
                  <div className="space-y-1">
                    <Label>{who === "customer" ? "Which customer" : "Which supplier"}</Label>
                    <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
                      <label className="inline-flex items-center gap-1.5">
                        <input type="radio" name={`np-${g.key}`} checked={useNew} onChange={() => setUseNew(true)} />
                        <span>New {who}</span>
                      </label>
                      <label className="inline-flex items-center gap-1.5">
                        <input type="radio" name={`np-${g.key}`} checked={!useNew} onChange={() => setUseNew(false)} />
                        <span>One already in my books</span>
                      </label>
                    </div>
                    {useNew ? (
                      <Input aria-label={`Name of the new ${who}`} value={newName} onChange={(e) => setNewName(e.target.value)} />
                    ) : (
                      <SearchCombobox
                        value={partyId}
                        selectedLabel={partyLabel || undefined}
                        placeholder={`Search ${who}...`}
                        onSearch={searchParties}
                        onSelect={(val, opt) => {
                          setPartyId(val);
                          setPartyLabel(opt?.label ?? "");
                        }}
                      />
                    )}
                    <div className="text-[11px] text-[var(--color-muted-foreground)]">
                      {refundOf(who)
                        ? `Money ${moneyIn ? "came in from a supplier" : "went out to a customer"}: this is recorded as a refund.`
                        : useNew
                          ? `It is added to your parties when you save this answer.`
                          : who === "customer"
                            ? "Their oldest unpaid bills are settled first; anything extra is kept as an advance."
                            : "Your oldest unpaid bills from them are settled first; anything extra is kept as an advance."}
                    </div>
                  </div>
                )}

                {who === "staff" && (
                  <div className="space-y-1">
                    <Label htmlFor={`staff-${g.key}`}>Staff member&apos;s name</Label>
                    <Input id={`staff-${g.key}`} value={newName} onChange={(e) => setNewName(e.target.value)} />
                    <label className="inline-flex items-center gap-1.5 text-xs">
                      <input type="checkbox" checked={advance} onChange={(e) => setAdvance(e.target.checked)} />
                      <span>This is an advance, not salary</span>
                    </label>
                  </div>
                )}

                {subChoices.length > 0 && (
                  <div className="space-y-1">
                    <Label htmlFor={`cat-${g.key}`}>{who === "expense" ? "What kind of expense" : "Which one"}</Label>
                    <Select id={`cat-${g.key}`} value={chosenCategory} onChange={(e) => setCategoryKey(e.target.value)}>
                      {subChoices.map((c) => (
                        <option key={c.key} value={c.key}>
                          {c.label}
                        </option>
                      ))}
                    </Select>
                    {chosenCategory === "own_transfer" && (
                      <>
                        <Label htmlFor={`bank-${g.key}`}>Which of your accounts {moneyIn ? "did it come from" : "did it go to"}</Label>
                        <Select id={`bank-${g.key}`} value={bankId} onChange={(e) => setBankId(e.target.value)}>
                          <option value="">Choose…</option>
                          {banks.map((b) => (
                            <option key={b.id} value={b.id}>
                              {b.bankName}
                            </option>
                          ))}
                        </Select>
                        <div className="text-[11px] text-[var(--color-muted-foreground)]">If you also upload that account&apos;s statement, this transfer is entered only once.</div>
                      </>
                    )}
                    {chosenCategory === "loan_repaid" && g.pendingCount === 1 && (
                      <>
                        <Label htmlFor={`int-${g.key}`}>How much of this EMI is interest (leave empty if you do not know)</Label>
                        <Input id={`int-${g.key}`} className="tabular-nums-money" inputMode="decimal" value={interest} onChange={(e) => setInterest(e.target.value)} />
                      </>
                    )}
                  </div>
                )}
                {who !== "" && subChoices.length === 0 && who !== "customer" && who !== "supplier" && who !== "staff" && who !== "walk_in" && who !== "later" && (
                  <div className="pt-5 text-xs text-[var(--color-muted-foreground)]">Nothing of this kind fits money going this way. Choose another answer.</div>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button size="sm" disabled={!built || anyBusy} onClick={() => built && onAnswer(built)}>
                  {busy ? "Saving…" : `Save for ${g.pendingCount === 1 ? "this line" : `all ${g.pendingCount} lines`}`}
                </Button>
                <Button size="sm" variant="ghost" disabled={anyBusy} onClick={onToggle}>
                  Cancel
                </Button>
                <span className="text-[11px] text-[var(--color-muted-foreground)]">Your answer is remembered for this payee on later statements.</span>
              </div>
            </div>
          )}
        </div>
      )}
    </Card>
  );
}
