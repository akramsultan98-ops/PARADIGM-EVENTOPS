"use client";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Camera, Check, Copy, Loader2, Plus, Trash2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Field, Input, NativeSelect } from "@/components/ui/input";
import { toast } from "@/components/ui/toast";
import { copyCrewDayAction, decideExpenseAction, deleteCrewDayAction, deleteExpenseAction, recordExpenseAction, saveCrewDayAction, setPerDiemRateAction } from "@/server/actions/daily-ops";
import { uploadDocumentAction } from "@/server/actions/documents";
import { EXPENSE_CATEGORIES, EXPENSE_CATEGORY_LABELS } from "@/engines/daily-ops";

type R = { ok: boolean; error?: string; message?: string; data?: unknown };
function useAct() {
  const [pending, start] = useTransition();
  const router = useRouter();
  const act = (fn: () => Promise<R>, after?: (d: unknown) => void) => start(async () => {
    const r = await fn();
    if (r.ok) { toast(r.message ?? "Saved"); after?.(r.data); router.refresh(); } else toast(r.error ?? "Failed", { tone: "error" });
  });
  return { pending, act };
}
const val = (f: FormData, k: string) => String(f.get(k) ?? "");

export interface DeptOption { key: string; name: string }
export interface DayOption { day: string; label: string }

/** Common roles per department — a starting list, free text is always allowed. */
const ROLE_HINTS = ["Carpenter", "Painter", "Helper", "Electrician", "Rigger", "AV technician", "Sound engineer", "LED technician", "Driver", "Loader", "Supervisor", "Hostess", "Usher", "Photographer", "Videographer", "Designer", "Coordinator", "Security"];

export function CrewEntryDialog({ projectId, days, departments, defaults, trigger }: { projectId: string; days: DayOption[]; departments: DeptOption[]; defaults?: { day?: string; departmentKey?: string; role?: string; planned?: number; actual?: number | null; shiftStart?: string | null; shiftEnd?: string | null; note?: string | null }; trigger?: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  const { pending, act } = useAct();
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>{trigger ?? <Button size="sm"><Plus />Add crew</Button>}</DialogTrigger>
      <DialogContent>
        <DialogHeader><DialogTitle>Crew for a day</DialogTitle><DialogDescription>How many people of one role a department needs on one day. Fill &quot;Came&quot; on the day itself.</DialogDescription></DialogHeader>
        <form action={(f) => act(() => saveCrewDayAction(projectId, { day: val(f, "day"), departmentKey: val(f, "departmentKey"), role: val(f, "role"), planned: val(f, "planned"), actual: val(f, "actual"), shiftStart: val(f, "shiftStart"), shiftEnd: val(f, "shiftEnd"), note: val(f, "note") }), () => setOpen(false))}>
          <DialogBody className="grid gap-3 sm:grid-cols-2">
            <Field label="Day" required><NativeSelect name="day" defaultValue={defaults?.day ?? days[0]?.day}>{days.map((d) => <option key={d.day} value={d.day}>{d.label}</option>)}</NativeSelect></Field>
            <Field label="Department" required><NativeSelect name="departmentKey" defaultValue={defaults?.departmentKey ?? departments[0]?.key}>{departments.map((d) => <option key={d.key} value={d.key}>{d.name}</option>)}</NativeSelect></Field>
            <Field label="Role" required className="sm:col-span-2"><Input name="role" list="crew-roles" defaultValue={defaults?.role} required placeholder="e.g. Electrician" maxLength={60} /><datalist id="crew-roles">{ROLE_HINTS.map((r) => <option key={r} value={r} />)}</datalist></Field>
            <Field label="Planned" required><Input name="planned" type="number" min={0} max={500} inputMode="numeric" defaultValue={defaults?.planned ?? 1} required /></Field>
            <Field label="Came (actual)" hint="leave empty until the day"><Input name="actual" type="number" min={0} max={500} inputMode="numeric" defaultValue={defaults?.actual ?? ""} /></Field>
            <Field label="Shift start"><Input name="shiftStart" type="time" defaultValue={defaults?.shiftStart ?? ""} /></Field>
            <Field label="Shift end"><Input name="shiftEnd" type="time" defaultValue={defaults?.shiftEnd ?? ""} /></Field>
            <Field label="Note" className="sm:col-span-2"><Input name="note" maxLength={300} defaultValue={defaults?.note ?? ""} /></Field>
          </DialogBody>
          <DialogFooter><Button type="submit" disabled={pending}>{pending && <Loader2 className="animate-spin" />}Save</Button></DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function CopyCrewDayDialog({ projectId, days }: { projectId: string; days: DayOption[] }) {
  const [open, setOpen] = useState(false);
  const { pending, act } = useAct();
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild><Button size="sm" variant="outline"><Copy />Copy a day</Button></DialogTrigger>
      <DialogContent>
        <DialogHeader><DialogTitle>Copy a day&apos;s crew</DialogTitle><DialogDescription>Rows already planned on the target days are kept as they are.</DialogDescription></DialogHeader>
        <form action={(f) => act(() => copyCrewDayAction(projectId, val(f, "from"), f.getAll("to").map(String)), () => setOpen(false))}>
          <DialogBody className="space-y-3">
            <Field label="From"><NativeSelect name="from">{days.map((d) => <option key={d.day} value={d.day}>{d.label}</option>)}</NativeSelect></Field>
            <fieldset className="grid gap-1.5 sm:grid-cols-2"><legend className="mb-1 text-xs font-medium">To</legend>{days.map((d) => <label key={d.day} className="flex items-center gap-2 text-sm"><input type="checkbox" name="to" value={d.day} />{d.label}</label>)}</fieldset>
          </DialogBody>
          <DialogFooter><Button type="submit" disabled={pending}>Copy</Button></DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function DeleteCrewButton({ id }: { id: string }) {
  const { pending, act } = useAct();
  return <Button size="icon-sm" variant="ghost" aria-label="Remove" disabled={pending} onClick={() => act(() => deleteCrewDayAction(id))}><Trash2 /></Button>;
}

/** Mobile-first: amount, what for, category, photo of the receipt. Per diem asks for the number of people. */
export function ExpenseQuickAdd({ projectId, today, days, departments, defaultDepartment, currency }: { projectId: string; today: string; days: DayOption[]; departments: DeptOption[]; defaultDepartment: string | null; currency: string }) {
  const [open, setOpen] = useState(false);
  const [category, setCategory] = useState<string>("MEALS");
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const router = useRouter();
  const perDiem = category === "PER_DIEM";
  const submit = async (f: FormData) => {
    setBusy(true);
    try {
      let receiptDocumentId = "";
      if (file) {
        const up = new FormData(); up.set("file", file); up.set("projectId", projectId); up.set("category", "RECEIPT");
        const r = await uploadDocumentAction(up);
        if (!r.ok) { toast(r.error ?? "Receipt upload failed", { tone: "error" }); return; }
        receiptDocumentId = (r.data as { id: string }).id;
      }
      const r = await recordExpenseAction(projectId, { day: val(f, "day"), category: category as never, amount: val(f, "amount"), currency: val(f, "currency") || currency, description: val(f, "description"), departmentKey: val(f, "departmentKey") as never, payee: val(f, "payee"), headcount: perDiem ? val(f, "headcount") : "", paymentMethod: val(f, "paymentMethod") as never, receiptDocumentId });
      if (!r.ok) { toast(r.error, { tone: "error" }); return; }
      const w = (r.data as { warnings?: string[] } | undefined)?.warnings ?? [];
      toast(perDiem ? "Per diem recorded" : "Expense recorded", w.length ? { description: w.join(" · ") } : undefined);
      setOpen(false); setFile(null); router.refresh();
    } finally { setBusy(false); }
  };
  const dayOptions = days.some((d) => d.day === today) ? days : [{ day: today, label: `Today (${today})` }, ...days];
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild><Button><Plus />Record expense</Button></DialogTrigger>
      <DialogContent>
        <DialogHeader><DialogTitle>{perDiem ? "Per diem" : "Expense"}</DialogTitle><DialogDescription>{perDiem ? "Per diem is kept in its own ledger with its own daily total." : "Money spent today, with the receipt photo if you have it."}</DialogDescription></DialogHeader>
        <form action={submit}>
          <DialogBody className="grid gap-3 sm:grid-cols-2">
            <Field label="Type" required className="sm:col-span-2">
              <NativeSelect name="category" value={category} onChange={(e) => setCategory(e.target.value)}>{EXPENSE_CATEGORIES.map((c) => <option key={c} value={c}>{EXPENSE_CATEGORY_LABELS[c].en} · {EXPENSE_CATEGORY_LABELS[c].ar}</option>)}</NativeSelect>
            </Field>
            <Field label="Amount" required><Input name="amount" type="number" step="0.01" min={0.01} inputMode="decimal" required autoFocus /></Field>
            <Field label="Currency"><Input name="currency" defaultValue={currency} maxLength={3} /></Field>
            {perDiem && <Field label="Number of people" required><Input name="headcount" type="number" min={1} max={2000} inputMode="numeric" required /></Field>}
            <Field label={perDiem ? "Paid to (team / names)" : "Paid to"}><Input name="payee" maxLength={120} placeholder={perDiem ? "e.g. Setup crew" : "Shop / supplier"} /></Field>
            <Field label="What for" required className="sm:col-span-2"><Input name="description" required minLength={2} maxLength={300} placeholder={perDiem ? "e.g. Per diem setup day 1" : "e.g. Water and lunch for crew"} /></Field>
            <Field label="Day" required><NativeSelect name="day" defaultValue={today}>{dayOptions.map((d) => <option key={d.day} value={d.day}>{d.label}</option>)}</NativeSelect></Field>
            <Field label="Department"><NativeSelect name="departmentKey" defaultValue={defaultDepartment ?? ""}><option value="">—</option>{departments.map((d) => <option key={d.key} value={d.key}>{d.name}</option>)}</NativeSelect></Field>
            <Field label="Paid by"><NativeSelect name="paymentMethod" defaultValue="CASH"><option value="CASH">Cash (petty cash)</option><option value="CARD">Card</option><option value="TRANSFER">Transfer / InstaPay</option></NativeSelect></Field>
            <Field label="Receipt photo">
              <label className="flex h-9 cursor-pointer items-center gap-2 rounded-md border border-dashed bg-card px-3 text-sm text-muted-foreground hover:bg-muted"><Camera className="size-4 shrink-0" /><span className="truncate">{file?.name ?? "Take or choose a photo"}</span>
                <input type="file" accept="image/*,application/pdf" capture="environment" className="hidden" onChange={(e) => setFile(e.target.files?.[0] ?? null)} /></label>
            </Field>
          </DialogBody>
          <DialogFooter><Button type="submit" disabled={busy}>{busy && <Loader2 className="animate-spin" />}Save</Button></DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function ExpenseDecision({ id }: { id: string }) {
  const { pending, act } = useAct();
  const [rejecting, setRejecting] = useState(false);
  if (rejecting) return (
    <form className="flex gap-1" action={(f) => act(() => decideExpenseAction(id, "REJECTED", val(f, "note")), () => setRejecting(false))}>
      <Input name="note" required placeholder="Reason" className="h-8 w-32 text-xs" maxLength={300} /><Button size="sm" variant="destructive" disabled={pending}>Reject</Button>
    </form>
  );
  return (
    <div className="flex gap-1">
      <Button size="icon-sm" variant="ghost" aria-label="Approve" className="text-success" disabled={pending} onClick={() => act(() => decideExpenseAction(id, "APPROVED"))}><Check /></Button>
      <Button size="icon-sm" variant="ghost" aria-label="Reject" className="text-danger" disabled={pending} onClick={() => setRejecting(true)}><X /></Button>
    </div>
  );
}

export function DeleteExpenseButton({ id }: { id: string }) {
  const { pending, act } = useAct();
  return <Button size="icon-sm" variant="ghost" aria-label="Delete" disabled={pending} onClick={() => act(() => deleteExpenseAction(id))}><Trash2 /></Button>;
}

export function PerDiemRateForm({ projectId, amount, currency }: { projectId: string; amount: number | null; currency: string }) {
  const { pending, act } = useAct();
  return (
    <form className="flex flex-wrap items-end gap-2" action={(f) => act(() => setPerDiemRateAction(projectId, { amount: val(f, "amount"), currency: val(f, "currency") }))}>
      <Field label="Per diem / person / day"><Input name="amount" type="number" step="0.01" min={0} defaultValue={amount ?? ""} className="w-36" placeholder="not set" /></Field>
      <Field label="Currency"><Input name="currency" defaultValue={currency} maxLength={3} className="w-20" /></Field>
      <Button size="sm" variant="outline" disabled={pending}>Save rate</Button>
    </form>
  );
}
