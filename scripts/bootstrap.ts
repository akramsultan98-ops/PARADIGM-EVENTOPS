/**
 * Production bootstrap — safe to run on every deploy (idempotent, never deletes or overwrites data).
 *   • company "Paradigm LTD", every permission, every role with its permission list, every department
 *   • the first Super Admin, ONLY when BOOTSTRAP_ADMIN_EMAIL + BOOTSTRAP_ADMIN_PASSWORD are set and the
 *     company has no active Super Admin yet. Remove the two variables once you have signed in.
 * Never creates demo users or demo data (that is prisma/seed.ts, development only).
 *
 *   DATABASE_URL=… npx tsx scripts/bootstrap.ts
 */
import { PrismaClient } from "@prisma/client";
import bcrypt from "bcryptjs";
import { DEPARTMENTS, PERMISSIONS, ROLE_LABELS, ROLE_PERMISSIONS } from "../src/lib/permissions";

const db = new PrismaClient();

export async function bootstrap(env: NodeJS.ProcessEnv = process.env) {
  const company = await db.company.upsert({ where: { slug: "paradigm" }, update: {}, create: { name: "Paradigm LTD", slug: "paradigm", country: "EG", defaultCurrency: "EGP", timezone: "Africa/Cairo" } });
  const perms = new Map<string, string>();
  for (const [key, description] of Object.entries(PERMISSIONS)) perms.set(key, (await db.permission.upsert({ where: { key }, update: {}, create: { key, description } })).id);
  let grants = 0;
  for (const [key, list] of Object.entries(ROLE_PERMISSIONS)) {
    const role = await db.role.upsert({ where: { companyId_key: { companyId: company.id, key } }, update: {}, create: { companyId: company.id, key, name: ROLE_LABELS[key] ?? key } });
    // adds missing grants only — a permission removed by an administrator stays removed only if it is not in the code's matrix
    const r = await db.rolePermission.createMany({ data: list.map((p) => ({ roleId: role.id, permissionId: perms.get(p)! })), skipDuplicates: true });
    grants += r.count;
  }
  for (const d of DEPARTMENTS) {
    const existing = await db.department.findFirst({ where: { companyId: company.id, key: d.key } });
    if (!existing) await db.department.create({ data: { companyId: company.id, key: d.key, name: d.name, nameAr: d.nameAr } });
  }
  let admin: string | null = null;
  const email = env.BOOTSTRAP_ADMIN_EMAIL?.trim().toLowerCase();
  const password = env.BOOTSTRAP_ADMIN_PASSWORD;
  if (email && password) {
    if (password.length < 12) throw new Error("BOOTSTRAP_ADMIN_PASSWORD must be at least 12 characters");
    const hasAdmin = await db.user.count({ where: { companyId: company.id, active: true, deletedAt: null, isDemo: false, role: { key: "SUPER_ADMIN" } } });
    if (!hasAdmin && !(await db.user.findUnique({ where: { email } }))) {
      const role = await db.role.findUniqueOrThrow({ where: { companyId_key: { companyId: company.id, key: "SUPER_ADMIN" } } });
      const mgmt = await db.department.findFirstOrThrow({ where: { companyId: company.id, key: "MANAGEMENT" } });
      const u = await db.user.create({ data: { companyId: company.id, email, name: env.BOOTSTRAP_ADMIN_NAME?.trim() || "Administrator", passwordHash: await bcrypt.hash(password, 12), roleId: role.id, jobTitle: "Platform administrator", memberships: { create: { departmentId: mgmt.id, isManager: true } } } });
      await db.auditLog.create({ data: { companyId: company.id, userId: u.id, action: "BOOTSTRAP_ADMIN_CREATED", entityType: "User", entityId: u.id, details: { email } } });
      admin = email;
    }
  }
  return { companyId: company.id, newGrants: grants, adminCreated: admin };
}

if (process.argv[1]?.endsWith("bootstrap.ts")) {
  bootstrap()
    .then((r) => console.log(`bootstrap ok — new role grants: ${r.newGrants}${r.adminCreated ? `, first Super Admin created: ${r.adminCreated}` : ""}`))
    .catch((e) => { console.error("bootstrap failed:", e instanceof Error ? e.message : e); process.exitCode = 1; })
    .finally(() => db.$disconnect());
}
