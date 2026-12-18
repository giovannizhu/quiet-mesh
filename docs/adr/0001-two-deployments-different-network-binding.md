# Two deployments, with different Network binding

Quiet Mesh ships as a **Docker deployment** (one container: UI, BFF, backend, SQLite; the primary quick start) and a **Cloudflare deployment** (Pages + D1, one backend per Network reached through a tunnel). In the Cloudflare deployment each backend stays strictly bound to a single Network, because it is a remote, separately credentialed origin and the binding limits what a leaked bearer can reach. In the Docker deployment one backend serves every Network on its co-located Controller, because it already holds `authtoken.secret` for that Controller and a per-Network binding would add operational cost without adding isolation. Both deployments keep the same Registry, Admin and Network owner model so they share one UI.

## Considered Options

- Docker deployment limited to a single Network with a single password: rejected, it would need its own UI flow and would not grow into multi-Network use.
- Bundling zerotier-one in the image: rejected; the container talks to the host's zerotier-one over loopback, which avoids privileged/TUN containers and redistributing ZeroTier binaries.
