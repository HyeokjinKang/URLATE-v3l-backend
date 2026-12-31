-- This repo has no migration tool. Apply once to the production DB before deploying,
-- then fill it and recalculate every rating with: node dist/scripts/recalculate-rating.js --apply

ALTER TABLE trackRecords ADD COLUMN rate DOUBLE NULL;
