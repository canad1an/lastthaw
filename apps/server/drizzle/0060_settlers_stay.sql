ALTER TABLE "armies" ADD COLUMN "settlers_stay" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "match_regions" ADD COLUMN "settlers_held" integer DEFAULT 0 NOT NULL;