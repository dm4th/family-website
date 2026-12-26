// Every connector tool, in the order an agent sees them (PRD 43).
// Slice 1a: whoami. Slice 1b: the read tools. Slice 2a: bookings.

import type { AnyTool } from "../registry";
import { whoami } from "./account";
import {
  approveBookingTool,
  cancelMyBooking,
  declineBookingTool,
  requestBooking,
} from "./bookings";
import { getAvailability, getCalendar, listPendingRequests } from "./calendar";
import { getPerson, searchDirectory, searchFamilyHistory } from "./family";
import { getProperty, listProperties, searchHowTo } from "./properties";

export const ALL_TOOLS: readonly AnyTool[] = [
  whoami,
  listProperties,
  getProperty,
  searchHowTo,
  getCalendar,
  getAvailability,
  requestBooking,
  cancelMyBooking,
  listPendingRequests,
  approveBookingTool,
  declineBookingTool,
  searchDirectory,
  getPerson,
  searchFamilyHistory,
];
