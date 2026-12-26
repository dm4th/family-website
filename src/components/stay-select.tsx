import type { StayOption } from "@/lib/calendar";

/** "Which stay?" for a guest: a property's current and upcoming stays. */
export function StaySelect({
  id,
  stays,
  defaultValue = "",
}: {
  id: string;
  stays: StayOption[];
  defaultValue?: string;
}) {
  return (
    <select
      id={id}
      name="booking_id"
      defaultValue={defaultValue}
      className="h-9 w-full min-w-0 rounded-md border border-input bg-transparent px-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40"
    >
      <option value="">No particular stay</option>
      {stays.map((s) => (
        <option key={s.id} value={s.id}>
          {s.label}
        </option>
      ))}
    </select>
  );
}
