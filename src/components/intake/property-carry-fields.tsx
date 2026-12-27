"use client";

/**
 * What Smart Intake's review forms share when they save to a property.
 *
 * Each one edits a sliver of the page: an address from a bill, house rules from
 * a handwritten note. It submits only that sliver, with what it opened with
 * (`OpenedWith`), and `updateProperty` leaves every other field alone.
 */

/**
 * Tells the parent to re-read the property after a save, so what the next form
 * opens with is what's stored. It lives in `@/lib/use-notify-on-save`;
 * re-exported here so intake's review forms import the pair from one place.
 */
export { useNotifyOnSave } from "@/lib/use-notify-on-save";

export type IntakeProperty = {
  id: string;
  slug: string;
  name: string;
  location: string | null;
  address: string | null;
  description: string | null;
  how_to: string | null;
  guidelines: string | null;
  amenities: string[];
  wifi_network: string | null;
  wifi_password: string | null;
  status: string;
  max_guests: number | null;
};
