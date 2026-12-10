CREATE TYPE "public"."reinvitation_stage" AS ENUM('reserved', 'ready', 'sending_signin', 'signin_sent', 'sending_access');--> statement-breakpoint
CREATE TABLE "profile_reinvitation" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"company_email" text NOT NULL,
	"personal_email" text NOT NULL,
	"workspace_id" text,
	"stage" "reinvitation_stage" DEFAULT 'reserved' NOT NULL,
	CONSTRAINT "profile_reinvitation_user_id_unique" UNIQUE("user_id"),
	CONSTRAINT "profile_reinvitation_company_email_unique" UNIQUE("company_email"),
	CONSTRAINT "profile_reinvitation_personal_email_unique" UNIQUE("personal_email"),
	CONSTRAINT "profile_reinvitation_workspace_id_unique" UNIQUE("workspace_id")
);
--> statement-breakpoint
ALTER TABLE "profile_reinvitation" ADD CONSTRAINT "profile_reinvitation_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;