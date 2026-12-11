# Planner backend

`submit-record` validates record plans and cumulative usage snapshots. Deploy it
with JWT verification disabled; the handler validates the publishable API key.
Hosted and downloaded file copies connect over HTTPS when internet is available.
Saved plans remain usable offline; record uploads retry after reconnecting.

Database objects use `planner_*` and `planner_seconds`. Legacy `solver_*` RPCs
remain service-role-only compatibility wrappers for already-open clients.
The edge handler normalizes legacy usage fields before validation and storage.
Local storage identifiers remain stable to preserve saved records and outboxes.

Record history is append-only. The client queues each discovery independently;
there is no hourly compaction. Submission UUIDs deduplicate transport retries,
not separate discoveries. Records store visitor_id, discovered_at and
was_best_on_receipt. The latter distinguishes a fastest plan on arrival from a
delayed/offline discovery already beaten when received. Discovery times and
visitor IDs are client-reported, not authenticated user identity. Older rows may
have no discovery metadata. Best-plan queries select minima without deleting rows.
Rejected payloads remain in idle-events-rejected-v1 local storage for recovery.
