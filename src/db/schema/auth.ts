import { type InferSelectModel, relations } from "drizzle-orm";
import {
  boolean,
  date,
  index,
  integer,
  pgEnum,
  pgTable,
  text,
  timestamp,
} from "drizzle-orm/pg-core";
import { createSelectSchema } from "drizzle-zod";
import { DEPARTMENT_IDS } from "@/lib/departments";
import { batch } from "./batch";

export const legalMembershipState = pgEnum("legal_membership_state", [
  "not_member",
  "active_member",
  "former_member",
]);

export type LegalMembershipState =
  (typeof legalMembershipState.enumValues)[number];

export const userStatus = pgEnum("user_status", [
  "onboarding",
  "member",
  "supporting_alumni",
  "alumni",
  "cancelled",
]);

export type UserStatus = (typeof userStatus.enumValues)[number];

export const department = pgEnum("department", DEPARTMENT_IDS);

export const eventEmailPreference = pgEnum("event_email_preference", [
  "personal_email",
  "start_email",
  "custom",
]);

export type EventEmailPreference =
  (typeof eventEmailPreference.enumValues)[number];

export type Department = (typeof department.enumValues)[number];

export const departmentSchema = createSelectSchema(department);

export const user = pgTable("user", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").unique(),
  // Pinned at reprovisioning. Only the verified Google subject may use this identity.
  googleWorkspaceSubject: text("google_workspace_subject").unique(),
  emailVerified: boolean("email_verified").default(false).notNull(),
  image: text("image"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at")
    .defaultNow()
    .$onUpdate(() => /* @__PURE__ */ new Date())
    .notNull(),
  firstName: text("first_name").notNull(),
  lastName: text("last_name").notNull(),
  street: text("street"),
  state: text("state"),
  city: text("city"),
  zip: text("zip"),
  country: text("country"),
  birthDate: date("birth_date"),
  memberSinceDate: date("member_since_date"),
  personalEmail: text("personal_email"),
  batchNumber: integer("batch_number").references(() => batch.number, {
    onDelete: "set null",
  }),
  phone: text("phone"),
  status: userStatus("status").notNull().default("onboarding"),
  participationPausedAt: timestamp("participation_paused_at", {
    withTimezone: true,
  }),
  department: department("department"),

  // --- Owned by the membership domain -------------------------------------
  // These columns live on `user` for historical reasons, not because they are
  // core identity. Only the membership flows (legal membership, GoCardless
  // billing, event invitations) may read or write them; other apps must treat
  // them as private. If a second app ever needs to touch this data, move these
  // into a membership-owned 1:1 table rather than widening access.
  legalMembershipState: legalMembershipState("legal_membership_state")
    .notNull()
    .default("not_member"),
  gocardlessMandateId: text("gocardless_mandate_id"),
  gocardlessCustomerId: text("gocardless_customer_id"),
  gocardlessSetupSessionId: text("gocardless_setup_session_id"),
  gocardlessBillingRequestId: text("gocardless_billing_request_id"),
  eventEmailPreference: eventEmailPreference("event_email_preference"),
  eventInviteEmail: text("event_invite_email"),
  dataLastConfirmedAt: timestamp("data_last_confirmed_at"),
  // ------------------------------------------------------------------------
});

export const usersRelations = relations(user, ({ one, many }) => ({
  batch: one(batch, { fields: [user.batchNumber], references: [batch.number] }),
  // usersToGroups relation will be defined in the schema/index.ts to avoid circular dependency
}));

export const session = pgTable(
  "session",
  {
    id: text("id").primaryKey(),
    expiresAt: timestamp("expires_at").notNull(),
    token: text("token").notNull().unique(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    impersonatedBy: text("impersonated_by").references(() => user.id, {
      onDelete: "set null",
    }),
  },
  (table) => [
    index("session_user_id_idx").on(table.userId),
    index("session_expires_at_idx").on(table.expiresAt),
  ],
);

export const account = pgTable("account", {
  id: text("id").primaryKey(),
  accountId: text("account_id").notNull(),
  providerId: text("provider_id").notNull(),
  userId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  accessToken: text("access_token"),
  refreshToken: text("refresh_token"),
  idToken: text("id_token"),
  accessTokenExpiresAt: timestamp("access_token_expires_at"),
  refreshTokenExpiresAt: timestamp("refresh_token_expires_at"),
  scope: text("scope"),
  password: text("password"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at")
    .$onUpdate(() => /* @__PURE__ */ new Date())
    .notNull(),
});

export const verification = pgTable("verification", {
  id: text("id").primaryKey(),
  identifier: text("identifier").notNull(),
  value: text("value").notNull(),
  expiresAt: timestamp("expires_at").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at")
    .defaultNow()
    .$onUpdate(() => /* @__PURE__ */ new Date())
    .notNull(),
});

export type User = InferSelectModel<typeof user>;
