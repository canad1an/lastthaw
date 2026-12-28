ALTER TABLE "armies" ADD COLUMN "by_hand" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "armies" ADD COLUMN "redirected_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "armies" ADD COLUMN "turned_from" text;--> statement-breakpoint
ALTER TABLE "trade_routes" ADD COLUMN "stop_when_full" boolean DEFAULT false NOT NULL;