/**
 * Daily operations engine: crew per day (every department) and daily expenses with PER DIEM kept
 * in its own ledger. Pure functions — no DB, no I/O — so every number shown on the Crew and
 * Expenses tabs and in the daily-ops workbook is reproducible and unit tested.
 *
 *   Crew on a day      = Σ planned (or actual, when recorded) headcount of every department/role row
 *   Per diem expected  = Σ crew on the day × per diem rate per person per day   (only when a rate is set)
 *   Per diem variance  = per diem paid − per diem expected
 *   Daily total        = per diem ledger total + operations ledger total        (per currency — never mixed)
 */

export const CAIRO_TZ = "Africa/Cairo";

export type DayPhase = "SETUP" | "EVENT" | "DISMANTLE" | "OUTSIDE";
export type ExpenseLedgerKey = "PER_DIEM" | "OPERATIONS";
export type ExpenseStatusKey = "SUBMITTED" | "APPROVED" | "REJECTED";

export const EXPENSE_CATEGORIES = [
  "PER_DIEM", "MEALS", "TRANSPORT", "FUEL", "MATERIALS", "TOOLS", "RENTALS", "PRINTING", "LABOR_DAILY", "ACCOMMODATION", "COMMUNICATION", "OTHER",
] as const;
export type ExpenseCategoryKey = (typeof EXPENSE_CATEGORIES)[number];

export const EXPENSE_CATEGORY_LABELS: Record<ExpenseCategoryKey, { en: string; ar: string }> = {
  PER_DIEM: { en: "Per diem", ar: "بدل يومي" },
  MEALS: { en: "Meals & water", ar: "أكل ومياه" },
  TRANSPORT: { en: "Transport", ar: "مواصلات" },
  FUEL: { en: "Fuel", ar: "بنزين" },
  MATERIALS: { en: "Materials", ar: "خامات" },
  TOOLS: { en: "Tools & consumables", ar: "عدد ومستهلكات" },
  RENTALS: { en: "Rentals", ar: "إيجارات" },
  PRINTING: { en: "Printing", ar: "طباعة" },
  LABOR_DAILY: { en: "Daily labour", ar: "عمالة يومية" },
  ACCOMMODATION: { en: "Accommodation", ar: "إقامة" },
  COMMUNICATION: { en: "Phone & internet", ar: "اتصالات" },
  OTHER: { en: "Other", ar: "أخرى" },
};

/** Per diem is its own ledger: the PER_DIEM category lives only there, and nothing else does. */
export function ledgerFor(category: ExpenseCategoryKey): ExpenseLedgerKey {
  return category === "PER_DIEM" ? "PER_DIEM" : "OPERATIONS";
}

/** Suggested department for engine trades, so engine crews can be offered per department. */
export const TRADE_DEPARTMENT: Record<string, string> = {
  CARPENTER: "PRODUCTION", PAINTER: "PRODUCTION", HELPER: "PRODUCTION", WELDER: "PRODUCTION",
  AV_TECH: "AV", ELECTRICIAN: "AV", RIGGER: "AV",
  DRIVER: "LOGISTICS", LOADER: "LOGISTICS",
};

/** Cairo calendar date (YYYY-MM-DD) of an instant — DST-correct via Intl. */
export function cairoDate(d: Date | string | number): string {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: CAIRO_TZ, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(d));
  const g = (t: string) => parts.find((p) => p.type === t)?.value ?? "00";
  return `${g("year")}-${g("month")}-${g("day")}`;
}

export const isIsoDay = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;

/** A calendar day stored in a Postgres DATE column (midnight UTC carries the date unchanged). */
export const dayToDb = (day: string) => new Date(`${day}T00:00:00Z`);
export const dbToDay = (d: Date) => d.toISOString().slice(0, 10);

function addDays(day: string, n: number) {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
}

export interface ProjectWindow { setupStart: Date | string; setupEnd: Date | string; eventStart: Date | string; eventEnd: Date | string; dismantleStart?: Date | string | null; dismantleEnd?: Date | string | null }
export interface EventDay { day: string; phase: Exclude<DayPhase, "OUTSIDE">; index: number }

export const MAX_EVENT_DAYS = 120;

/** Every Cairo calendar day from setup start to dismantle end (or event end), tagged with its phase. */
export function eventDays(w: ProjectWindow): EventDay[] {
  const first = cairoDate(w.setupStart);
  const lastInstant = w.dismantleEnd ?? w.eventEnd;
  const last = cairoDate(lastInstant);
  const evStart = cairoDate(w.eventStart), evEnd = cairoDate(w.eventEnd);
  const out: EventDay[] = [];
  for (let d = first, i = 0; d <= last && i < MAX_EVENT_DAYS; d = addDays(d, 1), i++) {
    const phase: EventDay["phase"] = d < evStart ? "SETUP" : d <= evEnd ? "EVENT" : "DISMANTLE";
    out.push({ day: d, phase, index: i + 1 });
  }
  return out;
}

export function phaseOf(day: string, days: EventDay[]): DayPhase {
  return days.find((d) => d.day === day)?.phase ?? "OUTSIDE";
}

// ───────────────────────────── crew per day ─────────────────────────────

export interface CrewEntry { day: string; departmentKey: string; role: string; planned: number; actual: number | null }
export interface CrewSuggestion { day: string; departmentKey: string; role: string; crew: number }

export interface CrewRow { key: string; departmentKey: string; role: string; cells: Record<string, { planned: number; actual: number | null; suggested: number | null }>; totalPlannedManDays: number; totalActualManDays: number }
export interface CrewDayTotal { day: string; phase: DayPhase; planned: number; actual: number | null; byDepartment: Record<string, { planned: number; actual: number | null }> }
export interface CrewWarning { code: "OUTSIDE_EVENT_WINDOW" | "ACTUAL_ABOVE_PLAN" | "NOT_PLANNED_BUT_WORKED" | "SUGGESTION_NOT_PLANNED"; day: string; departmentKey: string; role: string; message: string }
export interface CrewGrid { days: EventDay[]; extraDays: string[]; rows: CrewRow[]; totals: CrewDayTotal[]; warnings: CrewWarning[]; peak: { day: string; crew: number } | null }

export const normaliseRole = (r: string) => r.trim().replace(/\s+/g, " ").slice(0, 60);
const rowKey = (dept: string, role: string) => `${dept}|${normaliseRole(role).toLowerCase()}`;

/** Headcount that counts for a day: what actually came when recorded, otherwise the plan. */
export const effectiveCrew = (e: { planned: number; actual: number | null }) => (e.actual ?? e.planned);

export function buildCrewGrid(days: EventDay[], entries: CrewEntry[], suggestions: CrewSuggestion[] = []): CrewGrid {
  const dayList = days.map((d) => d.day);
  const extraDays = [...new Set(entries.map((e) => e.day).filter((d) => !dayList.includes(d)))].sort();
  const allDays = [...dayList, ...extraDays].sort();
  const rows = new Map<string, CrewRow>();
  const warnings: CrewWarning[] = [];
  const ensure = (dept: string, role: string) => {
    const k = rowKey(dept, role);
    if (!rows.has(k)) rows.set(k, { key: k, departmentKey: dept, role: normaliseRole(role), cells: {}, totalPlannedManDays: 0, totalActualManDays: 0 });
    return rows.get(k)!;
  };
  for (const e of entries) {
    const r = ensure(e.departmentKey, e.role);
    const cell = r.cells[e.day] ?? { planned: 0, actual: null, suggested: null };
    cell.planned += e.planned;
    if (e.actual != null) cell.actual = (cell.actual ?? 0) + e.actual;
    r.cells[e.day] = cell;
    if (!dayList.includes(e.day)) warnings.push({ code: "OUTSIDE_EVENT_WINDOW", day: e.day, departmentKey: e.departmentKey, role: r.role, message: `${r.role} on ${e.day} is outside the project's setup-to-dismantle window` });
    if (e.actual != null && e.actual > e.planned) warnings.push({ code: e.planned === 0 ? "NOT_PLANNED_BUT_WORKED" : "ACTUAL_ABOVE_PLAN", day: e.day, departmentKey: e.departmentKey, role: r.role, message: e.planned === 0 ? `${e.actual} ${r.role} worked on ${e.day} without being planned` : `${r.role} on ${e.day}: ${e.actual} came vs ${e.planned} planned` });
  }
  for (const s of suggestions) {
    if (!(s.crew > 0)) continue;
    const existed = rows.has(rowKey(s.departmentKey, s.role));
    const r = ensure(s.departmentKey, s.role);
    const cell = r.cells[s.day] ?? { planned: 0, actual: null, suggested: null };
    cell.suggested = (cell.suggested ?? 0) + s.crew;
    r.cells[s.day] = cell;
    if (!existed || cell.planned === 0) warnings.push({ code: "SUGGESTION_NOT_PLANNED", day: s.day, departmentKey: s.departmentKey, role: r.role, message: `The calculated plan needs ${s.crew} ${r.role} on ${s.day}, but nobody is planned` });
  }
  for (const r of rows.values()) {
    for (const c of Object.values(r.cells)) { r.totalPlannedManDays += c.planned; r.totalActualManDays += c.actual ?? 0; }
  }
  const phaseList = (d: string) => phaseOf(d, days);
  const totals: CrewDayTotal[] = allDays.map((day) => {
    const byDepartment: CrewDayTotal["byDepartment"] = {};
    let planned = 0, actual: number | null = null;
    for (const r of rows.values()) {
      const c = r.cells[day];
      if (!c || (c.planned === 0 && c.actual == null)) continue;
      planned += c.planned;
      if (c.actual != null) actual = (actual ?? 0) + c.actual;
      const b = byDepartment[r.departmentKey] ?? { planned: 0, actual: null };
      b.planned += c.planned;
      if (c.actual != null) b.actual = (b.actual ?? 0) + c.actual;
      byDepartment[r.departmentKey] = b;
    }
    return { day, phase: phaseList(day), planned, actual, byDepartment };
  });
  const sortedRows = [...rows.values()].sort((a, b) => a.departmentKey.localeCompare(b.departmentKey) || a.role.localeCompare(b.role));
  const peak = totals.reduce<{ day: string; crew: number } | null>((best, t) => { const c = Math.max(t.planned, t.actual ?? 0); return c > 0 && (!best || c > best.crew) ? { day: t.day, crew: c } : best; }, null);
  return { days, extraDays, rows: sortedRows, totals, warnings, peak };
}

/** Engine labour assignments (trade per task) → crew suggestions per Cairo day and department. Overlapping tasks of the same trade on one day add up. */
export function suggestionsFromAssignments(list: { workDate: Date | string; crewSize: number; tradeKey: string; tradeName: string }[]): CrewSuggestion[] {
  const m = new Map<string, CrewSuggestion>();
  for (const a of list) {
    const day = cairoDate(a.workDate);
    const dept = TRADE_DEPARTMENT[a.tradeKey] ?? "PRODUCTION";
    const k = `${day}|${dept}|${a.tradeName}`;
    const cur = m.get(k);
    if (cur) cur.crew = Math.max(cur.crew, a.crewSize); // same trade, same day: tasks run in sequence within the crew → take the peak, never double-count
    else m.set(k, { day, departmentKey: dept, role: a.tradeName, crew: a.crewSize });
  }
  return [...m.values()];
}

// ───────────────────────────── expenses ─────────────────────────────

export interface ExpenseInput {
  day: string;
  category: string;
  amount: number;
  currency: string;
  description: string;
  headcount?: number | null;
  departmentKey?: string | null;
}
export interface ExpenseIssue { field: string; message: string; severity: "error" | "warning" }

export const EXPENSE_LIMITS = { maxAmount: 10_000_000, maxHeadcount: 2_000, windowToleranceDays: 30 };

/** Validation shared by the server action and the tests. Errors block saving; warnings are shown. */
export function validateExpense(e: ExpenseInput, days: EventDay[]): ExpenseIssue[] {
  const issues: ExpenseIssue[] = [];
  if (!isIsoDay(e.day)) issues.push({ field: "day", message: "Date must be YYYY-MM-DD", severity: "error" });
  if (!(EXPENSE_CATEGORIES as readonly string[]).includes(e.category)) issues.push({ field: "category", message: "Unknown category", severity: "error" });
  if (!Number.isFinite(e.amount) || e.amount <= 0) issues.push({ field: "amount", message: "Amount must be greater than zero", severity: "error" });
  else if (e.amount > EXPENSE_LIMITS.maxAmount) issues.push({ field: "amount", message: `Amount above ${EXPENSE_LIMITS.maxAmount.toLocaleString("en-US")} — split it or enter it as a cost line`, severity: "error" });
  else if (Math.abs(Math.round(e.amount * 100) - e.amount * 100) > 1e-6) issues.push({ field: "amount", message: "Amount can have at most 2 decimals", severity: "error" });
  if (!/^[A-Z]{3}$/.test(e.currency)) issues.push({ field: "currency", message: "Currency must be a 3-letter code (EGP, USD…)", severity: "error" });
  if (e.description.trim().length < 2) issues.push({ field: "description", message: "Say what the money was for", severity: "error" });
  if (e.category === "PER_DIEM") {
    if (e.headcount == null || !Number.isInteger(e.headcount) || e.headcount < 1) issues.push({ field: "headcount", message: "Per diem needs the number of people it was paid to", severity: "error" });
    else if (e.headcount > EXPENSE_LIMITS.maxHeadcount) issues.push({ field: "headcount", message: "Headcount is too large", severity: "error" });
  } else if (e.headcount != null && (!Number.isInteger(e.headcount) || e.headcount < 0 || e.headcount > EXPENSE_LIMITS.maxHeadcount)) {
    issues.push({ field: "headcount", message: "Headcount must be a whole number", severity: "error" });
  }
  if (isIsoDay(e.day) && days.length) {
    const first = days[0].day, last = days[days.length - 1].day;
    if (e.day < addDays(first, -EXPENSE_LIMITS.windowToleranceDays) || e.day > addDays(last, EXPENSE_LIMITS.windowToleranceDays)) issues.push({ field: "day", message: `Date is more than ${EXPENSE_LIMITS.windowToleranceDays} days outside the project window (${first} → ${last})`, severity: "error" });
    else if (e.day < first || e.day > last) issues.push({ field: "day", message: "Date is outside setup-to-dismantle — fine for pre-trips, but check it", severity: "warning" });
  }
  return issues;
}

export interface ExpenseRecord { id: string; day: string; ledger: ExpenseLedgerKey; category: ExpenseCategoryKey; departmentKey: string | null; amount: number; currency: string; headcount: number | null; status: ExpenseStatusKey }

export interface Money { [currency: string]: number }
export interface LedgerTotals { approved: Money; pending: Money; rejected: Money; count: number }
export interface DayExpenseSummary {
  day: string;
  phase: DayPhase;
  perDiem: LedgerTotals & { headcountPaid: number };
  operations: LedgerTotals & { byCategory: Record<string, Money> };
  /** approved + pending of both ledgers (rejected excluded) */
  dayTotal: Money;
  crew: number | null;
  perDiemExpected: Money | null;
  perDiemVariance: Money | null;
}
export interface ExpenseSummary {
  days: DayExpenseSummary[];
  perDiem: LedgerTotals & { headcountPaid: number };
  operations: LedgerTotals & { byCategory: Record<string, Money>; byDepartment: Record<string, Money> };
  grandTotal: Money;
  perDiemExpected: Money | null;
  perDiemVariance: Money | null;
  /** rate × crew assumptions and caveats, shown next to the numbers */
  notes: string[];
}

const r2 = (n: number) => Math.round(n * 100) / 100;
const add = (m: Money, cur: string, v: number) => { m[cur] = r2((m[cur] ?? 0) + v); };
const emptyLedger = (): LedgerTotals => ({ approved: {}, pending: {}, rejected: {}, count: 0 });
const live = (l: LedgerTotals): Money => { const m: Money = {}; for (const src of [l.approved, l.pending]) for (const [c, v] of Object.entries(src)) add(m, c, v); return m; };

function put(l: LedgerTotals, e: ExpenseRecord) {
  l.count++;
  add(e.status === "APPROVED" ? l.approved : e.status === "REJECTED" ? l.rejected : l.pending, e.currency, e.amount);
}

export interface PerDiemRate { amount: number; currency: string }

/**
 * Daily and project totals. Per diem and operations are summed separately; a day's total is their sum
 * per currency. Rejected entries are kept visible but never counted. Expected per diem needs a rate and
 * crew for that day; without either it stays null (never invented).
 */
export function summariseExpenses(expenses: ExpenseRecord[], days: EventDay[], opts: { crewByDay?: Record<string, number>; perDiemRate?: PerDiemRate | null } = {}): ExpenseSummary {
  const dayKeys = [...new Set([...days.map((d) => d.day), ...expenses.map((e) => e.day)])].sort();
  const rate = opts.perDiemRate && opts.perDiemRate.amount > 0 ? opts.perDiemRate : null;
  const notes: string[] = [];
  if (!rate) notes.push("No per diem rate set for this project — expected per diem and variance are not calculated");
  if (rate && !opts.crewByDay) notes.push("No crew plan — expected per diem is not calculated");

  const totalPerDiem = { ...emptyLedger(), headcountPaid: 0 };
  const totalOps = { ...emptyLedger(), byCategory: {} as Record<string, Money>, byDepartment: {} as Record<string, Money> };
  let expectedTotal: Money | null = rate && opts.crewByDay ? {} : null;

  const out: DayExpenseSummary[] = dayKeys.map((day) => {
    const list = expenses.filter((e) => e.day === day);
    const pd = { ...emptyLedger(), headcountPaid: 0 };
    const ops = { ...emptyLedger(), byCategory: {} as Record<string, Money> };
    for (const e of list) {
      if (e.ledger === "PER_DIEM") {
        put(pd, e); put(totalPerDiem, e);
        if (e.status !== "REJECTED") { pd.headcountPaid += e.headcount ?? 0; totalPerDiem.headcountPaid += e.headcount ?? 0; }
      } else {
        put(ops, e); put(totalOps, e);
        if (e.status !== "REJECTED") {
          add((ops.byCategory[e.category] ??= {}), e.currency, e.amount);
          add((totalOps.byCategory[e.category] ??= {}), e.currency, e.amount);
          add((totalOps.byDepartment[e.departmentKey ?? "UNASSIGNED"] ??= {}), e.currency, e.amount);
        }
      }
    }
    const dayTotal: Money = {};
    for (const m of [live(pd), live(ops)]) for (const [c, v] of Object.entries(m)) add(dayTotal, c, v);
    const crew = opts.crewByDay ? opts.crewByDay[day] ?? 0 : null;
    let expected: Money | null = null, variance: Money | null = null;
    if (rate && crew != null) {
      expected = { [rate.currency]: r2(crew * rate.amount) };
      add(expectedTotal!, rate.currency, crew * rate.amount);
      const paid = live(pd);
      variance = {};
      for (const c of new Set([rate.currency, ...Object.keys(paid)])) variance[c] = r2((paid[c] ?? 0) - (expected[c] ?? 0));
    }
    return { day, phase: phaseOf(day, days), perDiem: pd, operations: ops, dayTotal, crew, perDiemExpected: expected, perDiemVariance: variance };
  });

  const grandTotal: Money = {};
  for (const m of [live(totalPerDiem), live(totalOps)]) for (const [c, v] of Object.entries(m)) add(grandTotal, c, v);
  let perDiemVariance: Money | null = null;
  if (expectedTotal) {
    const paid = live(totalPerDiem);
    perDiemVariance = {};
    for (const c of new Set([...Object.keys(expectedTotal), ...Object.keys(paid)])) perDiemVariance[c] = r2((paid[c] ?? 0) - (expectedTotal[c] ?? 0));
    if (Object.keys(paid).some((c) => c !== rate!.currency)) notes.push(`Some per diem was paid in a currency other than the rate's (${rate!.currency}); variance is shown per currency, not converted`);
  } else expectedTotal = null;
  return { days: out, perDiem: totalPerDiem, operations: totalOps, grandTotal, perDiemExpected: expectedTotal, perDiemVariance, notes };
}

/** Crew that counts for per diem on each day: actual headcount when recorded, otherwise planned. */
export function crewByDay(grid: CrewGrid): Record<string, number> {
  const out: Record<string, number> = {};
  for (const t of grid.totals) {
    let n = 0;
    for (const r of grid.rows) { const c = r.cells[t.day]; if (c) n += effectiveCrew(c); }
    out[t.day] = n;
  }
  return out;
}

export const fmtMoneyMap = (m: Money | null | undefined) => (!m || !Object.keys(m).length ? "—" : Object.entries(m).sort(([a], [b]) => a.localeCompare(b)).map(([c, v]) => `${v.toLocaleString("en-US", { maximumFractionDigits: 2 })} ${c}`).join(" + "));
