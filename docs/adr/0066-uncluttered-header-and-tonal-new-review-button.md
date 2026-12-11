# ADR 0066: Uncluttered Header and a Tonal New Review Button

**Status:** Accepted, 2026-12-10. Shipped in PRs #104 (16c5245), #105
(0ea40db), #106 (fcd28d8) and #107 (ff3f7dd). Amends the top bar in the
ADR-0064 amendment, which put Download in the bar. Where Download lives now
is set by ADR-0067.

## Context

The ADR-0064 top bar held New review, Download, the theme toggle and Back to
top. Download only makes sense on a review, belongs to the report rather than
the site, and crowded the bar on phones. The New review button was a large
filled pill that competed with the page's own headings. Fernando reviewed
the bar on the live site and a small button study on 2026-12-10.

## Decision

1. **The bar keeps only site controls:** New review, the theme toggle and
   Back to top (on reviews). Download moves to the report (PR #104; now the
   separate buttons in ADR-0067).
2. **New review is a tonal button** (option B from the button study): a light
   accent tint, accent text, 8px corners, a plus icon and the label. It is
   34px tall on desktop and 40px on phones. On review pages on phones it is a
   plus-only 44px square. Every phone tap target stays at least 44px. Sizes
   were settled over PRs #104 to #106 ("between the old and compact sizes").
3. **Homepage hero moves up 16px** (top padding 24px to 8px) so the label
   sits centred in the first 32px grid row instead of on a grid line
   (PR #105, the owner's chosen option).

## Alternatives considered

- **Keep Download in the bar.** Rejected: it's a report action, and it
  crowded phones.
- **Keep the large filled pill.** Rejected: it competed with the page
  headings. The other options in the button study were not chosen.

## Consequences

- The header is the same on every page except Back to top, which only
  reviews show.
- Header and phone Playwright tests were updated for the moved Download and
  the new button sizes.
