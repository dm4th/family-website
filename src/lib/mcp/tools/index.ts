// Every connector tool, in the order an agent sees them (PRD 43).
// Slice 1a: whoami only. Read tools arrive in 1b, writes in 2.

import type { AnyTool } from "../registry";
import { whoami } from "./account";

export const ALL_TOOLS: readonly AnyTool[] = [whoami];
