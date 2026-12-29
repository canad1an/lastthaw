-- American names for the ids that were still British: the Truck, Plate armor, Industrialization, Railway signaling, the
-- "canceled" status and event, and a storm's "center". The whole file is one transaction, so the large history tables
-- come first and the live regions last, to hold their row locks only for a moment. Finished jobs keep the old ids:
-- nothing reads them.
UPDATE "messages" SET "payload" = (replace("payload"::text, '"lorry"', '"truck"'))::jsonb
WHERE ("payload"::text LIKE '%"lorry"%');
--> statement-breakpoint
UPDATE "battles" SET "report" = (replace("report"::text, '"lorry"', '"truck"'))::jsonb
WHERE ("report"::text LIKE '%"lorry"%');
--> statement-breakpoint
UPDATE "battles" SET "live" = (replace("live"::text, '"lorry"', '"truck"'))::jsonb
WHERE ("live"::text LIKE '%"lorry"%');
--> statement-breakpoint
UPDATE "battles" SET "outcome" = (replace("outcome"::text, '"lorry"', '"truck"'))::jsonb
WHERE ("outcome"::text LIKE '%"lorry"%');
--> statement-breakpoint
UPDATE "region_sightings" SET "snapshot" = (replace("snapshot"::text, '"lorry"', '"truck"'))::jsonb
WHERE ("snapshot"::text LIKE '%"lorry"%');
--> statement-breakpoint
UPDATE "events" SET "payload" = replace(replace("payload"::text, '"centre"', '"center"'), 'Railway signalling', 'Railway signaling')::jsonb
WHERE "payload" ? 'centre' OR "payload"::text LIKE '%Railway signalling%';
--> statement-breakpoint
UPDATE "events" SET "kind" = 'win.hold.canceled' WHERE "kind" = 'win.hold.cancelled';
--> statement-breakpoint
UPDATE "market_orders" SET "status" = 'canceled' WHERE "status" = 'cancelled';
--> statement-breakpoint
UPDATE "player_techs" SET "tech_id" = 'plate_armor' WHERE "tech_id" = 'plate_armour';
--> statement-breakpoint
UPDATE "player_techs" SET "tech_id" = 'industrialization' WHERE "tech_id" = 'industrialisation';
--> statement-breakpoint
UPDATE "player_techs" SET "tech_id" = 'railway_signaling' WHERE "tech_id" = 'railway_signalling';
--> statement-breakpoint
UPDATE "advisors" SET "settings" = (replace(replace(replace(replace("settings"::text, '"lorry"', '"truck"'), '"plate_armour"', '"plate_armor"'), '"industrialisation"', '"industrialization"'), '"railway_signalling"', '"railway_signaling"'))::jsonb
WHERE ("settings"::text LIKE '%"lorry"%' OR "settings"::text LIKE '%"plate_armour"%' OR "settings"::text LIKE '%"industrialisation"%' OR "settings"::text LIKE '%"railway_signalling"%');
--> statement-breakpoint
UPDATE "advisors" SET "campaigns" = (replace("campaigns"::text, '"lorry"', '"truck"'))::jsonb
WHERE ("campaigns"::text LIKE '%"lorry"%');
--> statement-breakpoint
UPDATE "advisors" SET "last_report" = (replace("last_report"::text, '"lorry"', '"truck"'))::jsonb
WHERE ("last_report"::text LIKE '%"lorry"%');
--> statement-breakpoint
UPDATE "jobs" SET "ref_id" = 'truck' WHERE "ref_id" = 'lorry' AND "completed_at" IS NULL AND "cancelled_at" IS NULL;
--> statement-breakpoint
UPDATE "jobs" SET "ref_id" = 'plate_armor' WHERE "ref_id" = 'plate_armour' AND "completed_at" IS NULL AND "cancelled_at" IS NULL;
--> statement-breakpoint
UPDATE "jobs" SET "ref_id" = 'industrialization' WHERE "ref_id" = 'industrialisation' AND "completed_at" IS NULL AND "cancelled_at" IS NULL;
--> statement-breakpoint
UPDATE "jobs" SET "ref_id" = 'railway_signaling' WHERE "ref_id" = 'railway_signalling' AND "completed_at" IS NULL AND "cancelled_at" IS NULL;
--> statement-breakpoint
UPDATE "jobs" SET "payload" = (replace("payload"::text, '"centre"', '"center"'))::jsonb
WHERE "completed_at" IS NULL AND "cancelled_at" IS NULL AND ("payload"::text LIKE '%"centre"%');
--> statement-breakpoint
UPDATE "transfers" SET "resource" = 'unit:truck' WHERE "resource" = 'unit:lorry';
--> statement-breakpoint
UPDATE "armies" SET "units" = ("units" - 'lorry') || jsonb_build_object('truck', "units"->'lorry') WHERE "units" ? 'lorry';
--> statement-breakpoint
UPDATE "match_regions" SET "units" = ("units" - 'lorry') || jsonb_build_object('truck', "units"->'lorry') WHERE "units" ? 'lorry';
