ALTER TABLE "user" ADD COLUMN "google_workspace_subject" text;--> statement-breakpoint
ALTER TABLE "user" ADD CONSTRAINT "user_google_workspace_subject_unique" UNIQUE("google_workspace_subject");