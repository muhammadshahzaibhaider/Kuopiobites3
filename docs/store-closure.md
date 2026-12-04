# Temporary store closure

The owner approved early reopening, honoring an existing Stripe checkout that completes after closure, and blocking new pickup, delivery and preorder attempts until the closure expires. A new checkout is admitted when its order reservation commits. An earlier abandoned reservation without a linked Stripe session cannot be retried during closure. A previously issued Stripe session can complete and reconcile. Expiry and manual reopening restore the existing operating-hour, delivery and preorder rules.

Only the owner may change the deadline. The admin homepage already has a delivery-only pause control. The legacy general pause field, editable message, operating hours and notice remain independent. Reopening uses the expected closure timestamp so stale owner tabs cannot overwrite a newer deadline.

Apply the additive migration before the API, then release the frontend, after owner approval. Smoke-check a mobile preorder and immediate checkout during closure, settle a pre-existing sandbox session, then verify manual and timed reopening with delivery paused. Roll back the frontend and API before running the matching SQL rollback in a controlled window. Removing the column discards the temporary deadline; first confirm any active closure with the owner.
