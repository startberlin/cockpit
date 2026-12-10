import { pgEnum, pgTable, text } from "drizzle-orm/pg-core";
import { user } from "./auth";

export const reinvitationStage = pgEnum("reinvitation_stage", [
  "reserved",
  "ready",
  "sending_signin",
  "signin_sent",
  "sending_access",
]);

// A short-lived reservation and delivery receipt. Remove the addresses once
// both welcome messages are accepted, or when the person leaves again.
export const profileReinvitation = pgTable("profile_reinvitation", {
  id: text("id").primaryKey(),
  userId: text("user_id")
    .notNull()
    .unique()
    .references(() => user.id, { onDelete: "cascade" }),
  companyEmail: text("company_email").notNull().unique(),
  personalEmail: text("personal_email").notNull().unique(),
  workspaceId: text("workspace_id").unique(),
  stage: reinvitationStage("stage").notNull().default("reserved"),
});
