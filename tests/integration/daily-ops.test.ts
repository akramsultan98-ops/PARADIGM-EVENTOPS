import { beforeAll, describe, expect, it, vi } from "vitest";
import { PrismaClient } from "@prisma/client";
import type { AuthUser } from "@/lib/auth/session";
import { eventDays } from "@/engines/daily-ops";
import { demo, loadUser, ok } from "../support/session";

/**
 * Daily operations: crew per day for every department, expenses with per diem in its own ledger,
 * approvals (four-eyes, atomic), financial confidentiality and the Excel export.
 */
const S = vi.hoisted(() => ({ user: null as unknown as import("@/lib/auth/session").AuthUser }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }), headers: async () => new Headers() }));
vi.mock("@/lib/auth/session", async (orig) => ({ ...(await orig<typeof import("@/lib/auth/session")>()), requireUser: vi.fn(async () => S.user), getCurrentUser: vi.fn(async () => S.user) }));

const db = new PrismaClient();
const as = async (email: string) => { S.user = await loadUser(email); return S.user as AuthUser; };
const fail = (r: { ok: boolean; error?: string }, re: RegExp) => { expect(r.ok).toBe(false); expect(r.error).toMatch(re); };
let projectId = "", day1 = "", day2 = "", lastDay = "";

beforeAll(async () => {
  const p = await db.project.findFirstOrThrow({ where: { code: "DEMO-HRG-2703" } });
  projectId = p.id;
  const days = eventDays(p);
  day1 = days[0].day; day2 = days[1].day; lastDay = days.at(-1)!.day;
  await db.crewDayPlan.deleteMany({ where: { projectId } });
  await db.expense.deleteMany({ where: { projectId } });
});

describe("crew per day", () => {
  it("the PM plans any department and role; the same role on the same day updates in place", async () => {
    const { saveCrewDayAction } = await import("@/server/actions/daily-ops");
    await as(demo.pm);
    ok(await saveCrewDayAction(projectId, { day: day1, departmentKey: "AV", role: "Electrician", planned: 2 }));
    ok(await saveCrewDayAction(projectId, { day: day1, departmentKey: "LOGISTICS", role: "Driver", planned: 3 }));
    ok(await saveCrewDayAction(projectId, { day: day1, departmentKey: "ACCOUNT", role: "Hostess", planned: 6 }));
    ok(await saveCrewDayAction(projectId, { day: day1, departmentKey: "AV", role: " electrician ", planned: 4, actual: 3 }));
    const rows = await db.crewDayPlan.findMany({ where: { projectId, departmentKey: "AV" } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ plannedCount: 4, actualCount: 3 });
  });

  it("rejects days outside setup-to-dismantle and negative counts", async () => {
    const { saveCrewDayAction } = await import("@/server/actions/daily-ops");
    await as(demo.pm);
    fail(await saveCrewDayAction(projectId, { day: "2020-01-01", departmentKey: "AV", role: "Rigger", planned: 1 }), /Pick a day between/);
    expect((await saveCrewDayAction(projectId, { day: day1, departmentKey: "AV", role: "Rigger", planned: -1 })).ok).toBe(false);
  });

  it("a department manager only plans crew for their own department", async () => {
    const { saveCrewDayAction, deleteCrewDayAction } = await import("@/server/actions/daily-ops");
    await as(demo.production);
    ok(await saveCrewDayAction(projectId, { day: day2, departmentKey: "PRODUCTION", role: "Carpenter", planned: 5 }));
    fail(await saveCrewDayAction(projectId, { day: day2, departmentKey: "AV", role: "Rigger", planned: 2 }), /own department/);
    const av = await db.crewDayPlan.findFirstOrThrow({ where: { projectId, departmentKey: "AV" } });
    fail(await deleteCrewDayAction(av.id), /own department/);
  });

  it("a viewer cannot plan crew", async () => {
    const { saveCrewDayAction } = await import("@/server/actions/daily-ops");
    await as(demo.viewer);
    fail(await saveCrewDayAction(projectId, { day: day1, departmentKey: "AV", role: "Rigger", planned: 1 }), /permission/i);
  });

  it("copies a day's crew without overwriting what is already planned", async () => {
    const { copyCrewDayAction } = await import("@/server/actions/daily-ops");
    await as(demo.pm);
    const r = ok<{ created: number }>(await copyCrewDayAction(projectId, day1, [day2, lastDay]));
    expect(r.created).toBe(6); // 3 rows × 2 days (day 2 had only a carpenter)
    const carp = await db.crewDayPlan.findFirstOrThrow({ where: { projectId, departmentKey: "PRODUCTION", roleKey: "carpenter" } });
    expect(carp.plannedCount).toBe(5);
    const copiedElectrician = await db.crewDayPlan.findFirstOrThrow({ where: { projectId, departmentKey: "AV", roleKey: "electrician", workDate: new Date(`${day2}T00:00:00Z`) } });
    expect(copiedElectrician.actualCount).toBeNull(); // only the plan is copied, never who came
  });
});

describe("expenses with per diem kept separate", () => {
  it("per diem goes to its own ledger and needs a headcount; other categories go to operations", async () => {
    const { recordExpenseAction } = await import("@/server/actions/daily-ops");
    await as(demo.member);
    fail(await recordExpenseAction(projectId, { day: day1, category: "PER_DIEM", amount: 1200, currency: "EGP", description: "Per diem setup day 1", headcount: "" }), /number of people/);
    const pd = ok<{ id: string; ledger: string }>(await recordExpenseAction(projectId, { day: day1, category: "PER_DIEM", amount: 1200, currency: "EGP", description: "Per diem setup day 1", headcount: 6 }));
    expect(pd.ledger).toBe("PER_DIEM");
    const meal = ok<{ id: string; ledger: string }>(await recordExpenseAction(projectId, { day: day1, category: "MEALS", amount: 350.5, currency: "egp", description: "Water and lunch" }));
    expect(meal.ledger).toBe("OPERATIONS");
    const row = await db.expense.findUniqueOrThrow({ where: { id: meal.id } });
    expect(row).toMatchObject({ status: "SUBMITTED", currency: "EGP", departmentKey: "PRODUCTION" });
    expect(Number(row.amount)).toBe(350.5);
  });

  it("the database itself refuses a per diem outside the per diem ledger", async () => {
    const u = await loadUser(demo.member);
    await expect(db.expense.create({ data: { projectId, spentOn: new Date(`${day1}T00:00:00Z`), ledger: "OPERATIONS", category: "PER_DIEM", description: "x", amount: 1, currency: "EGP", headcount: 1, recordedById: u.id } })).rejects.toThrow();
  });

  it("rejects bad amounts and other departments for department staff", async () => {
    const { recordExpenseAction } = await import("@/server/actions/daily-ops");
    await as(demo.member);
    for (const amount of [0, -10, 1.234, 50_000_000]) expect((await recordExpenseAction(projectId, { day: day1, category: "FUEL", amount, currency: "EGP", description: "Fuel" })).ok).toBe(false);
    fail(await recordExpenseAction(projectId, { day: day1, category: "FUEL", amount: 100, currency: "EGP", description: "Fuel", departmentKey: "AV" }), /own department/);
  });

  it("a receipt must belong to the same project", async () => {
    const { recordExpenseAction } = await import("@/server/actions/daily-ops");
    await as(demo.member);
    fail(await recordExpenseAction(projectId, { day: day1, category: "MEALS", amount: 10, currency: "EGP", description: "Snacks", receiptDocumentId: "does-not-exist" }), /Receipt not found/);
  });

  it("nobody approves their own expense; a decision happens once; rejection needs a reason", async () => {
    const { recordExpenseAction, decideExpenseAction } = await import("@/server/actions/daily-ops");
    await as(demo.finance);
    const own = ok<{ id: string }>(await recordExpenseAction(projectId, { day: day1, category: "RENTALS", amount: 900, currency: "EGP", description: "Generator rental" }));
    fail(await decideExpenseAction(own.id, "APPROVED"), /recorded yourself/);
    await as(demo.pm);
    fail(await decideExpenseAction(own.id, "REJECTED"), /reason/);
    ok(await decideExpenseAction(own.id, "APPROVED"));
    fail(await decideExpenseAction(own.id, "REJECTED", "changed my mind"), /already decided/);
    await as(demo.member);
    fail(await decideExpenseAction(own.id, "APPROVED"), /permission/i);
  });

  it("parallel approvals decide an expense exactly once", async () => {
    const { recordExpenseAction, decideExpenseAction } = await import("@/server/actions/daily-ops");
    await as(demo.member);
    const e = ok<{ id: string }>(await recordExpenseAction(projectId, { day: day2, category: "TRANSPORT", amount: 240, currency: "EGP", description: "Microbus to venue" }));
    await as(demo.finance);
    const results = await Promise.all([decideExpenseAction(e.id, "APPROVED"), decideExpenseAction(e.id, "APPROVED")]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
  });

  it("only the recorder deletes, and only while it is still submitted", async () => {
    const { recordExpenseAction, deleteExpenseAction, decideExpenseAction } = await import("@/server/actions/daily-ops");
    await as(demo.member);
    const a = ok<{ id: string }>(await recordExpenseAction(projectId, { day: day2, category: "OTHER", amount: 15, currency: "EGP", description: "Typo entry" }));
    const b = ok<{ id: string }>(await recordExpenseAction(projectId, { day: day2, category: "OTHER", amount: 20, currency: "EGP", description: "Tape" }));
    await as(demo.pm);
    fail(await deleteExpenseAction(a.id), /Only the person who recorded it|permission/i);
    ok(await decideExpenseAction(b.id, "APPROVED"));
    await as(demo.member);
    ok(await deleteExpenseAction(a.id));
    fail(await deleteExpenseAction(b.id), /cannot be deleted/);
  });
});

describe("daily totals, confidentiality and export", () => {
  it("summary keeps per diem and operations apart and compares per diem with crew × rate", async () => {
    const { setPerDiemRateAction } = await import("@/server/actions/daily-ops");
    const { loadDailyOps } = await import("@/server/services/daily-ops");
    const pm = await as(demo.pm);
    ok(await setPerDiemRateAction(projectId, { amount: "250", currency: "EGP" }));
    const ops = await loadDailyOps(pm, projectId);
    const d1 = ops.summary.days.find((d) => d.day === day1)!;
    expect(d1.perDiem.pending).toEqual({ EGP: 1200 });
    expect(d1.perDiem.headcountPaid).toBe(6);
    // crew on day 1: electricians came 3 (planned 4) + 3 drivers + 6 hostesses = 12 → 12 × 250
    expect(d1.crew).toBe(12);
    expect(d1.perDiemExpected).toEqual({ EGP: 3000 });
    expect(d1.perDiemVariance).toEqual({ EGP: -1800 });
    expect(d1.operations.approved).toEqual({ EGP: 900 });
    expect(d1.operations.pending).toEqual({ EGP: 350.5 });
    expect(d1.dayTotal).toEqual({ EGP: 2450.5 });
  });

  it("staff without budget.read see only their own entries and no per diem rate", async () => {
    const { loadDailyOps } = await import("@/server/services/daily-ops");
    const member = await as(demo.member);
    const ops = await loadDailyOps(member, projectId);
    expect(ops.financial).toBe(false);
    expect(ops.perDiemRate).toBeNull();
    expect(ops.expenses.every((e) => e.recordedById === member.id)).toBe(true);
    expect(ops.expenses.some((e) => e.description === "Generator rental")).toBe(false);
  });

  it("the Excel export has the per diem sheet apart from operations; without budget.read only crew", async () => {
    const ExcelJS = (await import("exceljs")).default;
    const { buildDailyOpsWorkbook } = await import("@/server/services/daily-ops-workbook");
    const read = async (buf: Buffer) => { const wb = new ExcelJS.Workbook(); await wb.xlsx.load(buf as unknown as ArrayBuffer); return wb; };
    const full = await read((await buildDailyOpsWorkbook(await as(demo.pm), projectId)).buffer);
    expect(full.worksheets.map((w) => w.name)).toEqual(["Daily summary", "Per diem", "Operations expenses", "Crew per day"]);
    const perDiemText = JSON.stringify(full.getWorksheet("Per diem")!.getSheetValues());
    expect(perDiemText).toContain("Per diem setup day 1");
    expect(perDiemText).not.toContain("Water and lunch");
    const crewOnly = await read((await buildDailyOpsWorkbook(await as(demo.production), projectId)).buffer);
    expect(crewOnly.worksheets.map((w) => w.name)).toEqual(["Crew per day"]);
  });
});

/** Collects the text a server component tree renders (client components stay unrendered, their props are walked). */
function texts(node: unknown, out: string[] = [], depth = 0): string[] {
  if (depth > 60 || node == null || typeof node === "boolean") return out;
  if (typeof node === "string" || typeof node === "number") { out.push(String(node)); return out; }
  if (Array.isArray(node)) { node.forEach((n) => texts(n, out, depth + 1)); return out; }
  if (typeof node === "object" && "props" in (node as object)) {
    const props = (node as { props: Record<string, unknown> }).props ?? {};
    for (const [k, v] of Object.entries(props)) if (k === "children" || k === "title" || k === "description") texts(v, out, depth + 1);
  }
  return out;
}

describe("Crew and Expenses tabs render for each role", () => {
  it("the PM sees both ledgers and the crew grid; staff see only their own entries", async () => {
    const { CrewTab, ExpensesTab } = await import("@/components/project/tab-daily-ops");
    await as(demo.pm);
    const crew = texts(await CrewTab({ id: projectId })).join(" ");
    expect(crew).toContain("Crew per day");
    expect(crew.toLowerCase()).toContain("electrician");
    expect(crew).toContain("Hostess");
    const exp = texts(await ExpensesTab({ id: projectId })).join(" ");
    expect(exp).toContain("Per diem ledger");
    expect(exp).toContain("Daily totals");
    expect(exp).toContain("Generator rental");
    await as(demo.member);
    const own = texts(await ExpensesTab({ id: projectId })).join(" ");
    expect(own).not.toContain("Daily totals");
    expect(own).not.toContain("Generator rental");
    expect(own).toContain("Per diem setup day 1");
  });
});
