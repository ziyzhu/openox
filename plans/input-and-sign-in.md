# Generic input form and custom sign-in

Status: implemented. `ox.user.input` is the only typed-input form, `ox.secret.add` saves only given values, and the authenticate skill describes custom sign-in. Outstanding work is below.

## Outstanding checks

- Hinge: SMS sign-in, 412 email step, an authenticated read (`likelimit`), refresh replacing the secret, recovery after a failed refresh, and a second sign-in reusing the phone number from memory.
- "Remember this login?" after a captured website sign-in, on iOS and macOS.
- Remote agent free-text prompt.
- macOS form sheet: plain, secure, prefilled, and linked fields.
