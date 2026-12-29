import { FlowRegister } from "../flow-register";
import { UnreadableNotice } from "../net-worth-summary";
import { StatementPage } from "../statement-page";

// Advisory mode (PRD 42 s2). One year at a time: its totals, then its lines.

export const dynamic = "force-dynamic";

export const metadata = { title: "Income and Expenses" };

export default async function IncomeExpensesPage({
  searchParams,
}: {
  searchParams: Promise<{ owner?: string | string[] }>;
}) {
  return (
    <StatementPage
      title="Income and Expenses"
      context="What came in and what went out, year by year. In US dollars."
      owner={(await searchParams).owner}
      sections={["income", "expenses"]}
      render={({ ownerName, sections, statements }) => (
        <>
          <UnreadableNotice
            count={statements.unreadable.income + statements.unreadable.expenses}
          />
          <FlowRegister
            income={sections.includes("income") ? statements.income : null}
            expenses={sections.includes("expenses") ? statements.expenses : null}
            readOnly={ownerName !== null}
          />
        </>
      )}
    />
  );
}
