"use client";

import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";

import { formatLongDate } from "@/lib/dates";
import { formatMoneyShort } from "@/lib/personal-finance/money";

/** Cents as digits: a bigint can't be a prop from the server. */
export type NetWorthPoint = { day: string; net: string };

const DAY_MS = 86_400_000;
const at = (day: string) => Date.parse(`${day}T00:00:00Z`);

const axisMoney = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  notation: "compact",
  maximumFractionDigits: 2,
});

/**
 * Net worth as steps, because a value stands until a newer one replaces it.
 * Amounts become plain numbers here only to place points; every figure shown
 * is printed from the exact cents.
 */
export function NetWorthChart({
  points,
  today,
}: {
  points: NetWorthPoint[];
  /** The line carries on to here at its last value. */
  today: string;
}) {
  const last = points[points.length - 1]!;
  const data = points.map((p) => ({ ...p, x: at(p.day), y: Number(p.net) / 100, dated: true }));
  if (last.day < today) {
    data.push({ day: today, net: last.net, x: at(today), y: Number(last.net) / 100, dated: false });
  }
  const years = (data[data.length - 1]!.x - data[0]!.x) / DAY_MS / 365;
  const axisDate = new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC",
    year: "numeric",
    ...(years < 4 && { month: "short" }),
  });

  return (
    <div className="h-64 w-full text-sm sm:h-72" data-slot="net-worth-chart">
      <ResponsiveContainer width="100%" height="100%">
        <AreaChart data={data} margin={{ top: 8, right: 12, bottom: 0, left: 0 }}>
          <CartesianGrid vertical={false} stroke="var(--border)" />
          <XAxis
            dataKey="x"
            type="number"
            scale="time"
            domain={["dataMin", "dataMax"]}
            tickFormatter={(x: number) => axisDate.format(x)}
            tick={{ fill: "var(--foreground-subtle)" }}
            tickLine={false}
            axisLine={{ stroke: "var(--border-strong)" }}
            tickMargin={8}
            minTickGap={40}
          />
          <YAxis
            width={64}
            tickFormatter={(y: number) => axisMoney.format(y)}
            tick={{ fill: "var(--foreground-subtle)" }}
            tickLine={false}
            axisLine={false}
          />
          <Tooltip
            isAnimationActive={false}
            cursor={{ stroke: "var(--border-strong)" }}
            content={({ active, payload }) => {
              const point = payload?.[0]?.payload as (typeof data)[number] | undefined;
              if (!active || !point) return null;
              return (
                <div className="rounded-sm border border-border bg-surface-raised px-3 py-2 shadow-panel">
                  <p className="font-medium text-foreground tabular-nums">
                    {formatMoneyShort(BigInt(point.net))}
                  </p>
                  <p className="text-foreground-muted">
                    {point.dated ? formatLongDate(point.day) : "Today, at the latest values"}
                  </p>
                </div>
              );
            }}
          />
          <Area
            dataKey="y"
            type="stepAfter"
            stroke="var(--chart-1)"
            strokeWidth={2}
            fill="var(--chart-1)"
            fillOpacity={0.08}
            isAnimationActive={false}
            dot={false}
            activeDot={{ r: 4, stroke: "var(--surface-raised)", strokeWidth: 2 }}
          />
        </AreaChart>
      </ResponsiveContainer>
    </div>
  );
}
