import Link from "next/link";

import { Button } from "@/components/ui/button";
import {
  ActivityDigest,
  ActivityDigestItem,
  BriefingPanel,
  PageIntro,
  PanelBody,
  PanelDescription,
  PanelEyebrow,
  PanelHeader,
  PanelTitle,
  SectionRule,
  StatLine,
} from "@/components/shell";
import { formatLongDate, formatShortDate } from "@/lib/dates";
import { resolveViewer } from "@/lib/guest";
import {
  FINANCE_PATH,
  FINANCE_SECTIONS,
  MAX_FINANCE_BYTES,
  financeSectionLabel,
  formatFileSize,
} from "@/lib/personal-finance/shared";
import { formatMoneyShort } from "@/lib/personal-finance/money";
import { loadStatements, type Statements } from "@/lib/personal-finance/items";
import {
  STATEMENT_SECTIONS,
  yearTotal,
  yearsOf,
  type StatementSection,
} from "@/lib/personal-finance/statements";
import {
  loadDocuments,
  loadEvents,
  loadShares,
  mayDecrypt,
  openVault,
  type FinanceDocument,
  type FinanceEventRow,
  type Vault,
} from "@/lib/personal-finance/vault";
import {
  DeleteDocumentButton,
  OpenDocumentName,
  ReplaceDocumentButton,
} from "./document-controls";
import { NetWorthSummary, UnreadableNotice } from "./net-worth-summary";
import { SectionUpload } from "./section-upload";
import { SharePanel } from "./share-panel";
import { FinanceGate, VaultRefused } from "./vault-gate";

// Advisory mode: one person's own papers (PRD 42). Their statements at a glance
// lead, then the register of documents; sharing and the record sit beneath.

export const dynamic = "force-dynamic";

export const metadata = { title: "My Finances" };

export default async function MyFinancesPage({
  searchParams,
}: {
  searchParams: Promise<{ activity?: string | string[] }>;
}) {
  // ?activity=N is the Nth page of older activity.
  const { activity } = await searchParams;
  const activityPage =
    typeof activity === "string" && /^[1-9]\d{0,4}$/.test(activity)
      ? Number(activity)
      : 0;
  const isGuest = (await resolveViewer())?.isGuest;
  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-10">
      <PageIntro
        mode="advisory"
        eyebrow="Advisory"
        title="My Finances"
        context={
          isGuest
            ? "Finances that a family member has shared with you, to view only."
            : "Your own estate plan, income, expenses and balance sheet. Only you can open them, plus anyone you share with by name."
        }
      />
      <FinanceGate>
        <VaultContents activityPage={activityPage} />
      </FinanceGate>
    </div>
  );
}

async function VaultContents({ activityPage }: { activityPage: number }) {
  const opened = await openVault();
  if (!opened.ok) return <VaultRefused reason={opened.reason} />;
  const { vault } = opened;

  const shares = await loadShares(vault);
  const [documents, { data: sharedOwners }, statements, sharedStatements] =
    await Promise.all([
      loadDocuments(vault, shares),
      vault.supabase.rpc("personal_finance_shared_owners"),
      loadStatements(vault, shares, vault.userId, STATEMENT_SECTIONS),
      // Only whether there is one. Someone else's figures are read when their
      // statement is opened, and that is logged.
      vault.supabase
        .from("personal_finance_items")
        .select("owner_id, section")
        .neq("owner_id", vault.userId)
        .returns<{ owner_id: string; section: StatementSection }[]>(),
    ]);
  const mine = documents.filter((d) => d.ownerId === vault.userId);
  const received = ((sharedOwners ?? []) as {
    owner_id: string;
    full_name: string | null;
  }[])
    .map((owner) => ({
      id: owner.owner_id,
      name: owner.full_name?.trim() || "A family member",
      sections: shares
        .filter((s) => s.owner_id === owner.owner_id)
        .map((s) => s.section),
      documents: documents.filter((d) => d.ownerId === owner.owner_id),
      statements: new Set(
        (sharedStatements.data ?? [])
          .filter(
            (i) =>
              i.owner_id === owner.owner_id &&
              mayDecrypt(vault, shares, i.owner_id, i.section),
          )
          .map((i) => i.section),
      ),
    }))
    .filter((owner) => owner.sections.length > 0);

  return (
    <div className="flex flex-col gap-10">
      {!vault.isGuest && <AtAGlance statements={statements} />}
      {!vault.isGuest && <OwnRegister documents={mine} />}
      {received.map((owner) => (
        <SharedRegister key={owner.id} {...owner} />
      ))}
      {vault.isGuest ? (
        received.length === 0 && (
          <BriefingPanel className="max-w-2xl">
            <p className="text-base text-foreground-muted">
              Nothing is shared with you right now.
            </p>
          </BriefingPanel>
        )
      ) : (
        <OwnerControls
          vault={vault}
          documents={mine}
          statements={statements}
          shares={shares.filter((s) => s.owner_id === vault.userId)}
          activityPage={activityPage}
        />
      )}
    </div>
  );
}

const BALANCE_SHEET_PATH = `${FINANCE_PATH}/balance-sheet`;
const INCOME_EXPENSES_PATH = `${FINANCE_PATH}/income-expenses`;

function AtAGlance({ statements }: { statements: Statements }) {
  const { balance, income, expenses, unreadable } = statements;
  const year = yearsOf([...income, ...expenses])[0];
  const empty = balance.length === 0 && !year;
  const thisYear = year && (
    <StatLine
      label={`${year} income less expenses`}
      value={formatMoneyShort(yearTotal(income, year) - yearTotal(expenses, year))}
    />
  );
  return (
    <BriefingPanel>
      <PanelHeader>
        <PanelEyebrow>Statements</PanelEyebrow>
        <PanelTitle>At a Glance</PanelTitle>
        {empty && (
          <PanelDescription>
            Keep a simple balance sheet, and a note of what comes in and goes
            out. Update them a few times a year and your net worth over time
            appears here. Figures, names and notes are encrypted before
            they&rsquo;re stored.
          </PanelDescription>
        )}
      </PanelHeader>
      <PanelBody>
        <UnreadableNotice
          count={unreadable.balance_sheet + unreadable.income + unreadable.expenses}
        />
        {balance.length > 0 ? (
          <NetWorthSummary lines={balance}>{thisYear}</NetWorthSummary>
        ) : (
          thisYear
        )}
        <div className="flex flex-wrap gap-3">
          <Button asChild variant="outline">
            <Link href={BALANCE_SHEET_PATH}>
              {balance.length > 0 ? "Open Balance Sheet" : "Start a Balance Sheet"}
            </Link>
          </Button>
          <Button asChild variant="outline">
            <Link href={INCOME_EXPENSES_PATH}>
              {year ? "Open Income and Expenses" : "Start Income and Expenses"}
            </Link>
          </Button>
        </div>
      </PanelBody>
    </BriefingPanel>
  );
}

function DocumentMeta({ doc }: { doc: FinanceDocument }) {
  return (
    <span className="text-sm text-foreground-subtle">
      Added {formatLongDate(doc.uploadedAt)}
      {" · "}
      {formatFileSize(doc.sizeBytes)}
    </span>
  );
}

function OwnRegister({ documents }: { documents: FinanceDocument[] }) {
  return (
    <BriefingPanel>
      <PanelHeader>
        <PanelEyebrow>The register</PanelEyebrow>
        <PanelTitle>Your Papers</PanelTitle>
        <PanelDescription>
          {documents.length === 0
            ? "Nothing here yet. This page only ever opens with your authenticator app, or a passkey backed by it. Files are encrypted on your device before they're stored."
            : "Files are encrypted on your device before they're stored. Click a name to open it."}{" "}
          PDFs, photos, and Word, Excel or CSV files, up to{" "}
          {Math.round(MAX_FINANCE_BYTES / 1024 / 1024)}MB each.
        </PanelDescription>
      </PanelHeader>
      <div className="flex flex-col divide-y divide-border border-t border-border">
        {FINANCE_SECTIONS.map((section) => {
          const inSection = documents.filter((d) => d.section === section.key);
          const current = inSection.filter((d) => !d.superseded);
          const earlier = inSection.filter((d) => d.superseded);
          return (
            <section
              key={section.key}
              aria-labelledby={`finance-${section.key}`}
              className="grid gap-5 py-7 lg:grid-cols-[1fr_15rem] lg:gap-10"
            >
              <div className="flex min-w-0 flex-col gap-3">
                <div className="flex flex-col gap-1">
                  <h3
                    id={`finance-${section.key}`}
                    className="font-display text-xl text-foreground"
                  >
                    {section.label}
                  </h3>
                  <p className="text-sm text-foreground-muted">
                    {section.description}
                  </p>
                </div>
                {current.length > 0 && (
                  <ul className="flex flex-col divide-y divide-border">
                    {current.map((doc) => (
                      <li
                        key={doc.id}
                        className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-3"
                      >
                        <div className="flex min-w-0 flex-col items-start gap-0.5">
                          <OpenDocumentName id={doc.id} name={doc.name} mime={doc.mime} />
                          <DocumentMeta doc={doc} />
                        </div>
                        <div className="-ml-3 flex items-center sm:ml-0">
                          <ReplaceDocumentButton
                            id={doc.id}
                            name={doc.name}
                            section={doc.section}
                          />
                          <DeleteDocumentButton id={doc.id} name={doc.name} />
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
                {earlier.length > 0 && (
                  <details className="text-sm text-foreground-muted">
                    <summary className="cursor-pointer py-1">
                      Earlier versions ({earlier.length}), visible only to you
                    </summary>
                    <ul className="flex flex-col divide-y divide-border">
                      {earlier.map((doc) => (
                        <li
                          key={doc.id}
                          className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-2"
                        >
                          <div className="flex min-w-0 flex-col items-start gap-0.5">
                            <OpenDocumentName id={doc.id} name={doc.name} mime={doc.mime} />
                            <DocumentMeta doc={doc} />
                          </div>
                          <DeleteDocumentButton id={doc.id} name={doc.name} />
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
              </div>
              <SectionUpload section={section.key} />
            </section>
          );
        })}
      </div>
    </BriefingPanel>
  );
}

function SharedRegister({
  name,
  sections,
  documents,
  statements,
  id,
}: {
  id: string;
  name: string;
  sections: (string | null)[];
  documents: FinanceDocument[];
  /** The shared sections that have a statement to open. */
  statements: Set<StatementSection>;
}) {
  const everything = sections.includes(null);
  const flows = [
    statements.has("income") && "Income",
    statements.has("expenses") && "Expenses",
  ].filter(Boolean);
  return (
    <BriefingPanel>
      <PanelHeader>
        <PanelEyebrow>Shared with you</PanelEyebrow>
        <PanelTitle>{name}</PanelTitle>
        <PanelDescription>
          {everything ? "Everything" : sections.map(financeSectionLabel).join(", ")}
          , to view only. {name} can see each time you open something.
        </PanelDescription>
      </PanelHeader>
      <PanelBody>
        {statements.size > 0 && (
          <div className="flex flex-wrap gap-3">
            {/* Not prefetched: opening one is logged. */}
            {statements.has("balance_sheet") && (
              <Button asChild variant="outline">
                <Link href={`${BALANCE_SHEET_PATH}?owner=${id}`} prefetch={false}>
                  Open Balance Sheet
                </Link>
              </Button>
            )}
            {flows.length > 0 && (
              <Button asChild variant="outline">
                <Link href={`${INCOME_EXPENSES_PATH}?owner=${id}`} prefetch={false}>
                  Open {flows.join(" and ")}
                </Link>
              </Button>
            )}
          </div>
        )}
        {documents.length === 0 ? (
          statements.size === 0 && <p className="text-sm text-foreground-subtle">Nothing here yet.</p>
        ) : (
          FINANCE_SECTIONS.map((section) => ({
            ...section,
            docs: documents.filter((d) => d.section === section.key),
          }))
            .filter((s) => s.docs.length > 0)
            .map((s) => (
              <section key={s.key} className="flex flex-col gap-2">
                <h3 className="eyebrow text-accent-advisory">{s.label}</h3>
                <ul className="flex flex-col divide-y divide-border border-y border-border">
                  {s.docs.map((doc) => (
                    <li key={doc.id} className="flex flex-col items-start gap-0.5 py-3">
                      <OpenDocumentName id={doc.id} name={doc.name} mime={doc.mime} />
                      <DocumentMeta doc={doc} />
                    </li>
                  ))}
                </ul>
              </section>
            ))
        )}
      </PanelBody>
    </BriefingPanel>
  );
}

function activityHref(page: number): string {
  return page === 0 ? FINANCE_PATH : `${FINANCE_PATH}?activity=${page}`;
}

function eventTitle(
  e: FinanceEventRow,
  names: Map<string, string>,
  nameOf: (id: string | null) => string,
): string {
  // Names are encrypted and go when a document does, so the log can't say
  // what a removed file was called.
  const doc =
    (e.document_id && names.get(e.document_id)) ||
    `a document since removed from ${financeSectionLabel(e.section)}`;
  const what = financeSectionLabel(e.section);
  const line = (e.item_id && names.get(e.item_id)) || "a line since removed";
  switch (e.event) {
    case "uploaded":
      return `Added ${doc}`;
    case "replaced":
      return `Added a new version: ${doc}`;
    case "viewed":
      return `Opened ${doc}`;
    case "document_deleted":
      return `Removed a document from ${what}`;
    case "share_added":
      return `Shared ${what} with ${nameOf(e.grantee_id)}`;
    case "share_revoked":
      return `Stopped sharing ${what} with ${nameOf(e.grantee_id)}`;
    case "new_device":
      return "Opened this page from a new browser";
    case "item_added":
      return `Added ${line} to ${what}`;
    case "item_changed":
      return `Changed ${line} in ${what}`;
    case "item_removed":
      return `Removed a line from ${what}`;
    case "statement_viewed":
      return `Opened the ${what} statement`;
  }
}

async function OwnerControls({
  vault,
  documents,
  statements,
  shares,
  activityPage,
}: {
  vault: Vault;
  documents: FinanceDocument[];
  statements: Statements;
  shares: Awaited<ReturnType<typeof loadShares>>;
  activityPage: number;
}) {
  const [{ events, hasOlder }, { data: profiles }] = await Promise.all([
    loadEvents(vault, activityPage),
    vault.supabase
      .from("profiles")
      .select("id, full_name, email, deactivated_at")
      .order("full_name")
      .returns<
        {
          id: string;
          full_name: string | null;
          email: string;
          deactivated_at: string | null;
        }[]
      >(),
  ]);
  const names = new Map(
    (profiles ?? []).map((p) => [p.id, p.full_name?.trim() || p.email]),
  );
  const nameOf = (id: string | null) => (id && names.get(id)) || "Someone";
  const entryNames = new Map(
    [
      ...documents,
      ...statements.balance,
      ...statements.income,
      ...statements.expenses,
    ].map((entry) => [entry.id, entry.name]),
  );

  return (
    <>
      <SectionRule label="Privacy" />
      <div className="grid items-start gap-10 lg:grid-cols-2">
        <BriefingPanel>
          <PanelHeader>
            <PanelEyebrow>Sharing</PanelEyebrow>
            <PanelTitle>Who Can View These</PanelTitle>
            <PanelDescription>
              Share one section or everything, to view only. You can stop at any
              time.
            </PanelDescription>
          </PanelHeader>
          <SharePanel
            shares={shares.map((s) => ({
              id: s.id,
              personName: nameOf(s.grantee_id),
              section: s.section,
            }))}
            people={(profiles ?? [])
              .filter((p) => p.id !== vault.userId && !p.deactivated_at)
              .map((p) => ({ id: p.id, name: nameOf(p.id) }))}
          />
        </BriefingPanel>

        <BriefingPanel>
          <PanelHeader>
            <PanelEyebrow>The record</PanelEyebrow>
            <PanelTitle>
              {activityPage === 0 ? "Recent Activity" : "Older Activity"}
            </PanelTitle>
            <PanelDescription>
              Every addition, change, share and removal, every file opened, and
              each time someone else opens your statements. Only you can see
              this, and nothing can be edited out of it.
            </PanelDescription>
          </PanelHeader>
          {events.length === 0 ? (
            <p className="text-sm text-foreground-subtle">Nothing recorded yet.</p>
          ) : (
            <ActivityDigest>
              {events.map((e) => (
                <ActivityDigestItem
                  key={e.id}
                  when={formatShortDate(e.created_at)}
                  title={eventTitle(e, entryNames, nameOf)}
                  by={e.actor_id === vault.userId ? "You" : nameOf(e.actor_id)}
                />
              ))}
            </ActivityDigest>
          )}
          {(hasOlder || activityPage > 0) && (
            <div className="mt-5 flex flex-wrap gap-3">
              {activityPage > 0 && (
                <Button asChild variant="outline" size="sm">
                  <Link href={activityHref(activityPage - 1)} scroll={false}>
                    Show Newer
                  </Link>
                </Button>
              )}
              {hasOlder && (
                <Button asChild variant="outline" size="sm">
                  <Link href={activityHref(activityPage + 1)} scroll={false}>
                    Show Older
                  </Link>
                </Button>
              )}
            </div>
          )}
        </BriefingPanel>
      </div>

      <BriefingPanel>
        <PanelHeader className="mb-4 sm:mb-4">
          <PanelEyebrow>In plain words</PanelEyebrow>
          <PanelTitle>How Private This Is</PanelTitle>
        </PanelHeader>
        <div className="flex max-w-prose flex-col gap-3 text-base leading-relaxed text-foreground-muted">
          <p>
            No one else on the site can open your finances unless you share
            them. That includes family administrators and the trust&rsquo;s
            managers.
          </p>
          <p>
            Files, their names, and everything you type into a statement are
            encrypted before they&rsquo;re stored, and the master key is kept
            somewhere else. A copy of the database, or a backup, can&rsquo;t be
            read by itself. It does show dates, sizes, how many lines each
            statement has, and who shares with whom.
          </p>
          <p>
            There is one limit. The site has to hold that master key to open
            files for you, so whoever runs the site&rsquo;s own servers could,
            with deliberate effort, get to them.
          </p>
        </div>
      </BriefingPanel>
    </>
  );
}
