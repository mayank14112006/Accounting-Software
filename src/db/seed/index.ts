import { createDatabase } from "../index.ts";
import { runMigrations } from "../migrate.ts";
import { seedChartOfAccounts } from "./chart-of-accounts.ts";

const { sqlite, db } = createDatabase();
try {
  runMigrations(db);
  const result = seedChartOfAccounts(db);
  console.log(
    `Seeded business=${result.businessId}, fy=${result.financialYearId}, groups=${result.groupCount}, accounts=${result.accountCount}`
  );
} finally {
  sqlite.close();
}
