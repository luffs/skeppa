-- More names for one project, and where in its published files each one
-- reads (lib/hosts.js, proxy/index.js). A monorepo with one backend behind
-- several sites — an admin UI, a client, each its own build — is one project:
-- every name goes to the same port, and with gate_files (or the static
-- runtime) each answers with its own folder of the snapshot first.
--
-- extra_hosts: one per line, `subdomain` or `subdomain:folder`; '' = none.
--   Namespaced like the subdomain (a tenant's under their handle or domain).
-- host_dir: the folder of the snapshot the project's own subdomain reads;
--   '' = its top, as before.
-- shared_dir: a folder every name of the project reads after its own;
--   '' = none.
ALTER TABLE projects ADD COLUMN extra_hosts TEXT NOT NULL DEFAULT '';
ALTER TABLE projects ADD COLUMN host_dir TEXT NOT NULL DEFAULT '';
ALTER TABLE projects ADD COLUMN shared_dir TEXT NOT NULL DEFAULT '';
