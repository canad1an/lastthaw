-- The last two British tech ids: Heavy plow and Mechanized agriculture. Finished jobs keep the old ids: nothing reads them.
UPDATE "events" SET "payload" = replace(replace(replace(replace("payload"::text, 'heavy_plough', 'heavy_plow'), 'mechanised_agriculture', 'mechanized_agriculture'), 'Heavy plough', 'Heavy plow'), 'Mechanised', 'Mechanized')::jsonb
WHERE "payload"::text ~ 'heavy_plough|mechanised_agriculture|Heavy plough|Mechanised';
--> statement-breakpoint
UPDATE "player_techs" SET "tech_id" = 'heavy_plow' WHERE "tech_id" = 'heavy_plough';
--> statement-breakpoint
UPDATE "player_techs" SET "tech_id" = 'mechanized_agriculture' WHERE "tech_id" = 'mechanised_agriculture';
--> statement-breakpoint
UPDATE "jobs" SET "ref_id" = 'heavy_plow' WHERE "ref_id" = 'heavy_plough' AND "completed_at" IS NULL AND "cancelled_at" IS NULL;
--> statement-breakpoint
UPDATE "jobs" SET "ref_id" = 'mechanized_agriculture' WHERE "ref_id" = 'mechanised_agriculture' AND "completed_at" IS NULL AND "cancelled_at" IS NULL;
