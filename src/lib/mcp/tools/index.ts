// Every connector tool, in the order an agent sees them (PRD 43).
// Slice 1a: whoami. Slice 1b: the read tools. Writes arrive in slice 2.

import type { AnyTool } from "../registry";
import { whoami } from "./account";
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
  listPendingRequests,
  searchDirectory,
  getPerson,
  searchFamilyHistory,
];
