import "server-only";
import ExcelJS from "exceljs";
import type { AuthUser } from "@/lib/auth/session";
import { DEPARTMENTS } from "@/lib/permissions";
import { EXPENSE_CATEGORY_LABELS, type ExpenseCategoryKey, type Money } from "@/engines/daily-ops";
import { loadDailyOps } from "./daily-ops";

const deptName = (k: string | null) => DEPARTMENTS.find((d) => d.key === k)?.name ?? (k ?? "");
/** neutralise spreadsheet formula injection in text cells */
const safe = (s: string | null | undefined) => (s && /^[=+\-@\t\r]/.test(s) ? `'${s}` : s ?? "");
const money = (m: Money | null | undefined) => (m ? Object.entries(m).map(([c, v]) => `${v} ${c}`).join(" + ") : "");

/**
 * Daily operations workbook: Daily summary · Per diem · Operations expenses · Crew per day.
 * Money sheets need budget.read; without it only the crew sheet is produced.
 */
export async function buildDailyOpsWorkbook(u: AuthUser, projectId: string) {
  const ops = await loadDailyOps(u, projectId);
  const wb = new ExcelJS.Workbook();
  wb.creator = "PARADIGM EVENTOPS";
  wb.created = new Date();
  const head = (ws: ExcelJS.Worksheet, cols: string[], widths: number[]) => {
    ws.addRow([`${ops.project.code} · ${ops.project.name}`]).font = { bold: true, size: 13 };
    ws.addRow([ops.project.isDemo ? "DEMO DATA — NOT APPROVED PARADIGM COMPANY DATA" : `Exported ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC`]).font = { italic: true, color: { argb: "FF888888" } };
    const h = ws.addRow(cols);
    h.font = { bold: true, color: { argb: "FFFFFFFF" } };
    h.eachCell((c) => { c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF061520" } }; });
    ws.columns.forEach((c, i) => { c.width = widths[i] ?? 14; });
    ws.views = [{ state: "frozen", ySplit: 3 }];
  };
  const statusOk = (s: string) => s !== "REJECTED";

  if (ops.financial) {
    const sum = wb.addWorksheet("Daily summary");
    head(sum, ["Day", "Phase", "People", "Per diem paid", "Per diem expected", "Per diem difference", "Operations", "Day total", "Pending approval"], [12, 11, 9, 18, 18, 18, 18, 18, 18]);
    for (const d of ops.summary.days) {
      const live = (l: { approved: Money; pending: Money }) => { const o: Money = { ...l.approved }; for (const [c, v] of Object.entries(l.pending)) o[c] = Math.round(((o[c] ?? 0) + v) * 100) / 100; return o; };
      const pend: Money = {}; for (const m of [d.perDiem.pending, d.operations.pending]) for (const [c, v] of Object.entries(m)) pend[c] = (pend[c] ?? 0) + v;
      sum.addRow([d.day, d.phase, d.crew ?? "", money(live(d.perDiem)), money(d.perDiemExpected), money(d.perDiemVariance), money(live(d.operations)), money(d.dayTotal), money(pend)]);
    }
    sum.addRow([]);
    sum.addRow(["Total", "", "", money(mergeLive(ops.summary.perDiem)), money(ops.summary.perDiemExpected), money(ops.summary.perDiemVariance), money(mergeLive(ops.summary.operations)), money(ops.summary.grandTotal)]).font = { bold: true };
    for (const n of ops.summary.notes) sum.addRow([n]).font = { italic: true };

    // Ledger sheets keep numbers numeric (one currency column) so Finance can SUM / pivot them.
    const ledger = (name: string, rows: typeof ops.expenses, perDiem: boolean) => {
      const ws = wb.addWorksheet(name);
      head(ws, ["Day", "Category", "What for", "Paid to", ...(perDiem ? ["People"] : []), "Department", "Amount", "Currency", "Paid by", "Receipt", "Recorded by", "Status", "Decided by", "Note"], [12, 16, 36, 20, ...(perDiem ? [9] : []), 18, 12, 9, 10, 9, 20, 11, 18, 24]);
      for (const e of rows) ws.addRow([e.day, EXPENSE_CATEGORY_LABELS[e.category as ExpenseCategoryKey].en, safe(e.description), safe(e.payee), ...(perDiem ? [e.headcount ?? ""] : []), deptName(e.departmentKey), e.amount, e.currency, e.paymentMethod, e.receiptDocumentId ? "yes" : "", safe(e.recordedBy), e.status, safe(e.decidedBy), safe(e.decisionNote)]);
      const amountCol = perDiem ? 7 : 6;
      ws.getColumn(amountCol).numFmt = "#,##0.00";
      const totals = new Map<string, number>();
      for (const e of rows.filter((x) => statusOk(x.status))) totals.set(e.currency, Math.round(((totals.get(e.currency) ?? 0) + e.amount) * 100) / 100);
      ws.addRow([]);
      for (const [c, v] of totals) { const r = ws.addRow(["Total (excl. rejected)"]); r.getCell(amountCol).value = v; r.getCell(amountCol + 1).value = c; r.font = { bold: true }; }
    };
    ledger("Per diem", ops.expenses.filter((e) => e.ledger === "PER_DIEM"), true);
    ledger("Operations expenses", ops.expenses.filter((e) => e.ledger === "OPERATIONS"), false);
  }

  const crew = wb.addWorksheet("Crew per day");
  const dayCols = ops.grid.totals.map((t) => t.day);
  head(crew, ["Department", "Role", ...dayCols.map((d) => `${d} (planned/came)`), "Man-days planned", "Man-days came"], [18, 20, ...dayCols.map(() => 16), 16, 14]);
  for (const r of ops.grid.rows) {
    crew.addRow([deptName(r.departmentKey), safe(r.role), ...dayCols.map((d) => { const c = r.cells[d]; if (!c || (c.planned === 0 && c.actual == null)) return c?.suggested != null ? `≈${c.suggested} suggested` : ""; return c.actual != null ? `${c.planned} / ${c.actual}` : c.planned; }), r.totalPlannedManDays, r.totalActualManDays || ""]);
  }
  crew.addRow(["Total people", "", ...ops.grid.totals.map((t) => (t.actual != null ? `${t.planned} / ${t.actual}` : t.planned))]).font = { bold: true };

  const buffer = Buffer.from(await wb.xlsx.writeBuffer());
  const fileName = `PARADIGM_EVENTOPS_${ops.project.code.replace(/[^A-Za-z0-9_-]/g, "_")}_DAILY_OPS.xlsx`;
  return { buffer, fileName, financial: ops.financial };
}

function mergeLive(l: { approved: Money; pending: Money }) { const o: Money = { ...l.approved }; for (const [c, v] of Object.entries(l.pending)) o[c] = Math.round(((o[c] ?? 0) + v) * 100) / 100; return o; }
