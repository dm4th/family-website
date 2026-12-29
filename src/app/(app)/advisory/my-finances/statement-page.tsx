import Link from "next/link";

import { PageIntro } from "@/components/shell";
import { FINANCE_PATH } from "@/lib/personal-finance/shared";
import { loadStatements, logStatementView, type Statements } from "@/lib/personal-finance/items";
import type { StatementSection } from "@/lib/personal-finance/statements";
import { FinanceGate, ViewNotRecorded, openStatement } from "./vault-gate";

type Render = (view: {
  /** Null for one's own statement, which is the only one that can be edited. */
  ownerName: string | null;
  sections: StatementSection[];
  statements: Statements;
}) => React.ReactNode;

/** The frame both statements share: title, way back, gate, log, then figures. */
export function StatementPage({
  title,
  context,
  owner,
  sections,
  render,
}: {
  title: string;
  context: string;
  owner: string | string[] | undefined;
  sections: StatementSection[];
  render: Render;
}) {
  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-8">
      <div>
        <Link
          href={FINANCE_PATH}
          className="mb-6 inline-block py-1 text-sm text-foreground-muted underline-offset-4 hover:underline"
        >
          ← Back to My Finances
        </Link>
        <PageIntro mode="advisory" eyebrow="My Finances" title={title} context={context} />
      </div>
      <FinanceGate>
        <StatementContents owner={owner} sections={sections} render={render} />
      </FinanceGate>
    </div>
  );
}

async function StatementContents({
  owner,
  sections: wanted,
  render,
}: {
  owner: string | string[] | undefined;
  sections: StatementSection[];
  render: Render;
}) {
  const opened = await openStatement(owner, wanted);
  if (!opened.ok) return opened.instead;
  const { vault, shares, ownerId, ownerName, sections } = opened.access;

  // Someone else's: logged first, and not shown if it can't be.
  if (ownerName !== null && !(await logStatementView(vault, ownerId, sections))) {
    return <ViewNotRecorded />;
  }
  const statements = await loadStatements(vault, shares, ownerId, sections);
  return (
    <div className="flex flex-col gap-10">
      {ownerName !== null && (
        <p className="text-base text-foreground-muted">
          Shared by {ownerName}, to view only. {ownerName} can see each time you
          open this.
        </p>
      )}
      {render({ ownerName, sections, statements })}
    </div>
  );
}
