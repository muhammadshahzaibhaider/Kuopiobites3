# Confirmed payments in the kitchen

Owner decision: display a placed order and start its alert only after server-confirmed payment. Refund history stays available. Unpaid attempts remain in the database. A retry of the same paid order must not create a second notification window.

The feed filters before its history limit and each active-order page. Ringtone eligibility independently checks payment and fulfillment status. On the always-on Render API, a bounded worker claims due Checkout Sessions and calls the same canonical Stripe verification and settlement SQL as the webhook. Customer return, an open kitchen tab and the visibility feed are independent of recovery. A failed worker pass leaves a database retry time. The worker never creates a Checkout Session or changes a Stripe payment.

Apply the SQL migration first after owner approval. Monitor payment-recovery errors, pending payment age, and kitchen alert delivery. Stage a test-mode payment with the browser closed and with webhook delivery delayed. Restore the old API and frontend before running the rollback SQL; it removes retry scheduling metadata, leaving orders, receipts and payment history intact.
