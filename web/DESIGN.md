# Design

## Source of truth

- Status: Active
- Last refreshed: 2026-12-18
- Primary product surfaces: public masked network directory (`/`), global administrator registry (`/admin`), network access (`/access/{publicRef}` and `/network/{networkId}`), one-time setup/recovery (`/setup`), member console, member dialogs, and device-join sheet.
- Evidence reviewed: `api/api-contract.md`, backend implementation and tests, the approved multi-network D1/AES-GCM implementation plan and its architecture/critic gates, Cloudflare Pages static export, Functions, D1 and Web Crypto documentation, ZeroTier local Service API/CLI documentation and `OneService.cpp`, plus the current production baseline.

## Brand

- Personality: Quiet Mesh / 静域控制台 — calm, exact, discreet, and operationally trustworthy.
- Trust signals: explicit freshness, request IDs on failure, an explicit controller role, restrained status language, no hidden mock fallback.
- Avoid: neon, hacker-terminal motifs, cyberpunk, glassmorphism, gradient buttons, fictional topology maps, breathing indicators, card farms, excessive pills, Huawei/HarmonyOS fonts or icon assets.

## Product goals

- Goals: expose a restrained public directory of active private networks; let a global administrator register and recover networks without viewing owner credentials; let each network owner independently authenticate, configure its BFF credentials, and manage members.
- Non-goals: public join instructions, automatic controller provisioning or SSH, multiple named users per network, multi-admin roles, QR codes, bulk actions, member-list pagination, or automatic list reordering (rows keep server order until the owner picks a sort; auto-refresh can be switched off).
- Success signals: anonymous output never contains a full Network ID or private configuration; two networks cannot cross-use sessions or credentials; a new network can be registered and claimed without redeploying Pages; a pending member request can still be resolved in under 30 seconds.

## Personas and jobs

- Primary personas: the global registry administrator and the owner/operator of one private ZeroTier network.
- Administrator jobs: register a Network ID, view private registry status, disable/enable/delete a network, and issue audited one-time claim/reset/rebind links.
- Network-owner jobs: claim a network, set and change the shared network password, configure or rotate the BFF credential, approve known devices, inspect reachability, and perform deliberate member mutations.
- Key contexts of use: anonymous network discovery, desktop operations first, phone/tablet checks second, unreliable controller or telemetry links, and bilingual Chinese/English teams.

## Information architecture

- Primary navigation: no persistent sidebar. The public directory leads to a network access screen; the administrator registry is a separate authenticated surface; the network console retains its compact top bar.
- Core routes/screens: public directory; admin login and registry; publicRef/full-ID network login; claim/reset/rebind setup; network console; member detail drawer; add-device sheet.
- Content hierarchy: network context → blocking fault/stale banner → non-empty pending queue → compact summary → searchable/filterable members. An empty pending queue becomes one quiet status line.
- Member table: every column sorts client-side (header buttons on desktop; a sort select plus direction toggle that also drives the mobile cards); empty values always sort last. Auto-refresh polls every 15 seconds while the page is visible, is on by default, can be switched off next to the freshness line, pauses while the tab is hidden, and refreshes once on return. Refreshes keep sort, filter and scroll position. CSV export writes the filtered, sorted rows (name, Node ID, managed IP, state, authorized, last seen, latency, client version) with formula-injection guarding and never includes Physical IP.
- Secondary device metadata is excluded from the console hierarchy, summary, table columns, mobile-card body, search, and filters. It is available only through an intentionally collapsed disclosure inside the member detail drawer.
- Member detail drawer: a member's name (table, card, pending row) or the card's “查看详情 / View details” button opens a right-hand sheet that replaces the old manage dialog. Sections in order: Overview (Node ID, managed IP, authorization, joined), Connection (status, Online since*, last seen, latency, Direct / Relayed*, client version, then the collapsed Diagnostics disclosure), Manage (rename, fixed IP, then authorize or deauthorize and delete), Recent changes (the member's 20 most recent Audit events, `audit` capability only). Starred rows need `memberTelemetry`. Deauthorize and delete confirm inline; the Protected member's IP field is absent and its deauthorize/delete stay visible but disabled. Saving, authorizing and deauthorizing keep the drawer open on the refreshed record; deleting closes it. The drawer opens while writes are disabled (stale data) and shows its controls disabled. The approve and reject dialogs stay on the pending row; the approve dialog no longer carries device information.

## Multi-network access and privacy

- `/` lists only active networks as quiet rows. Each row contains a generic “Private network” label, a Network ID masked as `************ffee`, and a link using a random public reference. It never contains the full ID, private label, BFF origin, bearer, owner password state, or member data.
- `publicRef` is an anonymous routing alias, not a secret. The directory intentionally reveals tenant count, active status, a stable alias, and the final four Network ID characters.
- `/access/{publicRef}` asks only for the network-owner password. The complete Network ID is returned only after successful authentication, then the browser replaces history with `/network/{networkId}`.
- `/network/{networkId}` supports direct owner login when the full ID is already known. The full ID therefore appears in authenticated/direct browser history and Cloudflare request-URL logs; `Referrer-Policy: no-referrer` prevents it from being sent to linked sites.
- A browser profile holds one active network session at a time. Entering another network replaces that session; parallel administration uses separate browser profiles.
- The global administrator is a lifecycle and recovery authority, not a member-console role. Its session cannot call network member APIs. Issuing a reset link is an explicit takeover capability and requires password reauthentication plus audit.

## Network registration and ownership

- The administrator “Add network” dialog accepts only a strict 16-character Network ID and an optional private label. It never accepts or displays an owner password, BFF origin, or bearer.
- A pending network becomes active through a 24-hour claim link. The owner chooses the shared network password and provides the exact HTTPS BFF origin and bearer; discovery must verify the candidate BFF before activation.
- Routine bearer rotation keeps the existing origin and requires the current owner password. Origin changes require a 30-minute administrator-issued rebind link; the owner—not the administrator—enters and confirms the new origin, current password, and bearer.
- Reset links last 30 minutes and update only the owner password state. Reset, password change, disable, and delete invalidate old network sessions.
- The administrator registry shows full IDs, private labels, lifecycle state, configured/verified state, and timestamps. It never reveals the origin, bearer, password verifier, ciphertext, nonce, or setup token.

## Design principles

- Calm before clever: use text, spacing, and borders to explain state before icons or decoration.
- State must remain truthful: `online=null` is “unknown,” never offline; stale snapshots remain visible but writes stop.
- Deliberate mutations: keep editing in one focused surface, confirm destructive actions, and refetch after every success.
- Diagnostic restraint: MAC, observed endpoint IP, OS, and architecture are supporting context, not member health or identity. Missing diagnostic values must not become warnings, badges, or empty dashboard furniture.
- Tradeoffs: controlled density over spacious marketing layouts; clear operational context over visual spectacle.

## Visual language

North star: quiet and precise, like infrastructure tooling. Visual weight goes to data and state; chrome stays out of the way.

- Color: cool neutral grays (light canvas `#FAFAFA`, white surfaces, ink `#18181B`, hairline borders `#E4E4E7`) with exactly one accent, deep pine `#0F766E`, reserved for the brand mark, focus, the active switch, and the single filled primary action on a screen. State colors are online green `#18794A`, pending amber `#9A4A0B` (with the only tinted surface in the product, the pending panel), and danger `#B42335`. Unknown status and the controller role are neutral: unknown uses a hollow status marker and the role uses an outlined label, so no extra hues appear on member rows. Telemetry blue is limited to informational banners. Dark mode is near-black (`#0C0D0E` canvas, `#141517` surfaces) with a lightened pine `#45B5A6` and contrast-matched state colors.
- Typography: self-hosted, UI-copy-subset IBM Plex Sans SC for Chinese and English UI; Latin-subset IBM Plex Mono only for node IDs, IP addresses, versions, commands, and request IDs. Unseen user-supplied glyphs fall back to the system Chinese stack. No HarmonyOS assets. 14px body, 13.5px tabs and table cells, 12–12.5px labels; headings are weight, not size, except the 24px page title. Table headers stay sentence case.
- Layout: a slim sticky top bar (brand, network ID and subnet as a breadcrumb, tools on the right) with underlined view tabs directly below it; no sidebar. Tab text aligns with the page edge. Console views sit on the canvas: the member table is the one framed block, metrics are an unboxed row of figures, and secondary views (Audit, Network config, Connectivity, Notifications) are sections divided by hairlines rather than wrapped in cards. Each view has exactly one page heading naming that view; refresh and Add device live only on the Members view, and the last-updated line with the auto-refresh switch also appears on Connectivity, which follows the same refresh. Pending requests show as one tinted panel only when something waits; otherwise a single quiet line. 4px base, max content width 1280px (portal pages 1040px).
- Shape/radius/elevation: 10px containers, 7px controls, 5px state labels; 1px hairline borders; at most a 1px raised shadow on persistent surfaces, larger shadows only for popovers, dialogs, and sheets. The member sheet is square-edged against the viewport.
- Actions: one filled primary per screen. While devices are pending, Approve is that button and Add device steps back to secondary. Destructive admin actions (disable, delete) sit in their own group, separated by a divider and shown in the danger color. Disabled primary buttons render neutral, not as a faded accent.
- Motion: feedback only. 80ms press, 150ms hover/tab/close, 220ms dialog and sheet open, 400ms initial skeleton reveal; skeletons do not shimmer. The functional loading spinner is the only continuous animation, and reduced motion collapses it to one iteration.
- Imagery/iconography: Iconoir outline icons at consistent 1.5px visual weight; the brand mark is a solid pine tile. No per-row decorative icon tiles, vendor icons, decorative topology, or status-light animation.
- Avoid: neon, hacker-terminal or cyberpunk motifs, glassmorphism, gradient buttons, card farms, pill spam, uppercase table headers.
- Intentional anti-slop exceptions: eyebrow labels are reserved for role, security, or network scope and must add context rather than repeat a heading; flat 6px status dots and restrained semantic colors encode real online/offline/unknown states and always include text; circles are limited to true radial controls, status dots, and ordered-step markers; monospace is limited to technical identifiers, commands, and request IDs, never general UI chrome.

## Components

- Existing components to reuse: `Modal` (its `sheet` variant carries the member detail drawer), the approve dialog form, the drawer's manage form, member table/cards, member status, and shared button/form primitives under `src/components`.
- New/changed components: public directory row, scoped owner login, admin registry table/cards, add-network dialog, one-time grant panel, claim/reset/rebind forms, owner security settings, and a network-context-aware console. Preserve the existing theme/locale controls, member list/dialogs, device metadata disclosure, health banner, summary, join sheet, and toast/live-region patterns.
- Variants and states: light/dark, Chinese/English, public/pending/active/disabled, claimed/unconfigured/verified, initial/fresh/stale, reachable/unreachable/session-expired, online/offline/unknown, controller/ordinary member, writable/read-only.
- Token/component ownership: CSS custom properties in `app/globals.css`; shared primitives under `src/components`; product policy remains under `src/domain`.

## Secondary device metadata

- Priority: explicitly non-essential. These values never compete with authorization, assigned IP, online state, last seen, latency, or the primary member actions.
- Placement: one collapsed-by-default “诊断信息 / Diagnostics” disclosure in the member detail drawer, at the end of its Connection section and before the Manage section. The approve dialog does not repeat it; a pending member's drawer opens from its name in the pending queue. Do not add another dialog, card, toolbar action, or top-level column.
- Layout: use a semantic definition list. At narrow widths it is one column; at comfortable dialog widths it may use a restrained two-column grid. Render only available rows; when none are available, show one quiet sentence rather than four placeholder rows.
- Styling: labels use normal UI text; MAC, IP, and architecture values may use the identifier font. Do not add OS logos, vendor icons, semantic colors, pills, or copy buttons.
- Terminology:
  - `virtualMac`: “MAC 地址 / MAC address,” with optional help text “ZeroTier 虚拟网卡 / ZeroTier virtual interface.” Do not call it a hardware address.
  - `physicalIp`: “物理 IP / Physical IP,” with help text explaining that it is the controller-observed transport-path IP and may be a public or private address.
  - `os`: “操作系统 / OS.”
  - `architecture`: “架构 / Architecture.”
- Implemented backend/frontend data contract:

```ts
type DeviceInfo = {
  virtualMac: string | null;
  physicalIp: string | null;
  os: string | null;
  architecture: string | null;
};
```

- All four keys are required and nullable so the wire shape is deterministic. Values are untrusted text and require strict parsing/length limits; the client must not infer missing values.
- `physicalIp` may be sourced from a matching peer’s usable `paths[].address`: prefer `active=true`, `expired=false`, then `preferred=true`, then the newest `lastReceive`, use a deterministic tie-breaker, and remove the transport port. If peer telemetry is unavailable or there is no usable path, return `null`.
- The ambiguous `physicalAddress` member property has been removed end-to-end and replaced by the structured `deviceInfo` contract.
- The controller can read only its own virtual MAC from local `/network/{nwid}`. Other members’ virtual MAC, OS, and architecture are not present in the current embedded-controller member or peer payloads; keep them `null` unless a separately authenticated, explicitly designed node inventory reporter is introduced.
- Privacy: do not add Physical IP to local search, mutation audit events, analytics, or routine logs. It remains authenticated, read-only diagnostic context.
- Refresh/error behavior: metadata rides the existing 15-second member snapshot. It must not create a second polling loop, trigger table skeletons, affect write availability, or turn telemetry degradation into controller failure.

## Secondary metadata implementation status

- Backend selection/parsing, controller-local MAC, nullable fallback behavior, strict frontend decoding, bilingual disclosure, mock states, and regression coverage are complete.
- The disclosure lives in the member detail drawer only, remains closed by default, uses native `<details>` plus `<dl>`, and renders one quiet empty sentence when all values are `null`.
- Production and Preview smoke confirm the exact four-key `deviceInfo` shape, the absence of `physicalAddress`, the controller-only protection policy, keyboard disclosure behavior, and Chinese/English copy without exposing Physical IP values.

## Audit

- Network owners open a read-only Audit view from the underlined console tabs directly below the top bar (`role="tablist"` with keyboard arrow navigation). The Audit tab is always present: the BFF merges the backend's member events with this Network's owner-relevant Registry events (network password changed, claim/reset/rebind link used) into one newest-first timeline. When the backend does not declare `audit`, or cannot be reached, the view still lists the Registry events and shows a quiet status notice saying member changes are missing.
- Surface framing: Console Audit sits directly on the canvas (no outer card border, hairlines between rows) matching the other secondary console views; Registry Audit (`/admin/audit/`) is a standalone portal page that frames its event list inside a `.surface` card matching the Admin Registry and public directory portal pages.
- The view reuses the console toolbar selects and row rhythm: grouped event-type `<optgroup>` filters and time range (24 hours, 7 days, 30 days, all), newest first, then a "Load more" button driven by an opaque BFF cursor. Member rows show the action, changed field names (name, IP) for edits, the member's current name as a link into the member detail drawer when known plus its Node ID in the identifier font, and a localized timestamp. Network-wide Registry rows label their middle column "Whole network / 整个网络" so no column reads empty. Narrow widths stack each row; no table, badges or colors are added.
- Events carry field names only, never names, addresses, Physical IP or request bodies. Member retention (180 days or 5000 events per network) is stated in the section description.
- The administrator has a separate Registry audit page at `/admin/audit/`, linked from the registry header. It lists Registry lifecycle and one-time link events across every Network (masked Network ID plus the current private label), with the same type/range filters and "Load more". It never calls a backend and never shows member events.

## Network config

- Network owners open the Network config view from the same underlined console tabs when the backend declares `networkConfig`. Admins have no route to it.
- One console surface with stacked groups separated by borders: general settings (name, access control, IPv4/IPv6 auto-assign, MTU, multicast recipient limit, broadcast) as label/value pairs; routes (target, then "this network" or "via gateway"); IP pools as ranges; DNS (search domain and servers, or "Not set" when the controller has none). Addresses use the identifier font.
- Flow rules, capabilities and tags are the controller's JSON, pretty-printed in a scrollable, focusable block; empty lists read "None". Access control, flow rules, capabilities and tags stay read-only; editable settings use an explicit Edit → Review changes → Confirm & save flow with visible route/pool column headers and unsaved-edit tab-switch protection.

## Connectivity

- Network owners open the Connectivity view from the same underlined console tabs when the backend declares `peers`. Below 520px the tabs wrap cleanly without horizontal clipping or hidden items.
- A three-cell summary (online members, direct, relayed) with count and whole percentage, over a thin two-tone bar capped at 420px (online green for direct, pending amber for relayed). Only online members count; with none online the percentages read "—".
- Member links: one row per Member that is currently a Peer, with clickable name (opening the member detail drawer), Node ID in the identifier font, a Direct or "Relayed via Root" badge (or Offline alone when not online—never Direct and Offline simultaneously), then latency and ZeroTier version. A relayed link has no measured latency ("Latency unknown"). No Physical IP is ever shown.
- Roots: Planet or Moon, Node ID, the Root's current controller-path endpoints in the identifier font, latency and version, with an Unreachable badge when the controller has no live path to it.
- The view reloads whenever the member table refreshes, so it follows the auto-refresh switch; reloads keep the last result on screen.

## Notifications

- Network owners open the Notifications view from the same underlined console tabs when the backend declares `notifications`. Admins have no route to it.
- One console surface: a short description (new Pending members are announced; messages never include Physical IP), "Add webhook" and "Add Telegram" actions, then one row per channel with its name, the redacted URL summary (scheme and host only) in the identifier font, Enabled/Disabled and Signed/Unsigned text badges, and the last delivery result with its time and a localized reason.
- The add/edit form is inline, not a dialog: name, webhook URL, an optional signing key in a password field, a "remove signing key" checkbox when editing, message language (defaults to the console language) and an enabled switch. When editing, an empty URL or key field keeps the stored value; neither is ever shown again after saving.
- A Telegram channel row shows "Chat {chat ID}" in place of the URL summary. Its inline form asks for a bot token (password field, with a hint pointing to @BotFather; empty when editing keeps the stored token, which is never shown again) and a chat ID (numeric, negative for groups and channels, or a public channel's @username), plus the same name, message language and enabled switch. Telegram rejections (invalid token, chat not found, bot blocked, rate limited) show as localized delivery reasons.
- Each row offers "Send test message", Edit and Delete; Delete asks for an inline confirmation. Test results are announced through a polite status line. Narrow widths stack each row and its actions.
- Channel changes and failed deliveries appear in the Audit timeline with the channel ID, changed field names and the failure reason, never a URL or key.

## Multi-network implementation status

- Production and Preview use separate D1 databases as the authoritative registry. Per-network BFF origins and bearer credentials are encrypted with AES-256-GCM and environment/network-bound AAD; only ciphertext, nonce, and key version are stored in D1.
- The only Pages secrets are `ADMIN_PASSWORD_HASH`, `NETWORK_CONFIG_KEY_V1`, and `SESSION_SECRET`, configured independently per environment. Legacy global origin, bearer, and password bindings have been removed.
- Administrator and network-owner sessions use separate `__Host-` cookies with role-bound signatures. Every scoped member request rechecks network status and password version in D1; an administrator cookie cannot authorize member APIs.
- Public output contains only `publicRef` and a masked Network ID. Setup grants are fragment-delivered, hash-only at rest, one-time, and atomically consumed. Disable, delete, reset, and password changes invalidate existing owner sessions.
- Anonymous authentication and setup routes enforce an 8 KiB body limit and a D1-backed 10-attempts-per-minute limiter. The source address is HMAC-derived before storage; raw addresses are not retained.
- Upstream routing is a fixed allowlist. Origins must use HTTPS and match an administrator-controlled hostname suffix; redirects are rejected, successful responses must prove the requested Network ID, and the backend now requires `X-ZT-Network-ID`.
- The bridge import and all unscoped member/session APIs have been deleted. `/login` is retained only as a `308` migration redirect to `/admin/login/`.
- Final cleanup verification passes 89 backend tests; 74 frontend unit/component/Functions tests; lint, typecheck, static export, Pages Functions build, and the 88-file client secret scan; plus 28 E2E cases with two viewport-conditional skips.
- The anti-slop pass removed redundant eyebrow labels, non-identifier monospace, and continuous skeleton shimmer. Dialogs and sheets now use a 150ms close phase, while reduced motion closes immediately. `Modal` uses conditional mounting as its single open-state contract, avoiding a second boolean that can reopen during the close phase. Residual scanner hits are the two contextual eyebrow labels, true circular elements, and identifier-only IBM Plex Mono uses documented above.

## Accessibility

- Target standard: WCAG 2.2 AA, including 400% zoom and 320px width.
- Keyboard/focus behavior: skip link, logical source order, visible focus, modal focus trap, Escape close, and focus restoration to the trigger.
- Contrast/readability: all body text and semantic soft fills target at least 4.5:1; state is never color-only.
- Screen-reader semantics: semantic tables/headings/forms, status announcements through polite live regions, destructive confirmations with explicit consequences.
- Reduced motion and sensory considerations: full `prefers-reduced-motion` support; no flashing, pulsing, parallax, or continuous animation.

## Responsive behavior

- Supported breakpoints/devices: 320px minimum; 360×800, 768×1024, and 1440×900 acceptance views.
- Layout adaptations: member table at 1024px and above; compact device rows below 1024px (status once in the row head, a chevron button into the drawer, facts in a two-column grid). The top bar stays one row: below 760px the subnet and wordmark drop out and the theme control collapses to an icon that keeps its accessible name; the page never scrolls horizontally at 320px.
- Secondary metadata never expands the member card by default; the drawer's Diagnostics disclosure uses a single-column definition list at mobile widths, where the drawer fills the screen.
- Touch/hover differences: controls are 36px on fine pointers and 44px on coarse (touch) pointers; hover never carries unique information.

## Interaction states

- Loading: first load uses stable-height skeletons; background refresh keeps the current snapshot and never re-skeletonizes the table.
- Empty: pending is one calm line; no members and no search results are distinct, actionable messages.
- Error: unknown aliases and wrong passwords intentionally share generic credential copy; claim/reset/rebind links share one expired/revoked/consumed state; rate-limit, service, session expiry, conflict, validation, stale snapshot, and telemetry degradation preserve safe input/state.
- Success: mutation closes or resets the relevant surface only after a fresh server snapshot arrives.
- Drawer edits: authorizing a pending device from its drawer applies any name or fixed-IP edits typed but not yet saved, and refuses while those edits are invalid. Escape keeps closing the drawer after a save disables the focused button.
- Disabled: explanatory text identifies controller protection, controller loss, disabled network status, expired setup grant, or an active mutation.
- Offline/slow network: keep the last snapshot, label it stale, disable writes, and provide manual retry.

## Content voice

- Tone: concise, composed, and concrete; simplified Chinese is primary, English is complete rather than abbreviated.
- Terminology: use “成员/member,” “待审批/pending,” “授权/authorize,” “遥测/telemetry”; retain Node ID, IP, MAC, architecture, and version values verbatim.
- Microcopy rules: say what happened and the safe next step; destructive copy names the consequence; never call rejection a permanent block.

## Implementation constraints

- Framework/styling system: Next.js App Router static export, TypeScript strict mode, Tailwind CSS v4; ~~Cloudflare Pages Functions are the only dynamic server surface~~ (superseded by ADR-0003: the Docker deployment serves the same BFF from a Node server; Pages Functions remain the Cloudflare deployment's server surface).
- Design-token constraints: CSS variables are canonical; no second component theme layer.
- Performance constraints: LCP <2.5s, INP <200ms, CLS <0.1; polling must not cause table skeletons or layout jumps.
- Compatibility constraints: same-origin network-scoped `/api/*` only; dynamic page paths are served by Pages Functions from static shells; no Next Route Handlers, Next Middleware, Server Actions, arbitrary proxy, or `next-on-pages`.
- Test/screenshot expectations: unit/component/security/E2E coverage plus 360×800, 768×1024, and 1440×900 in both themes; keyboard, axe, screen-reader semantics, and reduced motion checks.

## Open questions

- [x] Production and Preview have separate D1 databases and independent `ADMIN_PASSWORD_HASH`, `SESSION_SECRET`, and `NETWORK_CONFIG_KEY_V1` secrets; migration-only legacy secrets were deleted.
- [x] The existing production network was imported, claimed with a separate owner password, and verified through scoped APIs before cleanup.
- [x] Preview/production masked-directory, administrator/owner isolation, claim, scoped BFF, CSRF, stale legacy-route, and post-secret-removal smoke evidence was recorded before bridge removal.
- [x] Authentication throttling is implemented in D1 for every anonymous or reauthentication route; it does not depend on an unverified WAF rule.
- [ ] Confirm the Cloudflare Pages project-level Functions quota setting is `fail closed`; this control is configured in the Cloudflare dashboard rather than `wrangler.toml`.
- [ ] Complete a redacted approve/rename/deauthorize/reject/delete lifecycle against a disposable real node.
- [x] Manual IP writes follow each discovered controller subnet without a feature gate; the frontend treats discovery as a validation snapshot while the backend remains authoritative and rejects conflicts/out-of-range writes.
- [x] MAC, Physical IP, OS, and Architecture are intentionally secondary and hidden from the default member list/card presentation.
- [x] Physical IP can be derived from a current controller-observed peer path without a new node agent.
- [ ] Remote-member virtual MAC, OS, and Architecture remain deferred; do not infer them or deploy a client inventory agent unless their operational value later justifies the added trust and maintenance surface.
