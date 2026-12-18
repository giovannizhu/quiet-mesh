# Quiet Mesh (静域)

A console for self-hosted ZeroTier controllers: devices join a private network, an owner approves them, and the console shows who is connected and how.

## Networks and devices

**Network**:
One ZeroTier virtual network, identified by its 16-hex Network ID, hosted by a Controller.
_Avoid_: Mesh, LAN, nwid (in prose)

**Controller**:
The zerotier-one node that issues configuration for a Network; its node ID is the first 10 hex digits of the Network ID.
_Avoid_: Server, master

**Controller identity**:
The Controller's key pair, from which every one of its Network IDs is derived; losing it loses those Networks permanently, and the only way back is new Networks that every device joins again.
_Avoid_: Controller key, node secret

**Member**:
A node the Controller holds a record for in a given Network, whether authorized or not.
_Avoid_: Device, client, peer (when meaning membership)

**Pending member**:
A Member that has joined but is not authorized yet; this is the join request awaiting approval.
_Avoid_: Applicant, request, unauthorized device

**Protected member**:
The Member that is the Controller itself; it can never be deauthorized, renamed away, or deleted through the console.

**Peer**:
Any node the Controller currently has a ZeroTier link to, from its own peer table; a Peer may or may not be a Member of a given Network.
_Avoid_: Member (when meaning link state)

**Physical IP**:
The public transport address the Controller last observed for a Member's link; transient and treated as sensitive.
_Avoid_: Public IP, real IP

**Online**:
A Member that is a Peer of the Controller and either Direct with traffic received inside the online window (default 2 minutes) or Relayed; a Relayed Member that goes away reads offline only once ZeroTier drops it from its peer table, which can take several minutes.

**Online since**:
When a Member's current unbroken online period began, as observed by the console's own polling.
_Avoid_: Uptime (the device's uptime is unknown to us)

**Direct / Relayed**:
Whether a Peer's active link goes straight between endpoints or through a root (Planet or Moon).

**Root**:
A Planet or Moon the Controller relies on for discovery and relaying.
_Avoid_: Relay server, supernode

**Network config**:
The Controller-side settings of a Network: IP pools, routes, DNS, address assignment modes, MTU, multicast, broadcast, name and flow rules.
_Avoid_: Network settings

## Operations

**Audit event**:
A durable record of who changed what in a Network or in the Registry.
_Avoid_: Log, activity

**Notification channel**:
A destination (webhook or Telegram chat) to which a Network owner has Quiet Mesh send alerts about their Network.
_Avoid_: Integration, hook

## Deployments

**Docker deployment**:
One container on the Controller host serving UI, BFF and backend for every Network on that Controller.
_Avoid_: Self-hosted mode (both deployments are self-hosted)

**Cloudflare deployment**:
UI and BFF on Cloudflare Pages with D1, reaching one backend per Network through a tunnel.
_Avoid_: CF mode, edge mode

## People and access

**Network owner**:
The person who holds a Network's password and manages its Members.
_Avoid_: User, network admin

**Admin**:
The single global operator who adds, disables, and deletes Networks in the Registry but cannot manage Members.
_Avoid_: Superuser, root, owner

**Registry**:
The list of Networks the console knows about, with each one's lifecycle state and connection settings.
_Avoid_: Directory (except for the public listing page)

**Public ref**:
The random public alias under which a Network appears in the anonymous directory, hiding its Network ID.
_Avoid_: Slug, alias

**Setup link**:
A one-time link that lets a Network owner claim, reset, or rebind a Network.
_Avoid_: Invite, grant (in user-facing prose)

**Admin Setup link**:
The one-time link the Docker deployment logs on its first start, while no Administrator password exists, where the Administrator chooses that password. Valid 30 minutes; never issued again once used. Not a Setup link: it belongs to no Network.
_Avoid_: Bootstrap link, admin invite
