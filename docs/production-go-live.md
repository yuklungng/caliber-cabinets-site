# Production module: going live

How the module moves from the `dev_` tables to live ones, and how the Google Sheets are watched while people get used to the portal.
Nothing here is automatic. Each step waits for a yes, and the steps before "Switch on" change nothing anyone sees.

## Before the day

1. Done 2026-12-27: apply `db/production/015_live_tables.sql`. It makes the live tables and two private buckets, all empty. It refuses if one is there already.
2. Merge the module to `main` with `PRODUCTION_MODULE_ENABLED` off.
3. Share the four Google Sheets, view only, with the read-only service account. Exactly one file may fit each sheet's name; files with "copy", "backup", "old" or "archive" in the name are passed over.
4. The nightly backup (`api/admin-backup.js`) covers leads, settings and users only. Check that the database's own daily backups are on before the module's tables hold the only copy of anything.

## On the day

1. Load the newest copies of the four sheets into the `dev_` tables, as always (Google Sheets, Load the sheet copies).
2. Run `db/production/016_live_load.sql` once. It copies the `dev_` rows without the trial ones, checks its own counts, and writes nothing if anything is off.
3. Set `PRODUCTION_DB_MODE=live`. The module now reads the live tables. Look around: nothing can be saved yet.
4. Set `PRODUCTION_LIVE_WRITES=1`, then copy the pictures: `POST ?resource=production&action=files-copy`, again until `left` is 0. A GET only counts.
5. Set `PRODUCTION_MODULE_ENABLED=1`.
6. Run the sheet check once. It should find nothing, or only what was typed since step 1.

To go back: switch `PRODUCTION_MODULE_ENABLED` off. The sheets were never changed. Saves made in the portal stay in the live tables.

## While the sheets can still be edited

Office view, Google Sheets, "Check the Google Sheets for changes" (`api/_lib/productionCompare.js`). It compares each sheet with the saved copy, cell by cell:

| Shown as | What it means | What taking the line does |
|---|---|---|
| Comes into the portal | the portal has nothing of its own there | the sheet's value comes in |
| The portal says the same | nothing to do | clears the line |
| The portal keeps its own | the portal, the shop screen or Financial says something else | the portal's value stays; a person changes it there if the sheet is right |
| The portal has no place for this | a column the portal does not keep | clears the line |

A row deleted from the production or punch list sheet does not remove the job or the visit. A deleted schedule or hardware row does go.
Every line taken is written to `job_changes`, and the row as it was to `sheet_row_versions`. The sheets are never written to.

Check daily in the first week, then twice a week. When two weeks pass without a change, make the sheets view only.
A whole sheet is never loaded over the live tables; the sheet check is the only way in.
