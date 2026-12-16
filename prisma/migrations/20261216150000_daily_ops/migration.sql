-- Daily operations: crew per day (all departments) and daily expenses with per diem as its own ledger.

-- CreateEnum
CREATE TYPE "ExpenseLedger" AS ENUM ('PER_DIEM', 'OPERATIONS');

-- CreateEnum
CREATE TYPE "ExpenseCategory" AS ENUM ('PER_DIEM', 'MEALS', 'TRANSPORT', 'FUEL', 'MATERIALS', 'TOOLS', 'RENTALS', 'PRINTING', 'LABOR_DAILY', 'ACCOMMODATION', 'COMMUNICATION', 'OTHER');

-- CreateEnum
CREATE TYPE "ExpenseStatus" AS ENUM ('SUBMITTED', 'APPROVED', 'REJECTED');

-- CreateEnum
CREATE TYPE "PaymentMethod" AS ENUM ('CASH', 'CARD', 'TRANSFER');

-- AlterTable
ALTER TABLE "Project" ADD COLUMN     "perDiemCurrency" TEXT,
ADD COLUMN     "perDiemRate" DECIMAL(14,2);

-- CreateTable
CREATE TABLE "CrewDayPlan" (
    "id" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "workDate" DATE NOT NULL,
    "departmentKey" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "roleKey" TEXT NOT NULL,
    "plannedCount" INTEGER NOT NULL,
    "actualCount" INTEGER,
    "shiftStart" TEXT,
    "shiftEnd" TEXT,
    "note" TEXT,
    "createdById" TEXT,
    "updatedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CrewDayPlan_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Expense" (
    "id" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "spentOn" DATE NOT NULL,
    "ledger" "ExpenseLedger" NOT NULL,
    "category" "ExpenseCategory" NOT NULL,
    "departmentKey" TEXT,
    "description" TEXT NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,
    "currency" TEXT NOT NULL,
    "payee" TEXT,
    "headcount" INTEGER,
    "paymentMethod" "PaymentMethod" NOT NULL DEFAULT 'CASH',
    "receiptDocumentId" TEXT,
    "status" "ExpenseStatus" NOT NULL DEFAULT 'SUBMITTED',
    "recordedById" TEXT NOT NULL,
    "decidedById" TEXT,
    "decidedAt" TIMESTAMP(3),
    "decisionNote" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Expense_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "CrewDayPlan_projectId_workDate_idx" ON "CrewDayPlan"("projectId", "workDate");

-- CreateIndex
CREATE UNIQUE INDEX "CrewDayPlan_projectId_workDate_departmentKey_roleKey_key" ON "CrewDayPlan"("projectId", "workDate", "departmentKey", "roleKey");

-- CreateIndex
CREATE INDEX "Expense_projectId_spentOn_idx" ON "Expense"("projectId", "spentOn");

-- CreateIndex
CREATE INDEX "Expense_projectId_ledger_status_idx" ON "Expense"("projectId", "ledger", "status");

-- AddForeignKey
ALTER TABLE "CrewDayPlan" ADD CONSTRAINT "CrewDayPlan_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Expense" ADD CONSTRAINT "Expense_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Database-level guards (not expressible in Prisma): per diem is its own ledger; counts and amounts are sane.
ALTER TABLE "Expense" ADD CONSTRAINT "Expense_ledger_matches_category" CHECK (("category" = 'PER_DIEM') = ("ledger" = 'PER_DIEM'));
ALTER TABLE "Expense" ADD CONSTRAINT "Expense_amount_positive" CHECK ("amount" > 0);
ALTER TABLE "Expense" ADD CONSTRAINT "Expense_per_diem_headcount" CHECK ("category" <> 'PER_DIEM' OR ("headcount" IS NOT NULL AND "headcount" >= 1));
ALTER TABLE "CrewDayPlan" ADD CONSTRAINT "CrewDayPlan_counts_non_negative" CHECK ("plannedCount" >= 0 AND ("actualCount" IS NULL OR "actualCount" >= 0));

-- New permissions on existing databases (the seed creates them for fresh demo databases).
INSERT INTO "Permission" ("id", "key", "description") VALUES
  ('perm_expense_record', 'expense.record', 'Record daily expenses and per diem, plan crew per day'),
  ('perm_expense_approve', 'expense.approve', 'Approve or reject daily expenses and per diem')
ON CONFLICT ("key") DO NOTHING;

INSERT INTO "RolePermission" ("roleId", "permissionId")
SELECT r."id", p."id" FROM "Role" r JOIN "Permission" p ON p."key" = 'expense.record'
WHERE r."key" IN ('SUPER_ADMIN', 'PROJECT_MANAGER', 'ACCOUNT_MANAGER', 'PRODUCTION_MANAGER', 'AV_MANAGER', 'LOGISTICS_MANAGER', 'ACCOMMODATION_MANAGER', 'CREATIVE_MANAGER', 'PROCUREMENT_MANAGER', 'FINANCE', 'DEPARTMENT_MEMBER')
ON CONFLICT DO NOTHING;

INSERT INTO "RolePermission" ("roleId", "permissionId")
SELECT r."id", p."id" FROM "Role" r JOIN "Permission" p ON p."key" = 'expense.approve'
WHERE r."key" IN ('SUPER_ADMIN', 'PROJECT_MANAGER', 'FINANCE')
ON CONFLICT DO NOTHING;
