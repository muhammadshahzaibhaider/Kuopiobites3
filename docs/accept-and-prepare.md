# One-click preparation

Owner decision: accepting a newly placed, paid order starts preparation. Ready and Completed stay manual. Existing accepted tickets retain their prior status and can still move to Preparing manually. No data backfill is required.

The status endpoint keeps the existing kitchen role and payment checks. A service-only SQL function locks the order and executes the two existing status transitions in one transaction. The browser uses the returned status. The optional estimate is saved afterward, as before.

Release the migration before the backend. After owner approval, use a paid test ticket in staging, verify that one acceptance stops the alert and displays Preparing in kitchen and tracking, then exercise Ready and Completed. For rollback restore the old application first, then drop the RPC using the matching rollback script. Already preparing orders are valid under the old workflow.
