# The Docker container runs the shared TypeScript BFF and the unchanged Python backend as two processes

The Docker deployment image runs two processes. A Node.js server is the entry point: it serves the static UI export, dispatches `/api/*` and page-shell requests to the same Pages Function modules and `server/pages` handlers that the Cloudflare deployment runs (bundled with esbuild), keeps the Registry in a SQLite file on the data volume behind a small D1-shaped adapter over `node:sqlite`, and supervises the backend. The backend is the same `zt_auth_api.py` the Cloudflare deployment runs, started with `NETWORK_SCOPE=all` on a loopback port and called with a bearer that the Node server generates at every start and never persists. The two processes share fate: if the backend exits, the Node server exits and the container restart policy brings both back. We chose this because it is the only layout in which neither the BFF (sessions, Network binding, Setup links, CSRF and rate limiting) nor the backend (Controller writes, Protected member, IP validation) exists twice, so both deployments keep one implementation of every security boundary and ADR-0002's "same backend code in both deployments" holds.

In the Docker deployment the BFF has one deployment-wide upstream (the local backend) instead of a per-Network encrypted origin and bearer. A claimed Network's Registry row records a local-backend marker in place of encrypted connection settings, so claim asks only for the owner password, and backend rebind and bearer rotation do not apply.

## Considered Options

- Rewrite the BFF in Python and run one process: rejected; the session, Setup link, Registry and CSRF logic would exist in two languages and drift, and every new BFF route would have to be written twice.
- Rewrite the backend in TypeScript and run one Node process: rejected; the Cloudflare deployment keeps the Python backend next to its Controller, so the Controller-facing rules would exist twice, contradicting ADR-0002.
- Run the Pages Functions in workerd (`wrangler pages dev`) inside the container, with its local D1: rejected; it is a development tool, much larger, and ties the Docker deployment's Registry to an emulator's storage layout.
- A process supervisor (s6, supervisord): rejected; two fate-sharing processes need a few lines of Node, not another runtime dependency.

## Consequences

- The image carries both a Node.js and a Python runtime.
- With host networking the backend's loopback port is shared with the host, so it is configurable (`BACKEND_PORT`) and the bearer is random per start; the backend still refuses anything but loopback binds.
- The Docker server keeps an explicit route table for `functions/`; a test fails when a Pages Function is added without a matching Docker route.
- The Registry SQLite file and the backend state database both live on the data volume; losing the volume loses the Registry as well as backend state.
- First run needs no secrets: without `ADMIN_PASSWORD_HASH` the Administrator password verifier lives in the Registry (set once through a logged Admin Setup link), and without `SESSION_SECRET` a generated one is kept at `/data/session-secret`. Losing the volume therefore also resets the Administrator password and signs everyone out.
