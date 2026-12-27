# Evidence Desk design system

Direction: Emerald Eclipse evidence field. One dark green world where outlet
nodes and evidence lines form a different formation per view. Chosen over a
silver archive and a crimson courtroom because verification is the product,
and the recent field already holds cobalt, crimson, violet, and reticle
identities.

## Tokens

Nightfall five roles: Highlight `#E6FFF0`, Accent `#4CE3A3`,
Midtone `#128F6B`, Surface `#083D36`, Base `#040D0D`. Base and Surface carry
about 80 percent of the canvas. Accent is spent on the active view, primary
action, focus, and decisive evidence. Danger and caution keep their own
small semantic colours so a verdict never reads by hue alone.

## Type

Fraunces for display and verdict words, Inter for reading and controls,
IBM Plex Mono only for agent names, code, and measured data. Display lines
are short and large; labels are small, uppercase, and widely tracked.

## Layout and motion

One bottom dock switches four short views: Desk, Tools, Proof, Builders.
No duplicate navigation and no long single page. The canvas evidence field
gathers around the claim on Desk, forms a firewall ring on Tools, aligns
into ledger rows on Proof, and opens into a builder grid on Builders.
Motion is transform and opacity, 280 to 550 ms, ease-out. Reduced motion
renders one static formation. Footer holds only How it works, Privacy,
Terms, and Contact / feedback.

## Rules

Every control changes something visible. Snapshot numbers come from the
loaded snapshot. Small text stays at high contrast on the tinted base.
Touch targets are at least 44 px. Mobile 390 and desktop 1440 are checked
for overflow, console errors, and every view before delivery.
