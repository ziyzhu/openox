# UX parity

The iOS app on the reserved simulator is the reference. For each ported screen,
capture iOS and the port in the same state, light and dark, and compare:

- Layout: section order, grouping, outer-edge padding, control placement, and
  safe-area or system-bar insets, including the last row when scrolled to the end.
- Copy: identical strings from the iOS string catalog; truncation only where iOS truncates.
- Identity: the same accessibility identifiers on the actual controls, from
  `apps/ios/Client/Automation/Accessibility.swift`.
- States: empty, loading, streaming, error, offline Host, pending approval, and
  long or CJK content.
- Motion: present and dismiss, streaming text, and scroll-to-bottom feel the same;
  adapt spring parameters to the platform's animation API rather than dropping them.
- Platform conventions win only for system affordances: back gestures, share
  sheets, pickers, notifications, window chrome and keyboard shortcuts.

A missing feature is shown the way iOS shows unavailable state, never as a dead control.
Record each difference as fixed, platform convention, or not yet ported, with
the iOS file it traces to.
