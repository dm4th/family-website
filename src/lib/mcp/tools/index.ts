// Every connector tool, in the order an agent sees them (PRD 43).
// Slice 1a: whoami. Slice 1b: the read tools. Slice 2a: bookings.
// Slice 2b: property edits, reminders and feedback. Slice 3: site-admin tools.
// PRD 47 s1: photos. PRD 47 s2: videos by link. PRD 41 s2: their transcripts.

import type { AnyTool } from "../registry";
import { whoami } from "./account";
import {
  inviteGuest,
  inviteMember,
  listFeedback,
  listMembers,
  setPropertyStatusTool,
} from "./admin";
import {
  approveBookingTool,
  cancelMyBooking,
  declineBookingTool,
  requestBooking,
} from "./bookings";
import { getAvailability, getCalendar, listPendingRequests } from "./calendar";
import {
  addPropertyContactTool,
  addPropertyHowTo,
  addReminder,
  submitFeedbackTool,
  updatePropertyContactTool,
  updatePropertyHowTo,
} from "./edits";
import { getPerson, searchDirectory, searchFamilyHistory } from "./family";
import { addPropertyVideo, attachPhotos, requestPhotoUpload } from "./media";
import { getProperty, listProperties, searchHowTo } from "./properties";
import { getVideoTranscript } from "./videos";

export const ALL_TOOLS: readonly AnyTool[] = [
  whoami,
  listProperties,
  getProperty,
  searchHowTo,
  getVideoTranscript,
  getCalendar,
  getAvailability,
  requestBooking,
  cancelMyBooking,
  listPendingRequests,
  approveBookingTool,
  declineBookingTool,
  addPropertyHowTo,
  updatePropertyHowTo,
  addPropertyContactTool,
  updatePropertyContactTool,
  addReminder,
  requestPhotoUpload,
  attachPhotos,
  addPropertyVideo,
  setPropertyStatusTool,
  inviteGuest,
  searchDirectory,
  getPerson,
  searchFamilyHistory,
  submitFeedbackTool,
  inviteMember,
  listMembers,
  listFeedback,
];
