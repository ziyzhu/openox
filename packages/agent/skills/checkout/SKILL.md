---
name: checkout
description: "Use to prepare a purchase, booking, or payable order through user review, payment, and verified confirmation, including adding missing service support. Research or price comparison without a transaction does not require this skill."
---

# Checkout

When website authentication is needed, read `skills/authenticate/SKILL.md` and resume this workflow after verifying sign-in.

Prepare the requested transaction, hand final review and payment to the user, then verify confirmation. Continue predictable discovery, selection, pricing, and authoring without proposal checkpoints. Pause for consequential missing choices, login, human verification, runtime approvals, or blockers. Honor Action policies without adding approval forms or changing policies to avoid gates.

## Prepare

Identify the merchant, inspect its service, and reuse the returned preparation/read contracts; use inspect for additional pages or a later refresh. Reuse matching carts, bookings, or orders; preserve unrelated items and completed effects. Missing repository coverage does not limit merchant support.

Before changing a cart, read fully loaded matching line items and quantities, including variants and modifiers, and establish the user's intended final quantity. After an uncertain add, reconcile those same items against that target before any further change; never treat another add as a diagnostic probe. A cart badge changing or a dialog closing does not establish which item changed, and hidden dialogs may remain in the DOM. Verify matching line quantities after the change and preserve unrelated items. If no trustworthy cart reader exists, build it before adding or retrying items.

Resolve items, quantities, dates, delivery, fulfillment, and account details from the request and authorized state. Establish itemized charges, discounts, taxes, fees, shipping, final total/currency, recurring charges, and material cancellation/refund terms. Disclose provisional amounts and material changes before commitment. Remove pre-selected or unrequested extras such as insurance, protection plans, donations, tips, trials, and memberships; if a site forces a bundle or retention step, ask instead of choosing. Never request payment secrets in chat or store them in source.

Preparation actions must leave the actual checkout page human-readable and ready for review without submitting an order or payment. If support is missing or broken, read `skills/evolve/SKILL.md`, its web-service reference, and `skills/evolve/references/web-handoffs.md`. Observe through Browser, build or repair within the original request, validate, reload, and verify through service actions. Preserve Local work and runtime gates; never place an order or charge merely to test. If reliable support remains blocked, stop transaction-changing work and report the blocker, not a browser-only fallback.

## Review and pay

Open or reuse an explicit page and invoke preparation actions on its live frameId. Present material transaction details, then call `await ox.web.browser.showPage({ purpose, pageId })` with that exact owning pageId; no invocation matching or replay is needed. Do not request separate chat confirmation: the user reviews and commits on the merchant's page. Never substitute a charge or order-submission action. Use the website's login action for authentication and the blocked action's live page for human verification.

If navigation interrupts preparation, show its preserved page without rerunning it or claiming success. No special URL or completion-detection actions are needed. Explain the user's step before calling showPage. The call shows Done/Cancel and asynchronously waits, returning only `{ status: "completed" }` or `{ status: "cancelled" }` in the same execution and turn. Do not poll or continue dependent work while waiting. On cancelled, stop and do not reopen automatically. On completed, inspect fresh order or receipt state before claiming success; Done alone is not proof of payment.

## Verify and recover

Presentation, acknowledgment, successful navigation/HTTP, and unrelated past orders are not payment confirmation. After the user reports completion, retrieve available order/receipt details through read actions. Report amount, currency, confirmation reference, and next steps; distinguish user-reported completion, verified payment, and later fulfillment.

After cancellation, failure, timeout, or uncertainty, inspect fresh transaction status before another attempt. Never automatically reopen checkout, resubmit, or repeat completed effects. If status stays unknown, report it and stop payment attempts. If payment is observably incomplete, ask whether to resume; cancellation grants no permission to reopen.
