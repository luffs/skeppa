-- How long a deploy waits for a container app to answer on its port before
-- it counts the new version as never having come up — and, with an earlier
-- build to go back to, starts that one again (deploy/healthcheck.js).
ALTER TABLE projects ADD COLUMN start_timeout INTEGER NOT NULL DEFAULT 30;
