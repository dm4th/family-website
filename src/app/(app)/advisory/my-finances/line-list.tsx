/** A statement's lines: name and detail on the left, the amount on the right. */
export function LineList({ children }: { children: React.ReactNode }) {
  return (
    <ul className="flex flex-col divide-y divide-border border-y border-border">
      {children}
    </ul>
  );
}

export function LineRow({
  name,
  meta,
  note,
  amount,
  children,
}: {
  name: string;
  meta: string;
  note: string;
  amount: string;
  /** Buttons, for the owner. */
  children?: React.ReactNode;
}) {
  return (
    <li className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 py-4 sm:grid-cols-[1fr_auto_auto] sm:items-center">
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="break-words text-base text-foreground">{name}</span>
        <span className="text-sm text-foreground-subtle">{meta}</span>
        {note && (
          <span className="max-w-prose whitespace-pre-line break-words text-sm text-foreground-muted">
            {note}
          </span>
        )}
      </div>
      <span className="text-right text-base text-foreground tabular-nums">{amount}</span>
      {children && (
        <div className="col-span-2 -ml-3 flex items-center sm:col-span-1 sm:ml-2 sm:w-44 sm:justify-end">
          {children}
        </div>
      )}
    </li>
  );
}

export function LineTotal({ label, amount }: { label: string; amount: string }) {
  return (
    <p className="flex items-baseline justify-between gap-4 pt-4 text-base font-medium text-foreground">
      <span>{label}</span>
      <span className="tabular-nums">{amount}</span>
    </p>
  );
}
