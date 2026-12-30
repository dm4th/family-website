// Drizzle schema — hand-mirrored from supabase/migrations/.
// The SQL files in supabase/migrations/ are authoritative; this file exists
// only to give the app TypeScript types via `import { db } from "@/lib/db"`.
// When you change the SQL, mirror the change here.

import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  date,
  index,
  integer,
  jsonb,
  smallint,
  pgSchema,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

// ----------------------------------------------------------------------------
// Reference to Supabase's auth.users for FKs. We don't manage this table.
// ----------------------------------------------------------------------------
const authSchema = pgSchema("auth");
export const authUsers = authSchema.table("users", {
  id: uuid("id").primaryKey(),
  email: text("email"),
});

// ----------------------------------------------------------------------------
// profiles
// ----------------------------------------------------------------------------
export type Role = "admin" | "member" | "guest";

export const profiles = pgTable(
  "profiles",
  {
    id: uuid("id")
      .primaryKey()
      .references(() => authUsers.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    fullName: text("full_name"),
    avatarUrl: text("avatar_url"),
    role: text("role").$type<Role>().notNull().default("member"),
    familyBranch: text("family_branch"),
    generation: integer("generation"),
    relationshipNotes: text("relationship_notes"),
    phone: text("phone"),
    bio: text("bio"),
    // First-login welcome panel: null = not yet welcomed (show it).
    onboardedAt: timestamp("onboarded_at", { withTimezone: true }),
    deactivatedAt: timestamp("deactivated_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [index("profiles_branch_gen_idx").on(table.familyBranch, table.generation)],
);

// Each person's calendar-link token. Closed to every caller: read and reset
// through my_calendar_token() / reset_my_calendar_token().
export const calendarLinks = pgTable("calendar_links", {
  profileId: uuid("profile_id")
    .primaryKey()
    .references(() => profiles.id, { onDelete: "cascade" }),
  token: uuid("token").notNull().unique().default(sql`gen_random_uuid()`),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export type Profile = typeof profiles.$inferSelect;
export type NewProfile = typeof profiles.$inferInsert;

// ----------------------------------------------------------------------------
// properties
// ----------------------------------------------------------------------------
export type PropertyStatus = "active" | "maintenance" | "inactive";

export type PeakPeriodRange = { start: string; end: string }; // both "MM-DD"

export const properties = pgTable("properties", {
  id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
  slug: text("slug").notNull().unique(),
  name: text("name").notNull(),
  location: text("location"),
  description: text("description"),
  address: text("address"),
  heroImagePath: text("hero_image_path"),
  amenities: text("amenities").array().notNull().default(sql`'{}'`),
  guidelines: text("guidelines"),
  howTo: text("how_to"),
  // Wi-Fi is a wiki field, not a privileged one: any non-guest member may edit
  // it, and guests may read it. See 20260731000002_property_key_info.sql.
  wifiNetwork: text("wifi_network"),
  wifiPassword: text("wifi_password"),
  status: text("status").$type<PropertyStatus>().notNull().default("active"),
  maxGuests: integer("max_guests"),
  peakPeriodRanges: jsonb("peak_period_ranges")
    .$type<PeakPeriodRange[]>()
    .notNull()
    .default(sql`'[]'::jsonb`),
  updatedBy: uuid("updated_by").references(() => authUsers.id, {
    onDelete: "set null",
  }),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export type Property = typeof properties.$inferSelect;
export type NewProperty = typeof properties.$inferInsert;

// ----------------------------------------------------------------------------
// property_contacts
// ----------------------------------------------------------------------------
/**
 * Which panel a contact renders in on the property page. `on_the_ground` is
 * the default so pre-PRD-36 rows land where they already appeared.
 */
export type PropertyContactKind = "emergency" | "on_the_ground" | "service";

export const PROPERTY_CONTACT_KINDS: PropertyContactKind[] = [
  "emergency",
  "on_the_ground",
  "service",
];

export const propertyContacts = pgTable(
  "property_contacts",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    propertyId: uuid("property_id")
      .notNull()
      .references(() => properties.id, { onDelete: "cascade" }),
    label: text("label").notNull(),
    kind: text("kind")
      .$type<PropertyContactKind>()
      .notNull()
      .default("on_the_ground"),
    name: text("name"),
    phone: text("phone"),
    email: text("email"),
    notes: text("notes"),
    sortOrder: integer("sort_order").notNull().default(0),
    updatedBy: uuid("updated_by").references(() => authUsers.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("property_contacts_property_idx").on(
      table.propertyId,
      table.sortOrder,
    ),
  ],
);

export type PropertyContact = typeof propertyContacts.$inferSelect;
export type NewPropertyContact = typeof propertyContacts.$inferInsert;

// ----------------------------------------------------------------------------
// photos
// ----------------------------------------------------------------------------
/** `agent`: set only by the connector (PRD 47), never by the site itself. */
export type PhotoSource = "upload" | "google_photos" | "agent";

export const photos = pgTable(
  "photos",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    storagePath: text("storage_path").notNull(),
    caption: text("caption"),
    takenAt: date("taken_at"),
    // Fuzzy dating for archive scans (PRD 11): an exact day when known, or a
    // free-text approximation ("circa 1972"). is_archival marks a photo as
    // historical-archive material uploaded straight into an album.
    takenOn: date("taken_on"),
    circa: text("circa"),
    isArchival: boolean("is_archival").notNull().default(false),
    uploadedBy: uuid("uploaded_by").references(() => authUsers.id, {
      onDelete: "set null",
    }),
    propertyId: uuid("property_id").references(() => properties.id, {
      onDelete: "set null",
    }),
    source: text("source").$type<PhotoSource>().notNull().default("upload"),
    googleMediaId: text("google_media_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("photos_property_idx").on(table.propertyId, table.createdAt),
    index("photos_uploaded_by_idx").on(table.uploadedBy),
    index("photos_source_idx").on(table.source),
  ],
);

// A photo an agent has reserved a place for (PRD 47). Written only by the
// connector's database functions.
export const agentPhotoUploads = pgTable(
  "agent_photo_uploads",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    profileId: uuid("profile_id")
      .notNull()
      .references(() => profiles.id, { onDelete: "cascade" }),
    clientId: text("client_id").notNull(),
    propertyId: uuid("property_id")
      .notNull()
      .references(() => properties.id, { onDelete: "cascade" }),
    fileName: text("file_name").notNull(),
    contentType: text("content_type").notNull(),
    byteSize: bigint("byte_size", { mode: "number" }).notNull(),
    caption: text("caption"),
    stagedPath: text("staged_path").notNull().unique(),
    displayPath: text("display_path").notNull().unique(),
    thumbPath: text("thumb_path").notNull().unique(),
    status: text("status").$type<"reserved" | "attached">().notNull().default("reserved"),
    photoId: uuid("photo_id").references(() => photos.id, { onDelete: "set null" }),
    expiresAt: timestamp("expires_at", { withTimezone: true })
      .notNull()
      .default(sql`now() + interval '30 minutes'`),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    clearedAt: timestamp("cleared_at", { withTimezone: true }),
  },
  (table) => [
    index("agent_photo_uploads_profile_created_idx").on(table.profileId, table.createdAt.desc()),
    index("agent_photo_uploads_property_idx").on(table.propertyId),
    index("agent_photo_uploads_photo_idx").on(table.photoId),
  ],
);

export type Photo = typeof photos.$inferSelect;
export type NewPhoto = typeof photos.$inferInsert;

// ----------------------------------------------------------------------------
// photo_subjects
// ----------------------------------------------------------------------------
export const photoSubjects = pgTable(
  "photo_subjects",
  {
    photoId: uuid("photo_id")
      .notNull()
      .references(() => photos.id, { onDelete: "cascade" }),
    profileId: uuid("profile_id")
      .notNull()
      .references(() => profiles.id, { onDelete: "cascade" }),
  },
  (table) => [
    primaryKey({ columns: [table.photoId, table.profileId] }),
    index("photo_subjects_profile_idx").on(table.profileId),
  ],
);

export type PhotoSubject = typeof photoSubjects.$inferSelect;

// ----------------------------------------------------------------------------
// people — Family Legacy keystone (PRD 11). Every recorded human, living or
// not. Living members link to their profiles row; ancestors have profile_id
// null. Built alongside the PRD 12 PeoplePicker.
// ----------------------------------------------------------------------------
export const people = pgTable(
  "people",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    displayName: text("display_name").notNull(),
    givenName: text("given_name"),
    familyName: text("family_name"),
    birthDate: date("birth_date"),
    birthCirca: text("birth_circa"),
    deathDate: date("death_date"),
    deathCirca: text("death_circa"),
    familyBranch: text("family_branch"),
    bio: text("bio"),
    photoId: uuid("photo_id").references(() => photos.id, {
      onDelete: "set null",
    }),
    profileId: uuid("profile_id").references(() => profiles.id, {
      onDelete: "set null",
    }),
    createdBy: uuid("created_by").references(() => authUsers.id, {
      onDelete: "set null",
    }),
    updatedBy: uuid("updated_by").references(() => authUsers.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("people_profile_id_key")
      .on(table.profileId)
      .where(sql`profile_id is not null`),
    index("people_display_name_idx").on(table.displayName),
    index("people_family_branch_idx").on(table.familyBranch),
  ],
);

export type Person = typeof people.$inferSelect;
export type NewPerson = typeof people.$inferInsert;

// ----------------------------------------------------------------------------
// albums — Family Legacy Photo Archive (PRD 11, slice 1). A titled, dated
// collection of photos (e.g. "Squam, 1960s–1970s"). Family-only wiki content.
// ----------------------------------------------------------------------------
export const albums = pgTable(
  "albums",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    title: text("title").notNull(),
    description: text("description"), // Markdown
    era: text("era"), // e.g. "1960s–1970s"
    coverPhotoId: uuid("cover_photo_id").references(() => photos.id, {
      onDelete: "set null",
    }),
    createdBy: uuid("created_by").references(() => authUsers.id, {
      onDelete: "set null",
    }),
    updatedBy: uuid("updated_by").references(() => authUsers.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [index("albums_created_at_idx").on(table.createdAt)],
);

export type Album = typeof albums.$inferSelect;
export type NewAlbum = typeof albums.$inferInsert;

// ----------------------------------------------------------------------------
// album_photos (many-to-many, ordered)
// ----------------------------------------------------------------------------
export const albumPhotos = pgTable(
  "album_photos",
  {
    albumId: uuid("album_id")
      .notNull()
      .references(() => albums.id, { onDelete: "cascade" }),
    photoId: uuid("photo_id")
      .notNull()
      .references(() => photos.id, { onDelete: "cascade" }),
    sortOrder: integer("sort_order").notNull().default(0),
    addedBy: uuid("added_by").references(() => authUsers.id, {
      onDelete: "set null",
    }),
    addedAt: timestamp("added_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.albumId, table.photoId] }),
    index("album_photos_album_idx").on(
      table.albumId,
      table.sortOrder,
      table.addedAt,
    ),
    index("album_photos_photo_idx").on(table.photoId),
  ],
);

export type AlbumPhoto = typeof albumPhotos.$inferSelect;
export type NewAlbumPhoto = typeof albumPhotos.$inferInsert;

// ----------------------------------------------------------------------------
// photo_people — tag members AND ancestors in a photo. Points at `people`
// (not `profiles`), additive to `photo_subjects` (see the migration note).
// ----------------------------------------------------------------------------
export const photoPeople = pgTable(
  "photo_people",
  {
    photoId: uuid("photo_id")
      .notNull()
      .references(() => photos.id, { onDelete: "cascade" }),
    personId: uuid("person_id")
      .notNull()
      .references(() => people.id, { onDelete: "cascade" }),
    addedBy: uuid("added_by").references(() => authUsers.id, {
      onDelete: "set null",
    }),
    addedAt: timestamp("added_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.photoId, table.personId] }),
    index("photo_people_person_idx").on(table.personId),
  ],
);

export type PhotoPerson = typeof photoPeople.$inferSelect;
export type NewPhotoPerson = typeof photoPeople.$inferInsert;

// ----------------------------------------------------------------------------
// relationships — Family Tree graph edges (PRD 11, slice 2). `parent` is
// directional (person_a is a parent of person_b); `spouse` is undirected and
// stored canonically (person_a < person_b). Siblings/grandparents/cousins are
// derived from these edges, never stored.
// ----------------------------------------------------------------------------
export type RelationshipType = "parent" | "spouse";

export const relationships = pgTable(
  "relationships",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    personA: uuid("person_a")
      .notNull()
      .references(() => people.id, { onDelete: "cascade" }),
    personB: uuid("person_b")
      .notNull()
      .references(() => people.id, { onDelete: "cascade" }),
    type: text("type").$type<RelationshipType>().notNull(),
    createdBy: uuid("created_by").references(() => authUsers.id, {
      onDelete: "set null",
    }),
    updatedBy: uuid("updated_by").references(() => authUsers.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("relationships_edge_key").on(
      table.personA,
      table.personB,
      table.type,
    ),
    index("relationships_person_a_idx").on(table.personA, table.type),
    index("relationships_person_b_idx").on(table.personB, table.type),
  ],
);

export type Relationship = typeof relationships.$inferSelect;
export type NewRelationship = typeof relationships.$inferInsert;

// ----------------------------------------------------------------------------
// events — Family Legacy Timeline (PRD 11, slice 3). Narrative anchors on the
// chronological spine. `event_year` is the canonical grouping year (always set);
// `event_date`/`event_circa` carry exact/fuzzy dating like the archive.
// ----------------------------------------------------------------------------
export const events = pgTable(
  "events",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    title: text("title").notNull(),
    description: text("description"), // Markdown
    eventDate: date("event_date"),
    eventCirca: text("event_circa"),
    eventYear: integer("event_year").notNull(),
    location: text("location"),
    tags: text("tags").array().notNull().default(sql`'{}'`),
    createdBy: uuid("created_by").references(() => authUsers.id, {
      onDelete: "set null",
    }),
    updatedBy: uuid("updated_by").references(() => authUsers.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [index("events_year_idx").on(table.eventYear, table.eventDate)],
);

export type Event = typeof events.$inferSelect;
export type NewEvent = typeof events.$inferInsert;

// ----------------------------------------------------------------------------
// event_people — event subjects (points at `people`, like photo_people).
// ----------------------------------------------------------------------------
export const eventPeople = pgTable(
  "event_people",
  {
    eventId: uuid("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "cascade" }),
    personId: uuid("person_id")
      .notNull()
      .references(() => people.id, { onDelete: "cascade" }),
    addedBy: uuid("added_by").references(() => authUsers.id, {
      onDelete: "set null",
    }),
    addedAt: timestamp("added_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.eventId, table.personId] }),
    index("event_people_person_idx").on(table.personId),
  ],
);

export type EventPerson = typeof eventPeople.$inferSelect;
export type NewEventPerson = typeof eventPeople.$inferInsert;

// ----------------------------------------------------------------------------
// event_photos — curate archive photos onto an event (ordered M:N).
// ----------------------------------------------------------------------------
export const eventPhotos = pgTable(
  "event_photos",
  {
    eventId: uuid("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "cascade" }),
    photoId: uuid("photo_id")
      .notNull()
      .references(() => photos.id, { onDelete: "cascade" }),
    sortOrder: integer("sort_order").notNull().default(0),
    addedBy: uuid("added_by").references(() => authUsers.id, {
      onDelete: "set null",
    }),
    addedAt: timestamp("added_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.eventId, table.photoId] }),
    index("event_photos_event_idx").on(
      table.eventId,
      table.sortOrder,
      table.addedAt,
    ),
    index("event_photos_photo_idx").on(table.photoId),
  ],
);

export type EventPhoto = typeof eventPhotos.$inferSelect;
export type NewEventPhoto = typeof eventPhotos.$inferInsert;

// ----------------------------------------------------------------------------
// stories — Family Legacy Stories & Remembrances (PRD 11, slice 4). A text-first
// recorded memory, optionally hung off an album or timeline event.
// ----------------------------------------------------------------------------
export const stories = pgTable(
  "stories",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    title: text("title").notNull(),
    body: text("body"), // Markdown
    albumId: uuid("album_id").references(() => albums.id, {
      onDelete: "set null",
    }),
    eventId: uuid("event_id").references(() => events.id, {
      onDelete: "set null",
    }),
    createdBy: uuid("created_by").references(() => authUsers.id, {
      onDelete: "set null",
    }),
    updatedBy: uuid("updated_by").references(() => authUsers.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("stories_created_at_idx").on(table.createdAt),
    index("stories_album_idx").on(table.albumId),
    index("stories_event_idx").on(table.eventId),
  ],
);

export type Story = typeof stories.$inferSelect;
export type NewStory = typeof stories.$inferInsert;

// ----------------------------------------------------------------------------
// story_people — story subjects (points at `people`, like photo_people).
// ----------------------------------------------------------------------------
export const storyPeople = pgTable(
  "story_people",
  {
    storyId: uuid("story_id")
      .notNull()
      .references(() => stories.id, { onDelete: "cascade" }),
    personId: uuid("person_id")
      .notNull()
      .references(() => people.id, { onDelete: "cascade" }),
    addedBy: uuid("added_by").references(() => authUsers.id, {
      onDelete: "set null",
    }),
    addedAt: timestamp("added_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.storyId, table.personId] }),
    index("story_people_person_idx").on(table.personId),
  ],
);

export type StoryPerson = typeof storyPeople.$inferSelect;
export type NewStoryPerson = typeof storyPeople.$inferInsert;

// ----------------------------------------------------------------------------
// feedback — Feedback & Suggestions (PRD 20). A durable, browsable channel for
// the whole family (members AND guests) to suggest features or report problems.
// RLS: anyone inserts their own row (no is_guest() gate — the one write guests
// are allowed site-wide); admins triage via `status`.
// ----------------------------------------------------------------------------
export type FeedbackCategory = "idea" | "problem" | "other";
export type FeedbackStatus = "new" | "seen" | "planned" | "done";

export const feedback = pgTable(
  "feedback",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    category: text("category").notNull().default("idea"),
    message: text("message").notNull(),
    pageUrl: text("page_url"),
    status: text("status").notNull().default("new"),
    // References profiles (not auth.users) so the admin view can embed the
    // submitter in one query. profiles.id === auth.uid(), so RLS is unaffected.
    createdBy: uuid("created_by").references(() => profiles.id, {
      onDelete: "set null",
    }),
    updatedBy: uuid("updated_by").references(() => profiles.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("feedback_created_at_idx").on(table.createdAt),
    index("feedback_status_idx").on(table.status),
  ],
);

export type Feedback = typeof feedback.$inferSelect;
export type NewFeedback = typeof feedback.$inferInsert;

// ----------------------------------------------------------------------------
// revisions (immutable audit log)
// ----------------------------------------------------------------------------
export type RevisionEntity =
  | "property"
  | "profile"
  | "property_contact"
  | "booking"
  | "album"
  | "photo"
  | "person"
  | "relationship"
  | "event"
  | "story"
  | "invitation";

export const revisions = pgTable(
  "revisions",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    entityType: text("entity_type").$type<RevisionEntity>().notNull(),
    entityId: uuid("entity_id").notNull(),
    changedBy: uuid("changed_by").references(() => authUsers.id, {
      onDelete: "set null",
    }),
    diff: jsonb("diff").notNull(),
    // The agent app that made the change (PRD 43). The database fills these in
    // from the token; null for a browser.
    viaClientId: text("via_client_id"),
    viaAgent: text("via_agent"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("revisions_entity_idx").on(
      table.entityType,
      table.entityId,
      table.createdAt,
    ),
  ],
);

export type Revision = typeof revisions.$inferSelect;
export type NewRevision = typeof revisions.$inferInsert;

// ----------------------------------------------------------------------------
// invitations
// ----------------------------------------------------------------------------
export type InvitationStatus = "pending" | "accepted" | "expired" | "revoked";

/** Who the invitee is to the inviter (PRD 39). Mirrors the DB check constraint. */
export type InviteRelation =
  | "parent"
  | "child"
  | "sibling"
  | "spouse"
  | "other";

export const invitations = pgTable(
  "invitations",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    email: text("email").notNull(),
    role: text("role").$type<Role>().notNull().default("member"),
    invitedBy: uuid("invited_by").references(() => authUsers.id, {
      onDelete: "set null",
    }),
    status: text("status").$type<InvitationStatus>().notNull().default("pending"),
    token: text("token").notNull().unique(),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }),
    // Guest invites carry a property to grant on accept; handle_new_user()
    // materializes the property_guests row on first sign-in. (PRD 15)
    grantPropertyId: uuid("grant_property_id").references(() => properties.id, {
      onDelete: "set null",
    }),
    // The stay the guest is coming for, if the host picked one (PRD 43 s1c).
    grantBookingId: uuid("grant_booking_id").references(() => bookings.id, {
      onDelete: "set null",
    }),
    // Optional kinship captured at invite time (PRD 39): who the invitee is TO
    // the inviter. A hint that orders the onboarding tree pickers — never an
    // edge, and always null for guest invites.
    relationToInviter: text("relation_to_inviter").$type<InviteRelation>(),
    relationNote: text("relation_note"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("invitations_one_pending_per_email")
      .on(sql`lower(${table.email})`)
      .where(sql`status = 'pending'`),
  ],
);

export type Invitation = typeof invitations.$inferSelect;
export type NewInvitation = typeof invitations.$inferInsert;

// ----------------------------------------------------------------------------
// property_admins — per-property admin role (join table)
// ----------------------------------------------------------------------------
export const propertyAdmins = pgTable(
  "property_admins",
  {
    propertyId: uuid("property_id")
      .notNull()
      .references(() => properties.id, { onDelete: "cascade" }),
    profileId: uuid("profile_id")
      .notNull()
      .references(() => profiles.id, { onDelete: "cascade" }),
    grantedBy: uuid("granted_by").references(() => authUsers.id, {
      onDelete: "set null",
    }),
    grantedAt: timestamp("granted_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.propertyId, table.profileId] }),
    index("property_admins_profile_idx").on(table.profileId),
  ],
);

export type PropertyAdmin = typeof propertyAdmins.$inferSelect;
export type NewPropertyAdmin = typeof propertyAdmins.$inferInsert;

// ----------------------------------------------------------------------------
// bookings — per-property reservation requests
// ----------------------------------------------------------------------------
export type BookingStatus = "pending" | "approved" | "declined" | "cancelled";

export const bookings = pgTable(
  "bookings",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    propertyId: uuid("property_id")
      .notNull()
      .references(() => properties.id, { onDelete: "cascade" }),
    requestedBy: uuid("requested_by")
      .notNull()
      .references(() => profiles.id, { onDelete: "cascade" }),
    startDate: date("start_date").notNull(),
    endDate: date("end_date").notNull(),
    guestCount: integer("guest_count").notNull().default(1),
    notes: text("notes"),
    status: text("status").$type<BookingStatus>().notNull().default("pending"),
    approvedBy: uuid("approved_by").references(() => profiles.id, {
      onDelete: "set null",
    }),
    approvedAt: timestamp("approved_at", { withTimezone: true }),
    cancellationNotes: text("cancellation_notes"),
    declineNote: text("decline_note"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("bookings_property_status_dates_idx").on(
      table.propertyId,
      table.status,
      table.startDate,
      table.endDate,
    ),
    index("bookings_requested_by_idx").on(table.requestedBy, table.createdAt),
  ],
);

export type Booking = typeof bookings.$inferSelect;
export type NewBooking = typeof bookings.$inferInsert;

// ----------------------------------------------------------------------------
// property_guests — per-property read grant for guest-role profiles (PRD 15).
// Mirrors property_admins. The join is the single authority RLS checks for
// "can this guest see this property"; booking_id is the stay the
// guest is on, which my_stays() shows them.
// ----------------------------------------------------------------------------
export const propertyGuests = pgTable(
  "property_guests",
  {
    propertyId: uuid("property_id")
      .notNull()
      .references(() => properties.id, { onDelete: "cascade" }),
    profileId: uuid("profile_id")
      .notNull()
      .references(() => profiles.id, { onDelete: "cascade" }),
    bookingId: uuid("booking_id").references(() => bookings.id, {
      onDelete: "set null",
    }),
    grantedBy: uuid("granted_by").references(() => authUsers.id, {
      onDelete: "set null",
    }),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.propertyId, table.profileId] }),
    index("property_guests_profile_idx").on(table.profileId),
  ],
);

export type PropertyGuest = typeof propertyGuests.$inferSelect;
export type NewPropertyGuest = typeof propertyGuests.$inferInsert;

// ----------------------------------------------------------------------------
// intake_documents — provenance index for Smart Intake (PRD 32).
//
// One row per document that was *read* by the vision model, whether or not the
// member went on to save anything from it. It carries no extracted content —
// just enough to re-open the original from the private `intake` bucket when a
// pre-filled field looked wrong.
// ----------------------------------------------------------------------------
export const intakeDocuments = pgTable(
  "intake_documents",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    propertyId: uuid("property_id")
      .notNull()
      .references(() => properties.id, { onDelete: "cascade" }),
    storagePath: text("storage_path").notNull().unique(),
    contentType: text("content_type").notNull(),
    byteSize: integer("byte_size").notNull(),
    /** Which extraction schema was applied: "contact" today. */
    intent: text("intent").notNull(),
    uploadedBy: uuid("uploaded_by")
      .notNull()
      .references(() => profiles.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("intake_documents_property_idx").on(table.propertyId, table.createdAt),
  ],
);

export type IntakeDocument = typeof intakeDocuments.$inferSelect;
export type NewIntakeDocument = typeof intakeDocuments.$inferInsert;

// ----------------------------------------------------------------------------
// property_reminders — dated obligations on a property (PRD 32, slice 3).
//
// Built because neither existing calendar table fits: `bookings` are stays with
// an approval workflow, and `events` is the Family Legacy Timeline. A reminder
// is a title, a date, and an optional repeat. Deliberately not a ledger — no
// amount column, no paid state; an amount is free text in `notes`.
//
// Repeats are stored as a rule and expanded for display (src/lib/reminders.ts),
// never materialized as rows.
// ----------------------------------------------------------------------------
export type ReminderRecurrence = "none" | "monthly" | "quarterly" | "annually";

export const propertyReminders = pgTable(
  "property_reminders",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    propertyId: uuid("property_id")
      .notNull()
      .references(() => properties.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    notes: text("notes"),
    dueDate: date("due_date").notNull(),
    recurrence: text("recurrence")
      .$type<ReminderRecurrence>()
      .notNull()
      .default("none"),
    createdBy: uuid("created_by").references(() => profiles.id, {
      onDelete: "set null",
    }),
    updatedBy: uuid("updated_by").references(() => profiles.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("property_reminders_property_due_idx").on(
      table.propertyId,
      table.dueDate,
    ),
  ],
);

export type PropertyReminder = typeof propertyReminders.$inferSelect;
export type NewPropertyReminder = typeof propertyReminders.$inferInsert;

// ----------------------------------------------------------------------------
// How-To Videos (PRD 41). The clip lives unlisted on the family YouTube
// channel; this row is the video ID plus our metadata. Summary/steps/tags are
// filled by slice 2 (human-approved) and served to agents by PRD 43.
// ----------------------------------------------------------------------------
export type VideoProcessingStatus = "processing" | "ready" | "failed";
export type VideoTranscriptSource = "auto" | "manual";
export type CaptionsStatus = "waiting" | "review" | "other_channel";
export type VideoSummaryStatus = "none" | "proposed" | "approved";
export type VideoTimingTag =
  | "arrival"
  | "departure"
  | "seasonal-open"
  | "seasonal-close"
  | "as-needed"
  | "safety";

export const propertyVideos = pgTable(
  "property_videos",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    propertyId: uuid("property_id")
      .notNull()
      .references(() => properties.id, { onDelete: "cascade" }),
    youtubeId: text("youtube_id").notNull(),
    title: text("title").notNull(),
    description: text("description"),
    sortOrder: integer("sort_order").notNull().default(0),
    processingStatus: text("processing_status")
      .$type<VideoProcessingStatus>()
      .notNull()
      .default("ready"),
    transcript: text("transcript"),
    transcriptSource: text("transcript_source").$type<VideoTranscriptSource>(),
    captionsStatus: text("captions_status").$type<CaptionsStatus>(),
    captionsChecks: smallint("captions_checks").notNull().default(0),
    captionsCheckedAt: timestamp("captions_checked_at", { withTimezone: true }),
    summary: text("summary"),
    steps: jsonb("steps").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    timingTags: text("timing_tags")
      .array()
      .$type<VideoTimingTag[]>()
      .notNull()
      .default(sql`'{}'`),
    equipment: text("equipment").array().notNull().default(sql`'{}'`),
    summaryStatus: text("summary_status")
      .$type<VideoSummaryStatus>()
      .notNull()
      .default("none"),
    approvedBy: uuid("approved_by").references(() => profiles.id, {
      onDelete: "set null",
    }),
    addedBy: uuid("added_by").references(() => profiles.id, {
      onDelete: "set null",
    }),
    updatedBy: uuid("updated_by").references(() => profiles.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("property_videos_property_order_idx").on(
      table.propertyId,
      table.sortOrder,
      table.createdAt,
    ),
    uniqueIndex("property_videos_property_id_youtube_id_key").on(
      table.propertyId,
      table.youtubeId,
    ),
  ],
);

/**
 * The steps being worked on, for family members in a browser. Guests and agents
 * can't read it. Approving copies them to property_videos.
 */
export const propertyVideoDrafts = pgTable("property_video_drafts", {
  videoId: uuid("video_id")
    .primaryKey()
    .references(() => propertyVideos.id, { onDelete: "cascade" }),
  summary: text("summary"),
  steps: jsonb("steps").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
  timingTags: text("timing_tags").array().$type<VideoTimingTag[]>().notNull().default(sql`'{}'`),
  equipment: text("equipment").array().notNull().default(sql`'{}'`),
  /** For whoever reviews the draft: see ReviewNote in src/lib/videos/steps.ts. */
  reviewNotes: jsonb("review_notes").$type<unknown[]>().notNull().default(sql`'[]'::jsonb`),
});

export type PropertyVideo = typeof propertyVideos.$inferSelect;

/** One audit row per site upload; also backs the per-user daily limit. */
export const propertyVideoUploads = pgTable(
  "property_video_uploads",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    userId: uuid("user_id")
      .notNull()
      .references(() => profiles.id, { onDelete: "cascade" }),
    propertyId: uuid("property_id").references(() => properties.id, {
      onDelete: "set null",
    }),
    title: text("title").notNull(),
    fileSize: bigint("file_size", { mode: "number" }).notNull(),
    youtubeId: text("youtube_id"),
    startedAt: timestamp("started_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (table) => [
    index("property_video_uploads_user_started_idx").on(
      table.userId,
      table.startedAt,
    ),
  ],
);

// ----------------------------------------------------------------------------
// Trust Document Vault (PRD 40, slice 1). The Advisory zone's document store:
// default-deny with explicit per-(document, person) grants, a named manager
// roster, and an append-only audit log. See the migration for the full
// security rationale — these mirrors exist for TypeScript types only.
// ----------------------------------------------------------------------------

export const trustManagers = pgTable("trust_managers", {
  profileId: uuid("profile_id")
    .primaryKey()
    .references(() => profiles.id, { onDelete: "cascade" }),
  addedBy: uuid("added_by").references(() => authUsers.id, {
    onDelete: "set null",
  }),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export type TrustManager = typeof trustManagers.$inferSelect;
export type NewTrustManager = typeof trustManagers.$inferInsert;

// Inferred taxonomy (decided 2026-08-30): categories are rows a manager
// approves from an AI proposal over the uploaded corpus — never an enum.
export const trustCategories = pgTable("trust_categories", {
  id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
  name: text("name").notNull().unique(),
  description: text("description"),
  position: integer("position").notNull().default(0),
  createdBy: uuid("created_by").references(() => profiles.id, {
    onDelete: "set null",
  }),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export type TrustCategory = typeof trustCategories.$inferSelect;
export type NewTrustCategory = typeof trustCategories.$inferInsert;

/** 'document' = digital original; 'scan' = photographed notebook page. */
export type TrustDocumentKind = "document" | "scan";

export const trustDocuments = pgTable(
  "trust_documents",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    name: text("name").notNull(),
    kind: text("kind").$type<TrustDocumentKind>().notNull(),
    categoryId: uuid("category_id").references(() => trustCategories.id, {
      onDelete: "set null",
    }),
    storagePath: text("storage_path").notNull().unique(),
    contentType: text("content_type").notNull(),
    byteSize: integer("byte_size").notNull(),
    version: integer("version").notNull().default(1),
    // Self-reference typed loosely: Drizzle can't reference the table inside
    // its own definition without an explicit AnyPgColumn cast; the SQL is
    // authoritative anyway.
    replacesId: uuid("replaces_id"),
    // SET NULL, not CASCADE: a departed uploader never takes trust documents
    // with them.
    uploadedBy: uuid("uploaded_by").references(() => profiles.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("trust_documents_category_idx").on(table.categoryId, table.createdAt),
    index("trust_documents_kind_idx").on(table.kind, table.createdAt),
  ],
);

export type TrustDocument = typeof trustDocuments.$inferSelect;
export type NewTrustDocument = typeof trustDocuments.$inferInsert;

export const trustDocumentAccess = pgTable(
  "trust_document_access",
  {
    documentId: uuid("document_id")
      .notNull()
      .references(() => trustDocuments.id, { onDelete: "cascade" }),
    profileId: uuid("profile_id")
      .notNull()
      .references(() => profiles.id, { onDelete: "cascade" }),
    grantedBy: uuid("granted_by").references(() => authUsers.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.documentId, table.profileId] }),
    index("trust_document_access_profile_idx").on(table.profileId),
  ],
);

export type TrustDocumentAccess = typeof trustDocumentAccess.$inferSelect;
export type NewTrustDocumentAccess = typeof trustDocumentAccess.$inferInsert;

export const trustDocumentPages = pgTable(
  "trust_document_pages",
  {
    documentId: uuid("document_id")
      .notNull()
      .references(() => trustDocuments.id, { onDelete: "cascade" }),
    pageNumber: integer("page_number").notNull(),
    text: text("text").notNull(),
  },
  (table) => [primaryKey({ columns: [table.documentId, table.pageNumber] })],
);

export type TrustDocumentPage = typeof trustDocumentPages.$inferSelect;
export type NewTrustDocumentPage = typeof trustDocumentPages.$inferInsert;

export type TrustEventKind =
  | "uploaded"
  | "viewed"
  | "grant_added"
  | "grant_revoked"
  | "document_deleted"
  | "manager_added"
  | "manager_removed"
  | "taxonomy_applied"
  | "scan_read"
  | "annotation_approved"
  | "annotation_denied";

// Append-only at the SQL level: the table has insert + select policies and
// deliberately NO update or delete policy for any role.
export const trustDocumentEvents = pgTable(
  "trust_document_events",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    documentId: uuid("document_id").references(() => trustDocuments.id, {
      onDelete: "set null",
    }),
    actorId: uuid("actor_id").references(() => profiles.id, {
      onDelete: "set null",
    }),
    event: text("event").$type<TrustEventKind>().notNull(),
    detail: jsonb("detail"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("trust_document_events_document_idx").on(
      table.documentId,
      table.createdAt,
    ),
    index("trust_document_events_created_idx").on(table.createdAt),
  ],
);

export type TrustDocumentEvent = typeof trustDocumentEvents.$inferSelect;
export type NewTrustDocumentEvent = typeof trustDocumentEvents.$inferInsert;

// ----------------------------------------------------------------------------
// trust_annotations — notebook key points awaiting / holding manager verdicts
// (PRD 40 slice 3). Manager-only at RLS; the PRD 07 corpus rule is documents'
// pages + APPROVED annotations, never raw scan OCR.
// ----------------------------------------------------------------------------
export type TrustAnnotationStatus = "pending" | "approved" | "denied";
export type TrustAnnotationConfidence = "high" | "medium" | "low";

export const trustAnnotations = pgTable(
  "trust_annotations",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    scanDocumentId: uuid("scan_document_id")
      .notNull()
      .references(() => trustDocuments.id, { onDelete: "cascade" }),
    scanPage: integer("scan_page").notNull().default(1),
    text: text("text").notNull(),
    sourceQuote: text("source_quote"),
    confidence: text("confidence").$type<TrustAnnotationConfidence>(),
    mappedDocumentId: uuid("mapped_document_id").references(
      () => trustDocuments.id,
      { onDelete: "set null" },
    ),
    mappedPage: integer("mapped_page"),
    mappingNote: text("mapping_note"),
    status: text("status")
      .$type<TrustAnnotationStatus>()
      .notNull()
      .default("pending"),
    createdBy: uuid("created_by").references(() => profiles.id, {
      onDelete: "set null",
    }),
    reviewedBy: uuid("reviewed_by").references(() => profiles.id, {
      onDelete: "set null",
    }),
    reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("trust_annotations_scan_idx").on(
      table.scanDocumentId,
      table.status,
      table.createdAt,
    ),
    index("trust_annotations_status_idx").on(table.status, table.createdAt),
  ],
);

export type TrustAnnotation = typeof trustAnnotations.$inferSelect;
export type NewTrustAnnotation = typeof trustAnnotations.$inferInsert;

// ============================================================================
// Strong sign-in (PRD 44). Mirrors 20261129000002_strong_session.sql.
// Both tables are written only by SECURITY DEFINER functions.
// ============================================================================

export type SecurityEventKind =
  | "admin_reset"
  | "recovery_reset"
  | "recovery_code_failed"
  | "recovery_codes_generated"
  | "authenticator_confirmed";

export const securityEvents = pgTable(
  "security_events",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    userId: uuid("user_id")
      .notNull()
      .references(() => profiles.id, { onDelete: "cascade" }),
    actorId: uuid("actor_id").references(() => profiles.id, {
      onDelete: "set null",
    }),
    event: text("event").$type<SecurityEventKind>().notNull(),
    detail: jsonb("detail").notNull().default(sql`'{}'::jsonb`),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("security_events_user_created_idx").on(
      table.userId,
      table.createdAt.desc(),
    ),
  ],
);

export const strongSessionRecoveryCodes = pgTable(
  "strong_session_recovery_codes",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    userId: uuid("user_id")
      .notNull()
      .references(() => profiles.id, { onDelete: "cascade" }),
    /** SHA-256 hex of the code. The plaintext is shown once and never stored. */
    codeHash: text("code_hash").notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("strong_session_recovery_codes_user_idx").on(table.userId),
  ],
);

// ============================================================================
// Personal finance vault (PRD 42). Mirrors
// 20261221000002_personal_finance_vault.sql. Names and file bytes are
// ciphertext; the master key is only ever in Vercel's Production env.
// ============================================================================

export type FinanceEventKind =
  | "uploaded"
  | "replaced"
  | "viewed"
  | "document_deleted"
  | "share_added"
  | "share_revoked"
  | "new_device"
  | "item_added"
  | "item_changed"
  | "item_removed"
  | "statement_viewed";

export const personalFinanceDocuments = pgTable(
  "personal_finance_documents",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    ownerId: uuid("owner_id")
      .notNull()
      .references(() => profiles.id, { onDelete: "cascade" }),
    section: text("section").notNull(),
    nameCiphertext: text("name_ciphertext").notNull(),
    wrappedDek: text("wrapped_dek").notNull(),
    kekVersion: integer("kek_version").notNull(),
    storagePath: text("storage_path").notNull().unique(),
    mimeType: text("mime_type").notNull(),
    sizeBytes: bigint("size_bytes", { mode: "number" }).notNull(),
    // Self-reference typed loosely, as in trust_documents; the SQL is
    // authoritative.
    replacesId: uuid("replaces_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    /** Null until the encrypted file has arrived. */
    uploadedAt: timestamp("uploaded_at", { withTimezone: true }),
    supersededAt: timestamp("superseded_at", { withTimezone: true }),
  },
  (table) => [
    index("personal_finance_documents_owner_idx").on(
      table.ownerId,
      table.section,
      table.createdAt.desc(),
    ),
    index("personal_finance_documents_replaces_idx").on(table.replacesId),
  ],
);

export const personalFinanceShares = pgTable(
  "personal_finance_shares",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    ownerId: uuid("owner_id")
      .notNull()
      .references(() => profiles.id, { onDelete: "cascade" }),
    granteeId: uuid("grantee_id")
      .notNull()
      .references(() => profiles.id, { onDelete: "cascade" }),
    /** Null means every section. */
    section: text("section"),
    /** Made by the server; a row without a valid one opens nothing. */
    seal: text("seal").notNull(),
    kekVersion: integer("kek_version").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [index("personal_finance_shares_grantee_idx").on(table.granteeId)],
);

/** Statement lines. Written only by save_personal_finance_item(). */
export const personalFinanceItems = pgTable(
  "personal_finance_items",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    ownerId: uuid("owner_id")
      .notNull()
      .references(() => profiles.id, { onDelete: "cascade" }),
    section: text("section").notNull(),
    version: integer("version").notNull().default(1),
    /** Name, kind, category, amounts, their dates and the note, encrypted. */
    payloadCiphertext: text("payload_ciphertext").notNull(),
    wrappedDek: text("wrapped_dek").notNull(),
    kekVersion: integer("kek_version").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("personal_finance_items_owner_idx").on(table.ownerId, table.section),
  ],
);

/** Earlier versions of a line, still encrypted. Only the owner reads them. */
export const personalFinanceItemVersions = pgTable(
  "personal_finance_item_versions",
  {
    itemId: uuid("item_id")
      .notNull()
      .references(() => personalFinanceItems.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    ownerId: uuid("owner_id")
      .notNull()
      .references(() => profiles.id, { onDelete: "cascade" }),
    payloadCiphertext: text("payload_ciphertext").notNull(),
    wrappedDek: text("wrapped_dek").notNull(),
    kekVersion: integer("kek_version").notNull(),
    savedAt: timestamp("saved_at", { withTimezone: true }).notNull(),
    replacedAt: timestamp("replaced_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.itemId, table.version] }),
    index("personal_finance_item_versions_owner_idx").on(table.ownerId),
  ],
);

// Append-only at the SQL level: no update or delete for any role.
export const personalFinanceEvents = pgTable(
  "personal_finance_events",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    ownerId: uuid("owner_id")
      .notNull()
      .references(() => profiles.id, { onDelete: "cascade" }),
    actorId: uuid("actor_id").references(() => profiles.id, {
      onDelete: "set null",
    }),
    event: text("event").$type<FinanceEventKind>().notNull(),
    documentId: uuid("document_id").references(
      () => personalFinanceDocuments.id,
      { onDelete: "set null" },
    ),
    itemId: uuid("item_id").references(() => personalFinanceItems.id, {
      onDelete: "set null",
    }),
    section: text("section"),
    granteeId: uuid("grantee_id").references(() => profiles.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("personal_finance_events_owner_idx").on(
      table.ownerId,
      table.createdAt.desc(),
    ),
    index("personal_finance_events_document_idx").on(table.documentId),
    index("personal_finance_events_item_idx").on(table.itemId),
  ],
);

export const personalFinanceDevices = pgTable(
  "personal_finance_devices",
  {
    userId: uuid("user_id")
      .notNull()
      .references(() => profiles.id, { onDelete: "cascade" }),
    deviceHash: text("device_hash").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    noticeSentAt: timestamp("notice_sent_at", { withTimezone: true }),
    noticeTriedAt: timestamp("notice_tried_at", { withTimezone: true }),
    noticeAttempts: integer("notice_attempts").notNull().default(0),
  },
  (table) => [primaryKey({ columns: [table.userId, table.deviceHash] })],
);
