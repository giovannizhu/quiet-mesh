# Controller setup

This guide takes you from a bare Linux host to a ZeroTier Controller with a Network on it, connected to Quiet Mesh, with a first device approved. Quiet Mesh manages the Networks on a self-hosted Controller; this is the part that comes before it.

1. [Choosing a host](#1-choosing-a-host)
2. [Installing zerotier-one](#2-installing-zerotier-one)
3. [Backing up the Controller identity](#3-backing-up-the-controller-identity)
4. [Creating a Network](#4-creating-a-network)
5. [Connecting the Network to Quiet Mesh](#5-connecting-the-network-to-quiet-mesh)
6. [Getting devices to join](#6-getting-devices-to-join)
7. [Troubleshooting](#troubleshooting)
8. [Out of scope: self-hosted roots](#out-of-scope-self-hosted-roots)

Examples use the documentation values `deadbeef00` (the Controller's address), `deadbeef00c0ffee` (Network ID), `198.51.100.0/24` (the Network's subnet) and `example.com`. Replace them with yours; for the subnet, see [Choosing a subnet](#choosing-a-subnet).

## 1. Choosing a host

The Controller is an ordinary zerotier-one node that also issues the configuration for its Networks: it admits devices, signs their credentials and hands out IP addresses and routes ([ZeroTier: What is a Network Controller?](https://docs.zerotier.com/what-is-a-controller/)). Pick a host that is:

- **Always on.** A server, a VPS or a small always-on machine at home, not a laptop.
- **Linux.** Both Quiet Mesh deployments run their backend next to the Controller on Linux: the Docker deployment needs Docker with Compose v2, the Cloudflare deployment needs systemd and Python 3.11 or newer (see [Requirements and compatibility](../README.md#requirements-and-compatibility)).
- **Allowed outbound UDP.** ZeroTier needs outbound UDP port 9993 to reach its root servers; for the best results, allow outbound UDP to any address and port ([ZeroTier: Enterprise Deployment Guide](https://docs.zerotier.com/enterprise-deployment/#firewall-and-nat-considerations)).
- **Ideally reachable on inbound UDP 9993.** It is not required, but a public address or a forwarded UDP port 9993 makes direct paths between devices and the Controller more likely, because the hard cases for ZeroTier's hole punching are two devices both behind strict NAT ([ZeroTier: Corporate Firewalls](https://docs.zerotier.com/corporate-firewalls/)).
- **Keeping accurate time.** ZeroTier asks for a Controller clock within 30 to 60 seconds of real time; use NTP ([ZeroTier: The Protocol](https://docs.zerotier.com/protocol/)).

It does not need a static IP address or a domain name: devices find the Controller by its ZeroTier address, wherever it is.

**While the Controller is offline**, a device asks the Controller for its configuration when it joins and whenever it refreshes it, and nobody else can answer. So:

- a new device cannot join, and waits in `REQUESTING_CONFIGURATION`;
- approvals, deauthorizations and Network config changes do not reach devices until the Controller is back;
- if zerotier-one itself is stopped, Quiet Mesh cannot read or change the Network at all.

Devices that already have their configuration keep talking to each other for a while; ZeroTier says existing connections continue when its hosted controller is unreachable. It does not document how long that lasts for a self-hosted Controller, so plan for the Controller to be online whenever the Network is in use.

## 2. Installing zerotier-one

### On the host

Install ZeroTier's official package. On Debian, Ubuntu, RHEL, Fedora and related distributions, ZeroTier's install script adds its package repository and installs `zerotier-one` ([ZeroTier: Download](https://www.zerotier.com/download/)). With GPG installed, use the variant that checks the script's signature:

```bash
curl -s 'https://raw.githubusercontent.com/zerotier/ZeroTierOne/main/doc/contact%40zerotier.com.gpg' | gpg --import && \
if z=$(curl -s 'https://install.zerotier.com/' | gpg); then echo "$z" | sudo bash; fi
```

Afterwards, `apt` or `yum` keeps it updated. Other distributions may have their own package; read [ZeroTier's download page](https://www.zerotier.com/download/) for the current options.

Check that the service runs and is online:

```bash
systemctl status zerotier-one          # should be active (running)
sudo zerotier-cli info
# 200 info deadbeef00 1.14.2 ONLINE
```

The third field is the Controller's address, the first 10 hex digits of every Network ID it will create. `ONLINE` means it reaches ZeroTier's root servers. `OFFLINE` or `TUNNELED` means it does not, or only over a TCP fallback; see [The Controller is not online](#the-controller-is-not-online).

zerotier-one keeps its state in `/var/lib/zerotier-one`: the identity, the local API token `authtoken.secret` that Quiet Mesh's backend reads, and the Controller's database in `controller.d/`. Only root can read it.

### With the Docker deployment's `zerotier` profile

If you use the [Docker deployment](../README.md#quick-start-docker) and do not want zerotier-one on the host, the Compose file has an optional `zerotier` profile that runs the official `zerotier/zerotier:1.14.2` image as the Controller, with host networking and its state in `./zerotier-one/` next to `compose.yaml`. Point Quiet Mesh at that Controller's token in `.env`, then start both:

```bash
echo 'ZT_AUTHTOKEN=./zerotier-one/authtoken.secret' >> .env
docker compose --profile zerotier up -d --build
docker compose --profile zerotier exec zerotier zerotier-cli info
# 200 info deadbeef00 1.14.2 ONLINE
```

Keep using `--profile zerotier` on every `docker compose` command that should include the Controller.

## 3. Backing up the Controller identity

> **Do this before you create a Network.** A Network ID starts with the Controller's address, and that address comes from the **Controller identity**, the key pair in `identity.secret`. If the identity is lost, every Network on the Controller is lost with it, permanently: nothing can issue configuration for those Network IDs again ([ZeroTier: The Protocol](https://docs.zerotier.com/protocol/)). The only way back is new Networks, and every device joining again.

ZeroTier's advice is to copy the whole zerotier-one directory, above all `identity.secret` and `controller.d/` ([ZeroTier: Network Controller](https://docs.zerotier.com/controller/#backup-your-controller)):

| File | Holds | Replaceable? |
|---|---|---|
| `identity.secret`, `identity.public` | The Controller identity: its address and private key, which signs every Network's configuration | No |
| `controller.d/` | The Controller's database: every Network, its config, and every Member with its authorization, name and IP | Only by rebuilding each Network and approving every device again |
| `authtoken.secret` | The local API token Quiet Mesh uses | Yes; a new one is generated if missing |

Back up the whole directory, with zerotier-one stopped so the copy is consistent. On a host install:

```bash
sudo systemctl stop zerotier-one
sudo tar -czf zerotier-controller.tar.gz -C /var/lib/zerotier-one .
sudo systemctl start zerotier-one
```

With the Compose profile, from the directory holding `compose.yaml`:

```bash
docker compose --profile zerotier stop zerotier
sudo tar -czf zerotier-controller.tar.gz -C zerotier-one .
docker compose --profile zerotier start zerotier
```

Treat the archive like the Controller itself: `identity.secret` is the private key of a certificate authority for your Networks, and whoever holds it can admit devices to them. Keep a copy off the host. The identity never changes, but `controller.d/` changes with every approval and config edit, so back it up again regularly.

This covers the Controller only. Quiet Mesh's own state (Registry, Audit events, Notification channels) is backed up separately: see [Backup and restore](../README.md#backup-and-restore) for the Docker deployment and [Backup and restore](cloudflare-deployment.md#backup-and-restore) for the Cloudflare deployment.

### Restoring onto a new host

1. Install zerotier-one on the new host as above. It generates a fresh identity on first start, which the restore replaces.
2. Stop it (`sudo systemctl stop zerotier-one`, or `docker compose --profile zerotier stop zerotier`).
3. Extract the archive over its directory: `sudo tar -xzf zerotier-controller.tar.gz -C /var/lib/zerotier-one` (or `-C zerotier-one` for the Compose profile).
4. Start it again and check that `zerotier-cli info` shows the old address.
5. Restart Quiet Mesh's backend so it reads the restored `authtoken.secret`: `docker compose restart quiet-mesh`, or `sudo systemctl restart zt-auth-api` in the Cloudflare deployment.

Devices find the Controller by its address, so they reconnect on their own; nobody joins again. Never run the old and the new host at the same time: two nodes with one identity behave unpredictably ([ZeroTier: Enterprise Deployment Guide](https://docs.zerotier.com/enterprise-deployment/#identity-files)).

## 4. Creating a Network

### Choosing a subnet

Every Network needs an IPv4 subnet for its devices. Pick one that does not overlap any network your devices sit on, or traffic for those addresses goes the wrong way. A good choice is a random /24 inside `10.0.0.0/8` or `172.16.0.0/12` that none of your LANs use. Avoid common router defaults such as `192.168.0.0/24`, `192.168.1.0/24` and `10.0.0.0/24`.

The commands below use `198.51.100.0/24`, a range reserved for documentation. Replace it with your own private range.

### With `create-network`

`create-network` creates a private Network on the local Controller in one command. It is part of Quiet Mesh's backend and needs only the Controller's local API address and token.

**Docker deployment**, with the `quiet-mesh` container running (it already holds the Controller's address and token):

```bash
docker compose exec quiet-mesh node /app/server.mjs create-network --name office --subnet 198.51.100.0/24
```

**Cloudflare deployment**, on the Controller host. You create the Network before configuring the backend, because its configuration needs the Network ID, so run the backend module from your checkout of this repository. It is standard-library Python and reads the token from `/var/lib/zerotier-one/authtoken.secret` by default, hence `sudo`:

```bash
sudo python3 api/src/zt_auth_api.py create-network --name office --subnet 198.51.100.0/24
```

Once the backend is installed, `sudo python3 /opt/zt-auth-api/zt_auth_api.py create-network …` does the same.

On success it prints the new Network ID and what to do next:

```text
Created Network deadbeef00c0ffee "office" with subnet 198.51.100.0/24.

Next steps:
  Docker deployment: sign in to the Admin console, enable this Network in the
    Registry, then issue its Setup link for the Network owner.
  Cloudflare deployment: set these in the backend's /etc/zt-auth-api/config.env,
    deploy the backend, then register the Network in the Registry
    (docs/cloudflare-deployment.md):
      NWID=deadbeef00c0ffee
      SUBNET=198.51.100.0/24

Joining devices, backups and troubleshooting: docs/controller-setup.md
```

| Option | Meaning |
|---|---|
| `--name` | Required. The Network's name: not blank, at most 127 UTF-8 bytes, no control characters, and not already used by another Network on this Controller. |
| `--subnet` | Required. The Network's IPv4 subnet, written as its network address (`198.51.100.0/24`, not `198.51.100.1/24`), /30 or larger. The same rule as the backend's `SUBNET` setting. |
| `--zt-host` | The Controller's local API. Default: `ZT_HOST`, or `http://127.0.0.1:9993`. Must be a loopback HTTP URL. |
| `--zt-token-file` | The file holding the Controller's `authtoken.secret`. Default: `ZT_TOKEN_FILE`, or `/var/lib/zerotier-one/authtoken.secret`. |

It also honours `UPSTREAM_TIMEOUT_SECONDS` (default 5). In the Docker deployment the container's own `ZT_HOST` and mounted token are passed to it.

What it does, in order:

1. Reads the Controller's address from its status API.
2. Refuses the name if a Network on the Controller already has it, so running it twice does not create a duplicate.
3. Creates a Network with an ID the Controller generates under its address, and sets:
   - private access control: every device must be approved;
   - automatic IPv4 assignment;
   - one IPv4 pool spanning the subnet's usable addresses (`198.51.100.1` to `198.51.100.254` for a /24);
   - one route for the subnet, with no gateway;
   - the name.
4. Reads the Network back and checks each of those settings, and that Quiet Mesh's own Network config rules accept the result.

It never prints the Controller's token. IPv6, DNS, more pools or routes, and the MTU are left at the Controller's defaults; the Network owner can change them later under **Network config** in the console.

On any failure it exits non-zero with one line naming what to check:

| Message, after `zt-auth-api create-network:` | Check |
|---|---|
| `--subnet must be a canonical IPv4 network`, `must be IPv4`, `must contain usable host addresses` | The subnet: a network address such as `198.51.100.0/24`, /30 or larger. Nothing was created. |
| `--name must not be blank`, `--name must be at most 127 UTF-8 bytes`, `--name must not contain control characters` | The name. Nothing was created. |
| `a Network named "office" already exists on this Controller (…)` | Choose another `--name`. Nothing was created. |
| `cannot read Controller token credential at …` | `ZT_TOKEN_FILE` or `--zt-token-file`, and whether you ran it with `sudo`. |
| `ZT_HOST must use a loopback host` | `ZT_HOST` or `--zt-host`: the Controller's API is only reached over loopback. |
| `cannot reach the Controller at …` | That zerotier-one is running, and that `ZT_HOST` names its port (see [The backend reports the Controller unavailable](#the-backend-reports-the-controller-unavailable-or-rejecting-requests)). |
| `the Controller at … rejected the request` | That the token file holds this Controller's `authtoken.secret`. |
| `… answered 404, so it is not a ZeroTier Controller's local API` or `the Controller at … refused the request with HTTP …` | `ZT_HOST` or `--zt-host`: it reaches something other than this Controller's local API, usually another service on that port. |
| `the Controller did not apply … to the new Network …` or `… does not pass the backend's Network config rules` | The Network was created but is not as asked. Inspect it with the API calls below, then fix or delete it. |

### The same with the Controller's API

`create-network` uses zerotier-one's local API on `127.0.0.1:9993`, documented by ZeroTier ([ZeroTier: Network Controller](https://docs.zerotier.com/controller/)). To see what it does, or to adapt it, here are the equivalent calls on the Controller host:

```bash
TOKEN=$(sudo cat /var/lib/zerotier-one/authtoken.secret)
NODEID=$(sudo zerotier-cli info | cut -d " " -f 3)      # deadbeef00, also "address" in /status

# Create the Network; the trailing ______ asks the Controller to generate the ID.
curl -s -X POST "http://127.0.0.1:9993/controller/network/${NODEID}______" \
  -H "X-ZT1-Auth: ${TOKEN}" \
  -d '{"name": "office", "private": true, "v4AssignMode": {"zt": true},
       "ipAssignmentPools": [{"ipRangeStart": "198.51.100.1", "ipRangeEnd": "198.51.100.254"}],
       "routes": [{"target": "198.51.100.0/24", "via": null}]}'
# The response is the new Network; its "id" is the Network ID, such as deadbeef00c0ffee.

# Read it back, and list every Network on the Controller.
curl -s "http://127.0.0.1:9993/controller/network/deadbeef00c0ffee" -H "X-ZT1-Auth: ${TOKEN}"
curl -s "http://127.0.0.1:9993/controller/network" -H "X-ZT1-Auth: ${TOKEN}"
```

The token is in your shell's variable and in `curl`'s command line for the duration of the call; do this only on a host whose other users you trust, and close the shell afterwards. The token controls every Network on the Controller.

## 5. Connecting the Network to Quiet Mesh

### Docker deployment

The Registry discovers every Network on the co-located Controller, so there is nothing to configure:

1. Sign in at `/admin/login/`. The new Network is listed as **Not enabled**.
2. **Enable** it and issue the claim Setup link (valid 24 hours, shown once).
3. Hand the link to the Network owner, or use **Claim it myself**. The owner chooses a password and lands in the Network's console.

The [walkthrough in the README](../README.md#walkthrough-the-first-hour) covers these steps and the first hour after them.

### Cloudflare deployment

Each Network has its own backend next to the Controller. With the Network ID and subnet that `create-network` printed:

1. Set `NWID` and `SUBNET` in `/etc/zt-auth-api/config.env` and install the backend: [1. Backend on the Controller host](cloudflare-deployment.md#1-backend-on-the-controller-host).
2. Give it a Tunnel hostname: [Tunnel](cloudflare-deployment.md#tunnel).
3. Register the Network in the Registry and have the Network owner claim it with the backend's origin and bearer: [3. Register and claim a Network](cloudflare-deployment.md#3-register-and-claim-a-network).

A second Network on the same Controller needs a second backend instance: see [More than one Network](cloudflare-deployment.md#more-than-one-network).

## 6. Getting devices to join

A device needs ZeroTier One, from [ZeroTier's download page](https://www.zerotier.com/download/) (Windows, macOS, Linux) or the iOS and Android app stores, and the Network ID. On Linux:

```bash
sudo zerotier-cli join deadbeef00c0ffee
# 200 join OK
```

In the desktop and mobile apps, join the Network by entering the same ID. The Network owner's console shows the exact command under **Add device**.

Because the Network is private, the device now waits for approval. Its status reads `ACCESS_DENIED`, and the apps say Access Denied:

```bash
sudo zerotier-cli listnetworks
# 200 listnetworks deadbeef00c0ffee  … ACCESS_DENIED PRIVATE …
```

That is expected: tell the person to wait for the Network owner rather than leaving and joining again. On the Controller, the device is now a **Pending member**. In Quiet Mesh it appears at the top of the Network owner's Member table, in the **Pending approval** queue, and every enabled Notification channel gets a message. **Approve** it, optionally with a name and a fixed IP from the subnet. The device then reads `OK PRIVATE` with an address from `198.51.100.0/24`. **Reject** deletes the Member instead; it can join again.

The Controller host does not need to join its own Network. If it does, it appears as the Protected member, which Quiet Mesh never lets anyone deauthorize or delete.

## Troubleshooting

### The Controller is not online

`sudo zerotier-cli info` (or `docker compose --profile zerotier exec zerotier zerotier-cli info`) prints one of:

- **`ONLINE`**: fine.
- **No answer, or an error that it cannot connect to the service**: zerotier-one is not running. Check `systemctl status zerotier-one` and `journalctl -u zerotier-one`, or `docker compose --profile zerotier logs zerotier`.
- **`OFFLINE`**: it cannot reach ZeroTier's root servers yet. Give it a few seconds after a start; if it stays offline, check that outbound UDP 9993 is allowed by the host firewall, the cloud provider's security group and the router.
- **`TUNNELED`**: UDP is blocked and ZeroTier fell back to a TCP relay. It works, but slowly; allow outbound UDP.

Also check the host's clock: a Controller whose time is off by more than about a minute causes problems for its Networks ([ZeroTier: The Protocol](https://docs.zerotier.com/protocol/)).

### A device is stuck requesting configuration

`zerotier-cli listnetworks` on the device shows the Network's status. It tells you where the problem is:

| Status | Meaning |
|---|---|
| `REQUESTING_CONFIGURATION` | The device has not heard back from the Controller. Normal for up to about a minute after joining; longer means the device cannot reach the Controller. |
| `ACCESS_DENIED` | The Controller answered: the device is a Pending member waiting for approval. Approve it in Quiet Mesh. |
| `NOT_FOUND` | No such Network: check the Network ID for a typo. |
| `OK` | Joined and approved. |

([ZeroTier: CLI](https://docs.zerotier.com/cli/).) For a device stuck in `REQUESTING_CONFIGURATION`:

- Check that the Controller is online, as above.
- Check that the first 10 hex digits of the Network ID are the Controller's address (`deadbeef00` in `deadbeef00c0ffee`). That is how the device finds the Controller.
- On the device, `sudo zerotier-cli peers` should list the Controller's address. If it does not, or `zerotier-cli info` on the device is not `ONLINE`, the device's own network blocks UDP: try it from another network, such as a phone hotspot.

### A Member is Relayed rather than Direct

Quiet Mesh shows each Member's path as **Direct** or **Relayed**, in the Member drawer and the Connectivity panel. Relayed means the traffic between the Controller and that device bounces through a ZeroTier root, because the two could not open a direct UDP path. It works, with more latency and less throughput ([ZeroTier: Relaying](https://docs.zerotier.com/faq/relaying/)).

The usual causes are a firewall that blocks UDP and NAT that is hard to traverse: symmetric NAT, carrier-grade NAT on mobile and some home connections, and strict corporate firewalls. What usually helps:

- Allow outbound UDP to any address and port on both sides, not just port 9993.
- Make the Controller reachable on inbound UDP 9993: a host with a public address, or a port forward on its router. ZeroTier rates a direct path as likely whenever one side has no NAT.
- Behind a router you control, look for options named full cone NAT, endpoint-independent mapping or persistent NAT ([ZeroTier: Corporate Firewalls](https://docs.zerotier.com/corporate-firewalls/)).

On either end, `sudo zerotier-cli peers` shows `DIRECT` or `RELAY` per peer. A Relayed Member also reads online a little longer after it disconnects; see the [README FAQ](../README.md#a-relayed-member-still-shows-online-for-a-few-minutes-after-it-disconnects).

### The backend reports the Controller unavailable or rejecting requests

The symptoms: the Admin Registry says it could not read the Networks on the Controller, the Network owner's console says the Controller is temporarily unreachable, or the backend answers with `controller_unavailable`, `controller_timeout` or `controller_rejected`. Quiet Mesh's backend reaches the Controller at `ZT_HOST` with the token from `authtoken.secret`, and one of the two is wrong:

- **Unavailable or timing out**: zerotier-one is not running (see [The Controller is not online](#the-controller-is-not-online)), or `ZT_HOST` names the wrong port. zerotier-one writes its port to `/var/lib/zerotier-one/zerotier-one.port`; `ZT_HOST` defaults to `http://127.0.0.1:9993`. The Docker deployment uses host networking, so `127.0.0.1` is the host's loopback.
- **Rejected**: the token Quiet Mesh holds is not this Controller's. In the Docker deployment, `ZT_AUTHTOKEN` in `.env` must point at the Controller's `authtoken.secret` (`./zerotier-one/authtoken.secret` with the Compose profile). In the Cloudflare deployment, the unit loads `/var/lib/zerotier-one/authtoken.secret`.
- **After reinstalling or restoring zerotier-one**, its token may have changed while the backend still holds the old one: the backend reads the token when it starts. Restart it with `docker compose restart quiet-mesh` or `sudo systemctl restart zt-auth-api`.

`create-network` reports the same problems as one line naming the setting to check; see the error table in [With `create-network`](#with-create-network).

## Out of scope: self-hosted roots

This guide assumes ZeroTier's public root servers, which every node uses by default for discovery and relaying. Running your own roots (moons or a custom planet) is outside this guide; see ZeroTier's [Enterprise Deployment Guide](https://docs.zerotier.com/enterprise-deployment/#self-hosted-infrastructure) and [The Protocol](https://docs.zerotier.com/protocol/). Quiet Mesh's Connectivity panel shows whichever Roots the Controller uses.
