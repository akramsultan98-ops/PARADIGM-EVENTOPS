import { describe, expect, it } from "vitest";
import {
  buildCrewGrid, cairoDate, crewByDay, eventDays, ledgerFor, suggestionsFromAssignments, summariseExpenses, validateExpense,
  type ExpenseRecord,
} from "@/engines/daily-ops";

// Hero-style event: setup 13–14 Jan, event 15–16 Jan, dismantle 17 Jan (Cairo times, UTC+2 in winter)
const project = {
  setupStart: new Date("2027-01-12T22:00:00Z"), // 13 Jan 00:00 Cairo
  setupEnd: new Date("2027-01-14T20:00:00Z"),
  eventStart: new Date("2027-01-15T07:00:00Z"),
  eventEnd: new Date("2027-01-16T18:00:00Z"),
  dismantleStart: new Date("2027-01-16T19:00:00Z"),
  dismantleEnd: new Date("2027-01-17T15:00:00Z"),
};
const days = eventDays(project);

describe("event days", () => {
  it("lists every Cairo day from setup to dismantle with its phase", () => {
    expect(days.map((d) => `${d.day}:${d.phase}`)).toEqual(["2027-01-13:SETUP", "2027-01-14:SETUP", "2027-01-15:EVENT", "2027-01-16:EVENT", "2027-01-17:DISMANTLE"]);
  });
  it("uses the Cairo calendar date, not the UTC date", () => {
    expect(cairoDate("2027-01-12T22:30:00Z")).toBe("2027-01-13");
    expect(cairoDate("2026-07-01T21:30:00Z")).toBe("2026-07-02"); // summer time UTC+3
  });
  it("falls back to event end when no dismantle date is set", () => {
    const d = eventDays({ ...project, dismantleStart: null, dismantleEnd: null });
    expect(d.at(-1)).toMatchObject({ day: "2027-01-16", phase: "EVENT" });
  });
});

describe("crew per day", () => {
  const entries = [
    { day: "2027-01-13", departmentKey: "PRODUCTION", role: "Carpenter", planned: 4, actual: 4 },
    { day: "2027-01-13", departmentKey: "AV", role: "Electrician", planned: 2, actual: 3 },
    { day: "2027-01-14", departmentKey: "PRODUCTION", role: "Painter", planned: 2, actual: null },
    { day: "2027-01-15", departmentKey: "LOGISTICS", role: "Driver", planned: 3, actual: null },
    { day: "2027-01-15", departmentKey: "ACCOUNT", role: "Hostess", planned: 6, actual: null },
    { day: "2027-01-17", departmentKey: "PRODUCTION", role: "carpenter ", planned: 3, actual: null },
  ];

  it("covers every department and sums the crew per day", () => {
    const g = buildCrewGrid(days, entries);
    expect(new Set(g.rows.map((r) => r.departmentKey))).toEqual(new Set(["PRODUCTION", "AV", "LOGISTICS", "ACCOUNT"]));
    const t = Object.fromEntries(g.totals.map((x) => [x.day, x]));
    expect(t["2027-01-13"].planned).toBe(6);
    expect(t["2027-01-13"].actual).toBe(7);
    expect(t["2027-01-13"].byDepartment.AV).toEqual({ planned: 2, actual: 3 });
    expect(t["2027-01-15"].planned).toBe(9);
    expect(t["2027-01-16"].planned).toBe(0);
    expect(g.peak).toEqual({ day: "2027-01-15", crew: 9 });
  });

  it("treats 'Carpenter' and 'carpenter ' as the same role row", () => {
    const g = buildCrewGrid(days, entries);
    const carp = g.rows.filter((r) => r.departmentKey === "PRODUCTION" && r.role.toLowerCase() === "carpenter");
    expect(carp).toHaveLength(1);
    expect(carp[0].totalPlannedManDays).toBe(7);
  });

  it("flags more people than planned, and crew outside the event window", () => {
    const g = buildCrewGrid(days, [...entries, { day: "2027-01-20", departmentKey: "AV", role: "Rigger", planned: 1, actual: null }]);
    expect(g.warnings.map((w) => w.code)).toEqual(expect.arrayContaining(["ACTUAL_ABOVE_PLAN", "OUTSIDE_EVENT_WINDOW"]));
    expect(g.extraDays).toEqual(["2027-01-20"]);
  });

  it("shows engine suggestions beside the plan and warns when a needed trade is not planned", () => {
    const sug = suggestionsFromAssignments([
      { workDate: "2027-01-13T08:00:00Z", crewSize: 3, tradeKey: "CARPENTER", tradeName: "Carpenter" },
      { workDate: "2027-01-13T12:00:00Z", crewSize: 5, tradeKey: "CARPENTER", tradeName: "Carpenter" },
      { workDate: "2027-01-14T08:00:00Z", crewSize: 2, tradeKey: "RIGGER", tradeName: "Rigger" },
    ]);
    // two carpenter tasks the same day → peak 5, not 8
    expect(sug.find((s) => s.role === "Carpenter")).toMatchObject({ day: "2027-01-13", crew: 5, departmentKey: "PRODUCTION" });
    const g = buildCrewGrid(days, entries, sug);
    const rigger = g.rows.find((r) => r.role === "Rigger")!;
    expect(rigger.departmentKey).toBe("AV");
    expect(rigger.cells["2027-01-14"]).toEqual({ planned: 0, actual: null, suggested: 2 });
    expect(g.warnings.some((w) => w.code === "SUGGESTION_NOT_PLANNED" && w.role === "Rigger")).toBe(true);
    // suggestions never count as crew
    expect(crewByDay(g)["2027-01-14"]).toBe(2);
  });

  it("uses actual headcount for the day when recorded, otherwise the plan", () => {
    const c = crewByDay(buildCrewGrid(days, entries));
    expect(c["2027-01-13"]).toBe(7);
    expect(c["2027-01-14"]).toBe(2);
  });
});

describe("expense validation", () => {
  const base = { day: "2027-01-14", category: "MEALS", amount: 450, currency: "EGP", description: "Water and lunch for setup crew" };
  it("accepts a normal expense", () => expect(validateExpense(base, days)).toEqual([]));
  it("per diem lives only in the per diem ledger", () => {
    expect(ledgerFor("PER_DIEM")).toBe("PER_DIEM");
    expect(ledgerFor("MEALS")).toBe("OPERATIONS");
  });
  it("per diem needs the number of people paid", () => {
    expect(validateExpense({ ...base, category: "PER_DIEM" }, days).map((i) => i.field)).toContain("headcount");
    expect(validateExpense({ ...base, category: "PER_DIEM", headcount: 6 }, days)).toEqual([]);
  });
  it("rejects zero, negative, oversized and 3-decimal amounts, bad currency and unknown category", () => {
    for (const amount of [0, -5, 20_000_000, 10.555, Number.NaN]) expect(validateExpense({ ...base, amount }, days).some((i) => i.field === "amount" && i.severity === "error")).toBe(true);
    expect(validateExpense({ ...base, amount: 10.55 }, days)).toEqual([]);
    expect(validateExpense({ ...base, currency: "egp" }, days)[0].field).toBe("currency");
    expect(validateExpense({ ...base, category: "BRIBE" }, days)[0].field).toBe("category");
  });
  it("warns slightly outside the window and blocks far outside it", () => {
    expect(validateExpense({ ...base, day: "2027-01-10" }, days)).toEqual([expect.objectContaining({ severity: "warning" })]);
    expect(validateExpense({ ...base, day: "2027-06-01" }, days)).toEqual([expect.objectContaining({ severity: "error", field: "day" })]);
    expect(validateExpense({ ...base, day: "2027-02-30" }, days)[0]).toMatchObject({ field: "day", severity: "error" });
  });
});

describe("expense summary", () => {
  let n = 0;
  const ex = (p: Partial<ExpenseRecord> & Pick<ExpenseRecord, "day" | "category" | "amount">): ExpenseRecord => ({ id: String(++n), ledger: ledgerFor(p.category), departmentKey: null, currency: "EGP", headcount: null, status: "APPROVED", ...p });
  const list: ExpenseRecord[] = [
    ex({ day: "2027-01-13", category: "PER_DIEM", amount: 1500, headcount: 7 }),
    ex({ day: "2027-01-13", category: "MEALS", amount: 420, departmentKey: "PRODUCTION" }),
    ex({ day: "2027-01-13", category: "TRANSPORT", amount: 300, status: "SUBMITTED", departmentKey: "LOGISTICS" }),
    ex({ day: "2027-01-13", category: "FUEL", amount: 999, status: "REJECTED" }),
    ex({ day: "2027-01-14", category: "PER_DIEM", amount: 400, headcount: 2 }),
    ex({ day: "2027-01-14", category: "RENTALS", amount: 50, currency: "USD", departmentKey: "AV" }),
  ];

  it("keeps per diem and operations totals separate, per day and overall", () => {
    const s = summariseExpenses(list, days);
    const d13 = s.days.find((d) => d.day === "2027-01-13")!;
    expect(d13.perDiem.approved).toEqual({ EGP: 1500 });
    expect(d13.perDiem.headcountPaid).toBe(7);
    expect(d13.operations.approved).toEqual({ EGP: 420 });
    expect(d13.operations.pending).toEqual({ EGP: 300 });
    expect(d13.operations.rejected).toEqual({ EGP: 999 });
    expect(d13.dayTotal).toEqual({ EGP: 2220 }); // 1500 + 420 + 300, rejected excluded
    expect(s.perDiem.approved).toEqual({ EGP: 1900 });
    expect(s.operations.byCategory.PER_DIEM).toBeUndefined();
    expect(s.operations.byDepartment).toEqual({ PRODUCTION: { EGP: 420 }, LOGISTICS: { EGP: 300 }, AV: { USD: 50 } });
  });

  it("never adds different currencies together", () => {
    const s = summariseExpenses(list, days);
    expect(s.grandTotal).toEqual({ EGP: 2620, USD: 50 });
  });

  it("expected per diem = crew × rate, and the variance against what was paid", () => {
    const s = summariseExpenses(list, days, { crewByDay: { "2027-01-13": 7, "2027-01-14": 2, "2027-01-15": 9 }, perDiemRate: { amount: 200, currency: "EGP" } });
    const d13 = s.days.find((d) => d.day === "2027-01-13")!;
    expect(d13.perDiemExpected).toEqual({ EGP: 1400 });
    expect(d13.perDiemVariance).toEqual({ EGP: 100 }); // paid 100 more than 7 × 200
    const d15 = s.days.find((d) => d.day === "2027-01-15")!;
    expect(d15.perDiemVariance).toEqual({ EGP: -1800 }); // 9 people planned, nothing paid yet
    expect(s.perDiemExpected).toEqual({ EGP: 3600 });
    expect(s.perDiemVariance).toEqual({ EGP: 1900 - 3600 });
  });

  it("does not invent an expected per diem without a rate", () => {
    const s = summariseExpenses(list, days, { crewByDay: { "2027-01-13": 7 } });
    expect(s.perDiemExpected).toBeNull();
    expect(s.days[0].perDiemExpected).toBeNull();
    expect(s.notes.join(" ")).toMatch(/No per diem rate/);
  });

  it("includes days that only have expenses", () => {
    const s = summariseExpenses([ex({ day: "2027-01-05", category: "TRANSPORT", amount: 80 })], days);
    expect(s.days[0]).toMatchObject({ day: "2027-01-05", phase: "OUTSIDE" });
  });
});
