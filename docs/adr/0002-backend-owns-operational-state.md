# The backend owns operational state; the Registry store owns the Registry

Member audit events, notification settings and secrets, and online-since tracking live in a SQLite store inside the backend, next to the Controller, and the backend runs the poller that detects new Pending members. The Registry and Registry audit events stay in D1 (Cloudflare deployment) or in the container's SQLite (Docker deployment), and the BFF merges both audit sources into one view for the Network owner. We chose this because Pages Functions cannot run background jobs, the poller has to sit close to the Controller anyway, and putting the state in the backend lets both deployments run the same backend code.

## Considered Options

- Everything in D1 plus a separate Cloudflare Worker cron for polling: rejected; it adds a component to the Cloudflare deployment and would need a second implementation for the Docker deployment.

## Consequences

- The backend gains persistent state (systemd `StateDirectory` in the Cloudflare deployment, a volume in Docker), which the original "stateless, log-only audit" design did not have.
- Notification secrets reach the backend host and never touch D1 or the browser.
