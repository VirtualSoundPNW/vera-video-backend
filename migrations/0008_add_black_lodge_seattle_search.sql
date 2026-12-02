-- Bring git in line with production, 2026-12-01 (REVIEW.md #10).
--
-- Production's sources table has a search that no migration ever created:
-- id 10, 'Black Lodge Seattle' ("Second venue"), the one Black Lodge search
-- that 0003 counted among "our 5 search sources". Without it a fresh database
-- has 6 enabled searches, not production's 7, so the cadence math in CLAUDE.md
-- (7 searches x 420 min = 24 search runs/day) didn't hold there.
--
-- INSERT OR IGNORE on UNIQUE (kind, value): on production the row already
-- exists, so this changes nothing there.
INSERT OR IGNORE INTO sources (kind, value, label) VALUES
  ('search', 'Black Lodge Seattle', 'Second venue');
