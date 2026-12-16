"use server";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { db } from "@/lib/db";
import { AuthorizationError, assertCan, requireUser } from "@/lib/auth/session";
import { projectScope } from "@/lib/scope";
import { audit } from "@/lib/audit";
import { notify } from "@/lib/notify";
import { DEPARTMENTS } from "@/lib/permissions";
import { EXPENSE_CATEGORIES, dayToDb, eventDays, isIsoDay, ledgerFor, normaliseRole, validateExpense, type ExpenseCategoryKey } from "@/engines/daily-ops";
import { canEditDepartment, crewEditable } from "@/server/services/daily-ops";
import { run } from "./_util";

const DEPT_KEYS = DEPARTMENTS.map((d) => d.key) as [string, ...string[]];
const CLOSED = ["CANCELLED", "COMPLETED"];
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use HH:MM").optional().or(z.literal("").transform(() => undefined));

async function scopedProject(projectId: string) {
  const u = await requireUser();
  const p = await db.project.findFirst({ where: { ...projectScope(u), id: z.string().min(1).max(40).parse(projectId) } });
  if (!p) throw new AuthorizationError("Project not found");
  return { u, p };
}

const refresh = (projectId: string) => { revalidatePath(`/projects/${projectId}/crew`); revalidatePath(`/projects/${projectId}/expenses`); };

// ───────────────────────────── crew per day ─────────────────────────────

const crewSchema = z.object({
  day: z.string().refine(isIsoDay, "Date must be YYYY-MM-DD"),
  departmentKey: z.enum(DEPT_KEYS),
  role: z.string().trim().min(2, "Role is required").max(60),
  planned: z.coerce.number().int().min(0).max(500),
  actual: z.union([z.literal(""), z.null(), z.undefined(), z.coerce.number().int().min(0).max(500)]).transform((v) => (v === "" || v == null ? null : v)),
  shiftStart: hhmm, shiftEnd: hhmm,
  note: z.string().trim().max(300).optional(),
});

/** Create or update one crew cell (project × day × department × role). Same role on the same day updates in place. */
export async function saveCrewDayAction(projectId: string, input: z.input<typeof crewSchema>) {
  return run(async () => {
    const { u, p } = await scopedProject(projectId);
    if (!crewEditable(u)) throw new AuthorizationError("Missing permission: schedule.edit");
    if (CLOSED.includes(p.status)) throw new Error("This project is closed");
    const d = crewSchema.parse(input);
    if (!canEditDepartment(u, d.departmentKey)) throw new AuthorizationError(`You can only plan crew for your own department`);
    const days = eventDays(p);
    const first = days[0]?.day, last = days.at(-1)?.day;
    if (first && last && (d.day < first || d.day > last)) throw new Error(`Pick a day between ${first} and ${last} (setup to dismantle)`);
    const role = normaliseRole(d.role), roleKey = role.toLowerCase();
    const key = { projectId_workDate_departmentKey_roleKey: { projectId: p.id, workDate: dayToDb(d.day), departmentKey: d.departmentKey, roleKey } };
    const row = await db.crewDayPlan.upsert({
      where: key,
      create: { projectId: p.id, workDate: dayToDb(d.day), departmentKey: d.departmentKey, role, roleKey, plannedCount: d.planned, actualCount: d.actual, shiftStart: d.shiftStart ?? null, shiftEnd: d.shiftEnd ?? null, note: d.note || null, createdById: u.id, updatedById: u.id },
      update: { role, plannedCount: d.planned, actualCount: d.actual, shiftStart: d.shiftStart ?? null, shiftEnd: d.shiftEnd ?? null, note: d.note || null, updatedById: u.id },
    });
    await audit({ companyId: u.companyId, userId: u.id, projectId: p.id, action: "CREW_DAY_SAVED", entityType: "CrewDayPlan", entityId: row.id, details: d });
    refresh(p.id);
    return { id: row.id };
  }, "Crew saved");
}

/** Copy every crew row of one day onto other days (e.g. "same team as setup day 1") without overwriting rows already planned there. */
export async function copyCrewDayAction(projectId: string, fromDay: string, toDays: string[]) {
  return run(async () => {
    const { u, p } = await scopedProject(projectId);
    if (!crewEditable(u)) throw new AuthorizationError("Missing permission: schedule.edit");
    if (CLOSED.includes(p.status)) throw new Error("This project is closed");
    const d = z.object({ fromDay: z.string().refine(isIsoDay), toDays: z.array(z.string().refine(isIsoDay)).min(1).max(60) }).parse({ fromDay, toDays });
    const valid = new Set(eventDays(p).map((x) => x.day));
    if (d.toDays.some((x) => !valid.has(x))) throw new Error("Target days must be inside setup-to-dismantle");
    const src = (await db.crewDayPlan.findMany({ where: { projectId: p.id, workDate: dayToDb(d.fromDay) } })).filter((r) => canEditDepartment(u, r.departmentKey));
    if (!src.length) throw new Error("Nothing planned on that day for your department(s)");
    const res = await db.crewDayPlan.createMany({
      data: d.toDays.filter((x) => x !== d.fromDay).flatMap((day) => src.map((r) => ({ projectId: p.id, workDate: dayToDb(day), departmentKey: r.departmentKey, role: r.role, roleKey: r.roleKey, plannedCount: r.plannedCount, shiftStart: r.shiftStart, shiftEnd: r.shiftEnd, note: r.note, createdById: u.id, updatedById: u.id }))),
      skipDuplicates: true,
    });
    await audit({ companyId: u.companyId, userId: u.id, projectId: p.id, action: "CREW_DAY_COPIED", entityType: "CrewDayPlan", details: { ...d, created: res.count } });
    refresh(p.id);
    return { created: res.count };
  }, "Crew copied");
}

export async function deleteCrewDayAction(id: string) {
  return run(async () => {
    const u = await requireUser();
    if (!crewEditable(u)) throw new AuthorizationError("Missing permission: schedule.edit");
    const row = await db.crewDayPlan.findFirst({ where: { id: z.string().min(1).max(40).parse(id), project: projectScope(u) }, include: { project: { select: { status: true } } } });
    if (!row) throw new AuthorizationError("Not found");
    if (CLOSED.includes(row.project.status)) throw new Error("This project is closed");
    if (!canEditDepartment(u, row.departmentKey)) throw new AuthorizationError("You can only change crew for your own department");
    await db.crewDayPlan.delete({ where: { id: row.id } });
    await audit({ companyId: u.companyId, userId: u.id, projectId: row.projectId, action: "CREW_DAY_DELETED", entityType: "CrewDayPlan", entityId: row.id, details: { day: row.workDate, role: row.role } });
    refresh(row.projectId);
  }, "Removed");
}

// ───────────────────────────── expenses ─────────────────────────────

const expenseSchema = z.object({
  day: z.string(),
  category: z.enum(EXPENSE_CATEGORIES),
  amount: z.coerce.number(),
  currency: z.string().trim().toUpperCase().default("EGP"),
  description: z.string().trim().max(300),
  departmentKey: z.union([z.enum(DEPT_KEYS), z.literal("")]).optional().transform((v) => v || null),
  payee: z.string().trim().max(120).optional().transform((v) => v || null),
  headcount: z.union([z.literal(""), z.null(), z.undefined(), z.coerce.number()]).transform((v) => (v === "" || v == null ? null : v)),
  paymentMethod: z.enum(["CASH", "CARD", "TRANSFER"]).default("CASH"),
  receiptDocumentId: z.string().max(40).optional().transform((v) => v || null),
});

/** Record money spent today. Per diem goes to its own ledger automatically; everything starts SUBMITTED. */
export async function recordExpenseAction(projectId: string, input: z.input<typeof expenseSchema>) {
  return run(async () => {
    const { u, p } = await scopedProject(projectId);
    assertCan(u, "expense.record");
    if (p.status === "CANCELLED") throw new Error("This project is cancelled");
    const d = expenseSchema.parse(input);
    const issues = validateExpense({ day: d.day, category: d.category, amount: d.amount, currency: d.currency, description: d.description, headcount: d.headcount, departmentKey: d.departmentKey }, eventDays(p));
    const errors = issues.filter((i) => i.severity === "error");
    if (errors.length) throw new Error(errors.map((i) => i.message).join("; "));
    const dept = d.departmentKey ?? u.primaryDepartment ?? null;
    if (!canEditDepartment(u, dept)) throw new AuthorizationError("You can only record expenses for your own department");
    if (d.receiptDocumentId) {
      const doc = await db.uploadedDocument.findFirst({ where: { id: d.receiptDocumentId, companyId: u.companyId, projectId: p.id, deletedAt: null } });
      if (!doc) throw new Error("Receipt not found on this project");
    }
    const ledger = ledgerFor(d.category as ExpenseCategoryKey);
    const e = await db.expense.create({ data: { projectId: p.id, spentOn: dayToDb(d.day), ledger, category: d.category, departmentKey: dept, description: d.description, amount: d.amount, currency: d.currency, payee: d.payee, headcount: d.headcount, paymentMethod: d.paymentMethod, receiptDocumentId: d.receiptDocumentId, recordedById: u.id } });
    await audit({ companyId: u.companyId, userId: u.id, projectId: p.id, action: "EXPENSE_RECORDED", entityType: "Expense", entityId: e.id, details: { ...d, ledger } });
    refresh(p.id);
    return { id: e.id, ledger, warnings: issues.filter((i) => i.severity === "warning").map((i) => i.message) };
  }, "Expense recorded");
}

/** Approve or reject — never your own entry; only a SUBMITTED entry can be decided (atomic claim, no double decisions). */
export async function decideExpenseAction(id: string, decision: "APPROVED" | "REJECTED", note?: string) {
  return run(async () => {
    const u = await requireUser();
    assertCan(u, "expense.approve");
    const d = z.object({ id: z.string().min(1).max(40), decision: z.enum(["APPROVED", "REJECTED"]), note: z.string().trim().max(300).optional() }).parse({ id, decision, note });
    if (d.decision === "REJECTED" && !d.note) throw new Error("Give a reason when rejecting");
    const e = await db.expense.findFirst({ where: { id: d.id, project: projectScope(u) } });
    if (!e) throw new AuthorizationError("Not found");
    if (e.recordedById === u.id) throw new AuthorizationError("You cannot approve an expense you recorded yourself");
    const claimed = await db.expense.updateMany({ where: { id: e.id, status: "SUBMITTED" }, data: { status: d.decision, decidedById: u.id, decidedAt: new Date(), decisionNote: d.note ?? null } });
    if (claimed.count !== 1) throw new Error("This expense was already decided — reload");
    await audit({ companyId: u.companyId, userId: u.id, projectId: e.projectId, action: `EXPENSE_${d.decision}`, entityType: "Expense", entityId: e.id, details: { note: d.note, amount: Number(e.amount), currency: e.currency } });
    if (d.decision === "REJECTED") await notify({ userIds: [e.recordedById] }, { companyId: u.companyId, projectId: e.projectId, type: "APPROVAL", title: `Expense rejected: ${e.description}`, body: d.note, link: `/projects/${e.projectId}/expenses` });
    refresh(e.projectId);
  }, decision === "APPROVED" ? "Approved" : "Rejected");
}

/** Remove a mistaken entry: the person who recorded it while it is still SUBMITTED. Decided entries stay for the record. */
export async function deleteExpenseAction(id: string) {
  return run(async () => {
    const u = await requireUser();
    assertCan(u, "expense.record");
    const e = await db.expense.findFirst({ where: { id: z.string().min(1).max(40).parse(id), project: projectScope(u) } });
    if (!e) throw new AuthorizationError("Not found");
    if (e.recordedById !== u.id) throw new AuthorizationError("Only the person who recorded it can delete it");
    const del = await db.expense.deleteMany({ where: { id: e.id, status: "SUBMITTED", recordedById: u.id } });
    if (del.count !== 1) throw new Error("Approved or rejected expenses cannot be deleted");
    await audit({ companyId: u.companyId, userId: u.id, projectId: e.projectId, action: "EXPENSE_DELETED", entityType: "Expense", entityId: e.id, details: { amount: Number(e.amount), currency: e.currency, description: e.description } });
    refresh(e.projectId);
  }, "Deleted");
}

/** Per diem per person per day for this project (drives expected per diem). Empty clears it. */
export async function setPerDiemRateAction(projectId: string, input: { amount: string; currency: string }) {
  return run(async () => {
    const { u, p } = await scopedProject(projectId);
    assertCan(u, "expense.approve");
    const d = z.object({ amount: z.union([z.literal(""), z.coerce.number().positive().max(1_000_000)]), currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/) }).parse(input);
    await db.project.update({ where: { id: p.id }, data: { perDiemRate: d.amount === "" ? null : d.amount, perDiemCurrency: d.amount === "" ? null : d.currency } });
    await audit({ companyId: u.companyId, userId: u.id, projectId: p.id, action: "PER_DIEM_RATE_SET", entityType: "Project", entityId: p.id, details: d });
    refresh(p.id);
  }, "Per diem rate saved");
}
