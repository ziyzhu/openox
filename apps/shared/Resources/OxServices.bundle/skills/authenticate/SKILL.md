---
name: authenticate
description: "Use to establish or recover service access: website sign-in, new website accounts, API credentials, MCP authorization, and iOS permissions, including missing or defective authentication support. Model-provider credentials use the native provider authentication flow instead."
---

# Authentication

Establish the access needed for the original request, verify it through the service's own contracts, then resume the task. Preserve accounts, existing sessions, tenant context, and runtime approvals. Never request passwords, codes, tokens, or API keys in chat, source, or files; credential values stay in Ox-managed interfaces. Do not sign out, revoke access, clear data, or switch accounts merely to test authentication. Honor cancellation and denied approvals without reopening automatically. Inspect current task state before retrying an interrupted mutation; completing setup does not authorize replaying uncertain effects.

## Choose the service flow

Use the known service kind and canonical domain, inspecting only when contracts or identity are missing. Invoke standard actions through `ox.service.invoke({ purpose, name, input: {} })`; their complete contracts are supplied upfront. Only web services require a live frameId and support website session descriptors. Non-web setup uses Ox's native interface, not Browser or website login. Attaching a service adds its conversation chip but does not authenticate it or grant permissions; inspection does not require attachment. Invocation automatically attaches the service when needed, including standard setup actions, under normal attachment policy.

| Kind | Check when access needs diagnosis | Establish access |
| --- | --- | --- |
| web | `sign-in.js` reports current sessions | `scripts/sign-in.js`, described below |
| api | `api:<service>:credentialStatus` | `api:<service>:configureCredentials` |
| mcp | `mcp:<server>:connectionStatus` | `mcp:<server>:authorize` |
| ios | `ios:<app>:permissionStatus` | `ios:<app>:requestPermission` |

Reuse existing access that fits the request; do not add status checks before every working action. An error or unknown state does not establish missing credentials. Public access reported as notRequired needs no setup. Request only the access needed for the task. Missing or defective web/API implementations use `skills/evolve/SKILL.md`; MCP and iOS implementations are not editable, so report concrete blockers rather than authoring replacement authentication handlers.

## API credentials

`credentialStatus` reads local configuration without contacting the API. A configured result does not prove the server accepts the credentials. When setup is needed, explain the step and await `configureCredentials` with empty input; Ox owns API-key, HTTP basic/bearer, and supported OAuth entry and token handling. Never supply credential values or website session descriptors as action input. OAuth must use an existing client registered as OpenOx; use Evolve's API-service reference for missing or incorrect public configuration.

After configuration, verify a bounded authenticated read needed by the task, using the intended account or tenant when the API exposes it. If no suitable read exists, report configuration as complete but server access as unverified. Treat rejected credentials, insufficient scopes, wrong accounts, and network errors according to observed evidence; do not repeatedly reopen setup or weaken authentication to pass a check. A changed base URL or auth configuration requires setup again.

## Custom sign-in

API services with `auth: { type: "none" }` and their own sign-in actions (SMS or email codes, session tokens, refresh) follow one loop:

1. Reuse details the user already gave from memory, such as a phone number. Collect anything else only the user knows with `ox.user.input`; mark codes `sensitive` with the service's `serviceID`.
2. Call the service's sign-in actions in order. Each returns `{ status: "signedIn", credential }` or `{ status: "needsInput", fields, state }`.
3. On `needsInput`, show exactly those fields with `ox.user.input` and call the next step with `state` and the returned values or references unchanged.
4. On a credential, pipe it into `ox.secret.add({ purpose, key, type: "token", serviceID, value })` in the same script, immediately, before any other work. Never print, return, or store it elsewhere.
5. Save durable non-secret details, such as the phone number, to memory.
6. Authenticated actions receive the saved secret as `{ $secret: key, field: "token" }` input and send it in their request headers.
7. On an auth failure, call the service's refresh action once and pipe its credential the same way. If refresh fails, restart at step 1. Never loop on sign-in.

A successful request to send a code does not prove delivery. After one send, ask whether the code arrived before sending another; if none arrives, stop and investigate rather than resending. Reuse saved device identifiers across sign-ins; new identifiers can trigger extra verification. Collect a code in the same script that submits it, and show the form only after the user says the code arrived, so the form does not wait while they switch apps.

Sign-in that needs a code requires the user, so it cannot finish in a background run; refresh can.

## MCP authorization

`connectionStatus` and `authorize` accept empty input and remain available before tool discovery succeeds. For a known saved server, call them directly when discovery is blocked by authorization; do not require successful inspection first. Connectivity failures do not establish missing authorization or an empty tool catalog. When authorization is needed, explain the step and await Ox's supported `authorize` flow. Do not move authorization URLs to Browser, collect tokens, or invent unsupported login methods.

After authorization, inspect the server's tools and perform a bounded read needed by the task when available. An authorized or notRequired result establishes connection readiness, not permission for every tool or verified task completion. Preserve the chosen server and account; report discovery, scope, transport, or unsupported-authorization blockers without silently substituting another service.

## iOS permissions

`permissionStatus` reads OS permission state without prompting. On authorizationRequired, explain why access is needed and await `requestPermission` through Ox. On denied, explain the required app permission in system Settings if the user wants to proceed; do not repeatedly request access or claim the agent changed Settings. Recheck state after the user changes it. OS permission is separate from account authentication and runtime Action approval.

After access is granted, verify the task's bounded read when one is available. Request only the relevant service's permission; do not create or send data to test access. Report denied, restricted, or unsupported capabilities accurately and stop dependent work when access remains unavailable.

## Website sign-in

Explain the sign-in, then run the packaged helper once, in the same script as the protected work that needs it:

```js
const signIn = await ox.skill.run({ purpose, name: "authenticate", script: "sign-in.js", args: { domain, pageId, url, account } });
```

`domain` is required. Pass an owned `pageId` to keep an existing tab, cart, or tenant; otherwise the helper opens `url` or the service's start page. Pass `account` only when the user picked one of several saved accounts. Do not call a service's `login` action directly; it advances only one screen. The helper does the rest using only public functions:

1. Returns at once when listSessions already finds an account.
2. Fills the saved login for that site when exactly one exists; otherwise, when the service's `auth` declares a provider such as `web:accounts.google.com` and that provider has a saved login, clicks the provider choice and signs in there. It calls login once per screen, up to six screens, until sessions appear or the screen stops changing. The user approves a saved login's first use.
3. Otherwise prepares the sign-in screen and presents the live page with a Sign in control so the user can finish MFA, captcha, passkeys, provider choices, or manual entry, then verifies with listSessions. After a verified password sign-in there, Ox offers to remember a new login for the whole site or to update a saved one that changed.

It returns `{ status, reason, pageId, sessions, steps, notes }`. `notes` lists errors from individual steps; report them instead of hiding them.

| Result | Next step |
| --- | --- |
| `signedIn` | Pass the matching `sessions` item as `session` to protected actions and continue the original task on the returned `pageId`. |
| `cancelled` | Stop dependent work. Do not reopen sign-in unless the user asks. |
| `unverified` | Report that the site still shows no signed-in account. Offer one more attempt; do not loop. |

When inspect lists several saved accounts of type account and the user has not named one, ask with ox.user.choose and pass its key as `account`. A service without `auth` methods cannot be offered a saved login; after the task, declare `auth` from the observed sign-in screen as described below. When the wrong account is signed in, ask before switching; never sign out or clear website data on your own. Never request passwords, codes, tokens, or API keys in chat, and never collect website credentials with ox.user.input.

Pages share website data; a new page does not isolate accounts. A URL, title, cookie, or provider sign-in alone does not prove destination access; only the returned sessions do. Login does not authorize repeating completed effects, payment, or unrelated account changes; inspect current task state before retrying an interrupted mutation.

## Repair website sign-in

`sign-in.js` throws `unsupported` when the service has no listSessions and login actions. When sign-in keeps reaching the handoff even though a saved login exists and the screen is a plain username or password form, automatic login is missing or defective. Check `notes` first, and check whether the sign-in page's address belongs to a service: a redirect to a host no service covers stops automatic sign-in. Read `skills/evolve/SKILL.md`, its web-service reference, and `skills/evolve/references/web-authentication.md`, then build or repair support within the original task without asking permission. Declare manifest `auth` methods from the observed sign-in screen. A rejected password, locked account, or rate limit is not a defect: explain it and let the user retry on the page. MFA, captcha, passkey, and consent screens are human steps, not defects.

Verify a repaired automatic submission only once, with a dedicated user-saved test account and explicit consent; otherwise report the repair as unverified. Never ask the user to sign out or repeat a login just to improve diagnostics.

## Create a website account

When the request needs a new website account, including a developer or trial account for API access, read `references/registration.md`. Registration is a one-time handoff on the site's own sign-up page; it evolves the website service for later sign-in but adds no registration action.

## Model-provider credentials

For model-provider API keys, subscription credentials, bearer tokens, or OAuth, use `ox.provider.authenticate({ purpose, id })` with an existing provider ID instead of website login or ox.secret.add. Credentials remain in the native flow; authentication readiness does not prove live inference. Read `skills/evolve/SKILL.md` and its provider reference when provider configuration needs repair.
