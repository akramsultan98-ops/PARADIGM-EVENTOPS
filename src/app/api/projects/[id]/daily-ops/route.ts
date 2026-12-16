import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth/session";
import { db } from "@/lib/db";
import { projectScope } from "@/lib/scope";
import { buildDailyOpsWorkbook } from "@/server/services/daily-ops-workbook";

export const runtime = "nodejs";

/** Daily ops Excel: daily totals, per diem ledger, operations expenses (budget.read) and crew per day. */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const u = await getCurrentUser();
  if (!u) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!u.permissions.has("export.run")) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  const { id } = await params;
  const p = await db.project.findFirst({ where: { ...projectScope(u), id } });
  if (!p) return NextResponse.json({ error: "Not found" }, { status: 404 });
  const { buffer, fileName, financial } = await buildDailyOpsWorkbook(u, id);
  await db.auditLog.create({ data: { companyId: u.companyId, userId: u.id, projectId: id, action: "DAILY_OPS_EXPORTED", entityType: "Project", entityId: id, details: { includeFinancials: financial } } });
  return new NextResponse(new Uint8Array(buffer), { headers: { "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "content-disposition": `attachment; filename="${fileName}"`, "cache-control": "no-store" } });
}
