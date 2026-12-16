import "server-only";
import { db, num } from "@/lib/db";
import type { AuthUser } from "@/lib/auth/session";
import { canReadFinancials } from "@/lib/financial";
import {
  buildCrewGrid, crewByDay, dbToDay, eventDays, suggestionsFromAssignments, summariseExpenses,
  type CrewEntry, type ExpenseCategoryKey, type ExpenseLedgerKey, type ExpenseRecord, type ExpenseStatusKey,
} from "@/engines/daily-ops";

/** Roles that plan and edit crew / expenses for every department of a project. */
export const ALL_DEPARTMENT_ROLES = ["SUPER_ADMIN", "PROJECT_MANAGER", "ACCOUNT_MANAGER", "FINANCE"];

/** Departments a user may edit crew rows or record expenses for (null = all). */
export function editableDepartments(u: Pick<AuthUser, "role" | "departments" | "approvalDepartment">): Set<string> | null {
  if (ALL_DEPARTMENT_ROLES.includes(u.role)) return null;
  const s = new Set(u.departments.map((d) => d.key));
  if (u.approvalDepartment) s.add(u.approvalDepartment);
  return s;
}

export function canEditDepartment(u: Pick<AuthUser, "role" | "departments" | "approvalDepartment">, departmentKey: string | null) {
  const s = editableDepartments(u);
  return s === null || (departmentKey != null && s.has(departmentKey));
}

export const crewEditable = (u: AuthUser) => u.permissions.has("schedule.edit") || u.permissions.has("execution.update") || u.permissions.has("expense.record");

/**
 * Everything the Crew and Expenses tabs and the daily-ops workbook show. Money is loaded only for users
 * with budget.read; anyone else sees their own expense entries only (financial confidentiality, P1-2).
 */
export async function loadDailyOps(u: AuthUser, projectId: string) {
  const p = await db.project.findFirstOrThrow({ where: { id: projectId, companyId: u.companyId, deletedAt: null } });
  const days = eventDays(p);
  const fin = canReadFinancials(u);
  const [crew, assignments, expenses] = await Promise.all([
    db.crewDayPlan.findMany({ where: { projectId }, orderBy: [{ workDate: "asc" }, { departmentKey: "asc" }, { role: "asc" }] }),
    db.laborAssignment.findMany({ where: { projectId }, include: { laborCategory: { select: { key: true, name: true } } } }),
    db.expense.findMany({ where: { projectId, ...(fin ? {} : { recordedById: u.id }) }, orderBy: [{ spentOn: "desc" }, { createdAt: "desc" }] }),
  ]);
  const entries: CrewEntry[] = crew.map((c) => ({ day: dbToDay(c.workDate), departmentKey: c.departmentKey, role: c.role, planned: c.plannedCount, actual: c.actualCount }));
  const suggestions = suggestionsFromAssignments(assignments.map((a) => ({ workDate: a.workDate, crewSize: a.crewSize, tradeKey: a.laborCategory.key, tradeName: a.laborCategory.name })));
  const grid = buildCrewGrid(days, entries, suggestions);
  const records: ExpenseRecord[] = expenses.map((e) => ({ id: e.id, day: dbToDay(e.spentOn), ledger: e.ledger as ExpenseLedgerKey, category: e.category as ExpenseCategoryKey, departmentKey: e.departmentKey, amount: Number(e.amount), currency: e.currency, headcount: e.headcount, status: e.status as ExpenseStatusKey }));
  const rate = fin && p.perDiemRate != null ? { amount: num(p.perDiemRate)!, currency: p.perDiemCurrency ?? p.currency } : null;
  const summary = summariseExpenses(records, days, { crewByDay: crewByDay(grid), perDiemRate: rate });
  const userIds = [...new Set(expenses.flatMap((e) => [e.recordedById, e.decidedById]).filter(Boolean) as string[])];
  const users = new Map((await db.user.findMany({ where: { id: { in: userIds }, companyId: u.companyId }, select: { id: true, name: true } })).map((x) => [x.id, x.name]));
  return {
    project: p, days, grid, crew, summary, financial: fin, perDiemRate: rate,
    expenses: expenses.map((e) => ({ ...e, day: dbToDay(e.spentOn), amount: Number(e.amount), recordedBy: users.get(e.recordedById) ?? "—", decidedBy: e.decidedById ? users.get(e.decidedById) ?? "—" : null })),
  };
}
export type DailyOps = Awaited<ReturnType<typeof loadDailyOps>>;
