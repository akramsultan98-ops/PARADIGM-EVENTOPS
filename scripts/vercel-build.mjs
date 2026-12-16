// Vercel build entry (package.json "vercel-build"). On PRODUCTION deploys only: apply pending migrations and run the
// idempotent bootstrap before building. Preview builds never touch the database.
import { execSync } from "node:child_process";

const run = (cmd) => execSync(cmd, { stdio: "inherit", env: process.env });
if (process.env.VERCEL_ENV === "production") {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set for Production — connect the database in Vercel first");
  run("npx prisma migrate deploy");
  run("npx tsx scripts/bootstrap.ts");
} else {
  console.log(`[vercel-build] VERCEL_ENV=${process.env.VERCEL_ENV ?? "unset"} — skipping migrations and bootstrap`);
}
run("npx prisma generate");
run("npx next build");
