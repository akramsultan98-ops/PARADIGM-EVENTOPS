import { Pencil, FileSpreadsheet } from "lucide-react";
import { projectContext } from "@/server/queries/project";
import { loadDailyOps, editableDepartments, crewEditable } from "@/server/services/daily-ops";
import { DEPARTMENTS } from "@/lib/permissions";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { EmptyState, TableWrap } from "@/components/ui/kit";
import { cn } from "@/lib/utils";
import { cairoDate, EXPENSE_CATEGORY_LABELS, fmtMoneyMap, type ExpenseCategoryKey } from "@/engines/daily-ops";
import { CopyCrewDayDialog, CrewEntryDialog, DeleteCrewButton, DeleteExpenseButton, ExpenseDecision, ExpenseQuickAdd, PerDiemRateForm, type DayOption } from "./daily-ops-forms";

const PHASE_LABEL = { SETUP: "Setup", EVENT: "Event", DISMANTLE: "Dismantle", OUTSIDE: "Outside" } as const;
const deptName = (k: string | null) => DEPARTMENTS.find((d) => d.key === k)?.name ?? (k ?? "—");
const shortDay = (day: string) => new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", weekday: "short", day: "2-digit", month: "short" }).format(new Date(`${day}T00:00:00Z`));

function dayOptions(days: { day: string; phase: keyof typeof PHASE_LABEL; index: number }[]): DayOption[] {
  return days.map((d) => ({ day: d.day, label: `Day ${d.index} · ${PHASE_LABEL[d.phase]} · ${shortDay(d.day)}` }));
}

export async function CrewTab({ id }: { id: string }) {
  const { u } = await projectContext(id);
  const ops = await loadDailyOps(u, id);
  const { grid } = ops;
  const editable = crewEditable(u) && !["CANCELLED", "COMPLETED"].includes(ops.project.status);
  const deptScope = editableDepartments(u);
  const departments = DEPARTMENTS.filter((d) => deptScope === null || deptScope.has(d.key)).map((d) => ({ key: d.key, name: d.name }));
  const days = dayOptions(grid.days);
  const allDays = grid.totals.map((t) => t.day);
  const rowsByDept = new Map<string, typeof grid.rows>();
  for (const r of grid.rows) rowsByDept.set(r.departmentKey, [...(rowsByDept.get(r.departmentKey) ?? []), r]);
  const crewId = new Map(ops.crew.map((c) => [`${c.workDate.toISOString().slice(0, 10)}|${c.departmentKey}|${c.roleKey}`, c]));
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-2">
        <div className="me-auto text-sm text-muted-foreground">{grid.days.length} days · peak {grid.peak ? `${grid.peak.crew} people on ${shortDay(grid.peak.day)}` : "—"} · {grid.rows.reduce((s, r) => s + r.totalPlannedManDays, 0)} man-days planned</div>
        {u.permissions.has("export.run") && <Button asChild size="sm" variant="outline"><a href={`/api/projects/${id}/daily-ops`}><FileSpreadsheet />Excel</a></Button>}
        {editable && departments.length > 0 && <><CopyCrewDayDialog projectId={id} days={days} /><CrewEntryDialog projectId={id} days={days} departments={departments} /></>}
      </div>
      {grid.warnings.length > 0 && (
        <Card className="border-warning/40"><CardHeader><CardTitle className="text-warning">{grid.warnings.length} thing(s) to check</CardTitle></CardHeader>
          <CardContent className="space-y-1 text-sm">{grid.warnings.slice(0, 10).map((w, i) => <div key={i}>{w.message}</div>)}</CardContent></Card>
      )}
      <Card className="min-w-0">
        <CardHeader><div><CardTitle>Crew per day</CardTitle><CardDescription>Planned / came. Grey number = what the calculated plan suggests (from production, AV and logistics inputs).</CardDescription></div></CardHeader>
        {grid.rows.length === 0 ? <EmptyState title="No crew planned yet" description="Add who each department needs on each day — carpenters, electricians, riggers, drivers, hostesses, anyone." className="m-4" /> : (
          <TableWrap>
            <table className="w-full border-collapse text-xs">
              <thead><tr><th className="sticky start-0 z-[1] bg-card px-3 py-2 text-start">Department · role</th>{grid.totals.map((t) => <th key={t.day} className={cn("min-w-[74px] px-1 py-2 text-center font-normal", t.phase === "EVENT" && "bg-primary/5")}><div className="font-medium text-foreground">{shortDay(t.day)}</div><div className="text-2xs text-muted-foreground">{PHASE_LABEL[t.phase]}</div></th>)}<th className="px-2 text-end">Man-days</th></tr></thead>
              <tbody>
                {[...rowsByDept.entries()].map(([dept, rows]) => rows.map((r, i) => (
                  <tr key={r.key} className={cn("border-t", i === 0 && "border-t-2")}>
                    <td className="sticky start-0 z-[1] whitespace-nowrap bg-card px-3 py-1.5">{i === 0 && <div className="text-2xs font-semibold uppercase tracking-wide text-muted-foreground">{deptName(dept)}</div>}<span className="font-medium">{r.role}</span></td>
                    {allDays.map((day) => {
                      const c = r.cells[day];
                      const row = crewId.get(`${day}|${dept}|${r.role.toLowerCase()}`);
                      const over = c?.actual != null && c.actual > c.planned;
                      return (
                        <td key={day} className="px-1 py-1 text-center tabular">
                          {c && (c.planned > 0 || c.actual != null) ? (
                            <span className={cn("inline-flex items-center gap-0.5 rounded px-1.5 py-0.5", over ? "bg-danger-soft text-danger" : "bg-primary/10")}>
                              <b>{c.planned}</b>{c.actual != null && <span className="text-muted-foreground">/{c.actual}</span>}
                              {row && editable && (deptScope === null || deptScope.has(dept)) && (
                                <CrewEntryDialog projectId={id} days={days} departments={departments} defaults={{ day, departmentKey: dept, role: r.role, planned: row.plannedCount, actual: row.actualCount, shiftStart: row.shiftStart, shiftEnd: row.shiftEnd, note: row.note }} trigger={<button type="button" aria-label={`Edit ${r.role} on ${day}`} className="ms-0.5 text-muted-foreground hover:text-foreground"><Pencil className="size-3" /></button>} />
                              )}
                            </span>
                          ) : <span className="text-muted-foreground/50">·</span>}
                          {c?.suggested != null && <div className="text-2xs text-muted-foreground" title="Suggested by the calculated plan">≈{c.suggested}</div>}
                        </td>
                      );
                    })}
                    <td className="px-2 text-end tabular">{r.totalPlannedManDays}{r.totalActualManDays ? <span className="text-muted-foreground"> / {r.totalActualManDays}</span> : null}</td>
                  </tr>
                )))}
                <tr className="border-t-2 font-semibold"><td className="sticky start-0 z-[1] bg-card px-3 py-2">Total people</td>{grid.totals.map((t) => <td key={t.day} className="px-1 text-center tabular">{t.planned || "·"}{t.actual != null && <span className="font-normal text-muted-foreground">/{t.actual}</span>}</td>)}<td /></tr>
              </tbody>
            </table>
          </TableWrap>
        )}
      </Card>
      {editable && ops.crew.length > 0 && (
        <Card className="min-w-0">
          <CardHeader><div><CardTitle>Rows</CardTitle><CardDescription>Shifts and notes; remove a row planned by mistake</CardDescription></div></CardHeader>
          <TableWrap><table className="data-table"><thead><tr><th>Day</th><th>Department</th><th>Role</th><th className="num">Planned</th><th className="num">Came</th><th>Shift</th><th>Note</th><th /></tr></thead>
            <tbody>{ops.crew.map((c) => <tr key={c.id}><td className="whitespace-nowrap text-xs">{shortDay(c.workDate.toISOString().slice(0, 10))}</td><td className="text-xs">{deptName(c.departmentKey)}</td><td>{c.role}</td><td className="num">{c.plannedCount}</td><td className="num">{c.actualCount ?? "—"}</td><td className="text-xs">{c.shiftStart ? `${c.shiftStart}–${c.shiftEnd ?? ""}` : "—"}</td><td className="text-xs">{c.note ?? ""}</td><td>{(deptScope === null || deptScope.has(c.departmentKey)) && <DeleteCrewButton id={c.id} />}</td></tr>)}</tbody></table></TableWrap>
        </Card>
      )}
    </div>
  );
}

const STATUS_VARIANT = { SUBMITTED: "warning", APPROVED: "success", REJECTED: "danger" } as const;

export async function ExpensesTab({ id }: { id: string }) {
  const { u } = await projectContext(id);
  const ops = await loadDailyOps(u, id);
  const { summary } = ops;
  const canRecord = u.permissions.has("expense.record") && ops.project.status !== "CANCELLED";
  const canApprove = u.permissions.has("expense.approve");
  const deptScope = editableDepartments(u);
  const departments = DEPARTMENTS.filter((d) => deptScope === null || deptScope.has(d.key)).map((d) => ({ key: d.key, name: d.name }));
  const today = cairoDate(new Date());
  const activeDays = summary.days.filter((d) => d.perDiem.count + d.operations.count > 0 || d.perDiemExpected);
  const perDiemList = ops.expenses.filter((e) => e.ledger === "PER_DIEM");
  const opsList = ops.expenses.filter((e) => e.ledger === "OPERATIONS");
  const row = (e: (typeof ops.expenses)[number]) => (
    <tr key={e.id}>
      <td className="whitespace-nowrap text-xs">{shortDay(e.day)}</td>
      <td className="text-xs">{EXPENSE_CATEGORY_LABELS[e.category as ExpenseCategoryKey].en}</td>
      <td>{e.description}{e.payee && <div className="text-2xs text-muted-foreground">{e.payee}</div>}</td>
      {e.ledger === "PER_DIEM" && <td className="num">{e.headcount ?? "—"}</td>}
      <td className="text-xs">{deptName(e.departmentKey)}</td>
      <td className="num whitespace-nowrap">{e.amount.toLocaleString("en-US", { maximumFractionDigits: 2 })} {e.currency}</td>
      <td className="text-xs">{e.paymentMethod.toLowerCase()}{e.receiptDocumentId && <> · <a className="text-primary" href={`/api/documents/${e.receiptDocumentId}`} target="_blank" rel="noreferrer">receipt</a></>}</td>
      <td className="text-xs">{e.recordedBy}</td>
      <td><Badge variant={STATUS_VARIANT[e.status]}>{e.status.toLowerCase()}</Badge>{e.decisionNote && <div className="text-2xs text-muted-foreground">{e.decisionNote}</div>}</td>
      <td>{e.status === "SUBMITTED" && (canApprove && e.recordedById !== u.id ? <ExpenseDecision id={e.id} /> : e.recordedById === u.id ? <DeleteExpenseButton id={e.id} /> : null)}</td>
    </tr>
  );
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-2">
        <div className="me-auto text-sm text-muted-foreground">{ops.financial ? "Per diem and operations expenses are kept in separate ledgers" : "You see the expenses you recorded"}</div>
        {u.permissions.has("export.run") && ops.financial && <Button asChild size="sm" variant="outline"><a href={`/api/projects/${id}/daily-ops`}><FileSpreadsheet />Excel</a></Button>}
        {canRecord && <ExpenseQuickAdd projectId={id} today={today} days={dayOptions(ops.days)} departments={departments} defaultDepartment={u.primaryDepartment && departments.some((d) => d.key === u.primaryDepartment) ? u.primaryDepartment : null} currency={ops.project.currency} />}
      </div>

      {ops.financial && (
        <div className="grid gap-3 sm:grid-cols-3">
          <Card><CardContent className="p-4"><div className="text-2xs text-muted-foreground">Per diem (approved + pending)</div><div className="font-display text-xl font-semibold">{fmtMoneyMap(sumLive(summary.perDiem))}</div><div className="text-2xs text-muted-foreground">{summary.perDiem.headcountPaid} person-days paid{summary.perDiemExpected ? ` · expected ${fmtMoneyMap(summary.perDiemExpected)}` : ""}</div></CardContent></Card>
          <Card><CardContent className="p-4"><div className="text-2xs text-muted-foreground">Operations expenses</div><div className="font-display text-xl font-semibold">{fmtMoneyMap(sumLive(summary.operations))}</div><div className="text-2xs text-muted-foreground">pending approval {fmtMoneyMap(mergeMoney(summary.perDiem.pending, summary.operations.pending))}</div></CardContent></Card>
          <Card><CardContent className="p-4"><div className="text-2xs text-muted-foreground">Total spent</div><div className="font-display text-xl font-semibold">{fmtMoneyMap(summary.grandTotal)}</div>{summary.perDiemVariance && <div className={cn("text-2xs", Object.values(summary.perDiemVariance).some((v) => v > 0) ? "text-danger" : "text-muted-foreground")}>per diem vs expected {fmtMoneyMap(summary.perDiemVariance)}</div>}</CardContent></Card>
        </div>
      )}

      {ops.financial && canApprove && <Card><CardContent className="p-4"><PerDiemRateForm projectId={id} amount={ops.perDiemRate?.amount ?? null} currency={ops.perDiemRate?.currency ?? ops.project.currency} /></CardContent></Card>}
      {ops.financial && summary.notes.length > 0 && <div className="text-xs text-muted-foreground">{summary.notes.join(" · ")}</div>}

      {ops.financial && (
        <Card className="min-w-0">
          <CardHeader><div><CardTitle>Daily totals</CardTitle><CardDescription>Rejected entries are not counted. Expected per diem = people that day × rate.</CardDescription></div></CardHeader>
          {activeDays.length === 0 ? <EmptyState title="Nothing recorded yet" className="m-4" /> : (
            <TableWrap><table className="data-table"><thead><tr><th>Day</th><th>Phase</th><th className="num">People</th><th className="num">Per diem paid</th><th className="num">Per diem expected</th><th className="num">Difference</th><th className="num">Operations</th><th className="num">Day total</th></tr></thead>
              <tbody>{activeDays.map((d) => <tr key={d.day}><td className="whitespace-nowrap text-xs">{shortDay(d.day)}</td><td className="text-xs">{PHASE_LABEL[d.phase]}</td><td className="num">{d.crew ?? "—"}</td><td className="num">{fmtMoneyMap(sumLive(d.perDiem))}</td><td className="num">{fmtMoneyMap(d.perDiemExpected)}</td><td className={cn("num", d.perDiemVariance && Object.values(d.perDiemVariance).some((v) => v > 0) && "text-danger")}>{fmtMoneyMap(d.perDiemVariance)}</td><td className="num">{fmtMoneyMap(sumLive(d.operations))}</td><td className="num font-semibold">{fmtMoneyMap(d.dayTotal)}</td></tr>)}</tbody></table></TableWrap>
          )}
        </Card>
      )}

      <Card className="min-w-0">
        <CardHeader><div><CardTitle>Per diem ledger</CardTitle><CardDescription>Kept apart from every other expense</CardDescription></div></CardHeader>
        {perDiemList.length === 0 ? <EmptyState title="No per diem recorded" className="m-4" /> : <TableWrap><table className="data-table"><thead><tr><th>Day</th><th>Type</th><th>What for</th><th className="num">People</th><th>Dept</th><th className="num">Amount</th><th>Paid</th><th>By</th><th>Status</th><th /></tr></thead><tbody>{perDiemList.map(row)}</tbody></table></TableWrap>}
      </Card>
      <Card className="min-w-0">
        <CardHeader><div><CardTitle>Operations expenses</CardTitle><CardDescription>Meals, transport, fuel, materials, rentals, daily labour and the rest</CardDescription></div></CardHeader>
        {opsList.length === 0 ? <EmptyState title="No expenses recorded" className="m-4" /> : <TableWrap><table className="data-table"><thead><tr><th>Day</th><th>Category</th><th>What for</th><th>Dept</th><th className="num">Amount</th><th>Paid</th><th>By</th><th>Status</th><th /></tr></thead><tbody>{opsList.map(row)}</tbody></table></TableWrap>}
      </Card>
    </div>
  );
}

type Ledger = { approved: Record<string, number>; pending: Record<string, number> };
function mergeMoney(...ms: Record<string, number>[]) { const o: Record<string, number> = {}; for (const m of ms) for (const [c, v] of Object.entries(m)) o[c] = Math.round(((o[c] ?? 0) + v) * 100) / 100; return o; }
const sumLive = (l: Ledger) => mergeMoney(l.approved, l.pending);
