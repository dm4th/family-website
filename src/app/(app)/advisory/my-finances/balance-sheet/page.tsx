import {
  BriefingPanel,
  PanelEyebrow,
  PanelHeader,
  PanelTitle,
} from "@/components/shell";
import { BalanceRegister } from "../balance-register";
import { NetWorthSummary, UnreadableNotice } from "../net-worth-summary";
import { StatementPage } from "../statement-page";

// Advisory mode (PRD 42 s2). Net worth leads; the lines behind it follow.

export const dynamic = "force-dynamic";

export const metadata = { title: "Balance Sheet" };

export default async function BalanceSheetPage({
  searchParams,
}: {
  searchParams: Promise<{ owner?: string | string[] }>;
}) {
  return (
    <StatementPage
      title="Balance Sheet"
      context="What's owned and what's owed, each with its value on a date. In US dollars."
      owner={(await searchParams).owner}
      sections={["balance_sheet"]}
      render={({ ownerName, statements }) => (
        <>
          <UnreadableNotice count={statements.unreadable.balance_sheet} />
          {statements.balance.length > 0 && (
            <BriefingPanel>
              <PanelHeader>
                <PanelEyebrow>Summary</PanelEyebrow>
                <PanelTitle>Net Worth</PanelTitle>
              </PanelHeader>
              <NetWorthSummary lines={statements.balance} />
            </BriefingPanel>
          )}
          <BalanceRegister lines={statements.balance} readOnly={ownerName !== null} />
        </>
      )}
    />
  );
}
