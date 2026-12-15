-- Canoes are removed from the game. Queued canoe training is cancelled and its base cost (80 wood, 20 food each)
-- refunded to the region; stationed canoes are disbanded back into workers with the same refund; canoes at sea become
-- Cogs, so every voyage under way still lands and sails home.
UPDATE "match_regions" r
SET "wood" = r."wood" + 80 * q.n, "food" = r."food" + 20 * q.n
FROM (
  SELECT "match_id", "region_id", sum(coalesce("qty", 0)) AS n
  FROM "jobs"
  WHERE "kind" = 'train' AND "ref_id" = 'canoe' AND "completed_at" IS NULL AND "cancelled_at" IS NULL
  GROUP BY "match_id", "region_id"
) q
WHERE r."match_id" = q."match_id" AND r."region_id" = q."region_id";
--> statement-breakpoint
UPDATE "jobs" SET "cancelled_at" = now()
WHERE "kind" = 'train' AND "ref_id" = 'canoe' AND "completed_at" IS NULL AND "cancelled_at" IS NULL;
--> statement-breakpoint
UPDATE "match_regions"
SET "pop_soldiers" = greatest(0, "pop_soldiers" - ("units"->>'canoe')::numeric),
    "pop_workers" = "pop_workers" + ("units"->>'canoe')::numeric,
    "wood" = "wood" + 80 * ("units"->>'canoe')::numeric,
    "food" = "food" + 20 * ("units"->>'canoe')::numeric,
    "units" = "units" - 'canoe'
WHERE "units" ? 'canoe';
--> statement-breakpoint
UPDATE "armies"
SET "units" = ("units" - 'canoe') || jsonb_build_object('cog', coalesce(("units"->>'cog')::numeric, 0) + coalesce(("units"->>'canoe')::numeric, 0))
WHERE "units" ? 'canoe';
