# Planner backend

`submit-record` validates record plans and cumulative usage snapshots. Deploy it
with JWT verification disabled; the handler validates the publishable API key.
Hosted and downloaded file copies connect over HTTPS when internet is available.
Saved plans remain usable offline; record uploads retry after reconnecting.

Database objects use `planner_*` and `planner_seconds`. Legacy `solver_*` RPCs
remain service-role-only compatibility wrappers for already-open clients.
The edge handler normalizes legacy usage fields before validation and storage.
Local storage identifiers remain stable to preserve saved records and outboxes.

Record uploads retain the best pending discovery per category, uploading after
15 seconds quiet or at most 60 seconds after the first pending discovery.
The server coalesces arrivals from one browser/category into the best plan within
30-second receipt windows; earlier history remains intact. Same-browser dominated
plans and transport retries do not create new rows.

A private random browser credential is stored locally; only its SHA-256 hash is
stored in the database. The edge handler uses it to save the current player name
and rename that browser's credential-linked records. Visitor/session UUIDs are
analytics identifiers, not rename authorization. Pre-credential records cannot be
claimed automatically. Clearing browser storage loses rename access; there is no
cross-device identity or account recovery yet. Public clients cannot call the
service-role-only profile/record RPCs directly.
