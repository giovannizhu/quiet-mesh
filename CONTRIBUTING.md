# Contributing

Thanks for helping with Quiet Mesh. This page covers the repository layout, running the console without a Controller, and the checks a change must pass.

## Layout

| Path | What |
|---|---|
| `api/` | The backend: `src/zt_auth_api.py` (Python 3.12, standard library only), its tests, systemd units and operator scripts. [api/api-contract.md](api/api-contract.md) is the HTTP contract. |
| `web/` | The UI (Next.js static export) and the BFF: `functions/` (Pages Functions), `server/pages/` (shared handlers), `server/docker/` (the Docker deployment's Node server). |
| `web/migrations/` | Registry schema migrations, applied to D1 or to the Docker deployment's SQLite. |
| `Dockerfile`, `compose.yaml` | The Docker deployment. |
| `scripts/` | The Docker smoke test with its fake Controller, and the real-value scanner. |
| `docs/` | [Architecture](docs/architecture.md), the [Cloudflare deployment](docs/cloudflare-deployment.md) and the [ADRs](docs/adr/). |

Read [GLOSSARY.md](GLOSSARY.md) first. Code, UI strings, tests and docs use its terms (Member, Pending member, Protected member, Network owner, Registry, Setup link, and so on), and the ADRs record decisions that a change should not silently undo.

## Run the console in mock mode

Mock mode runs the whole UI against an in-browser fake of the BFF. It needs no Controller, no backend and no Cloudflare account.

```bash
cd web
pnpm install
pnpm dev            # http://localhost:3000
```

Requires Node.js 24 and pnpm 10 (`corepack enable` picks the version from `package.json`).

| To see | Go to | Use |
|---|---|---|
| The Network owner console | `/network/?id=deadbeef00c0ffee` | owner password `quiet-mesh` |
| Sign-in by Public ref | `/access/?ref=ExampleRef0123456789ab` (or pick it on the home page) | owner password `quiet-mesh` |
| The Admin page | `/admin/login/` | Admin password `quiet-admin` |
| A claim Setup link | `/setup/#token=mock-claim-token` | any token containing `reset` or `rebind` shows those flows instead; `preloaded` shows a claim whose backend is preset |
| The Admin Setup link | `/admin/setup/#token=mock-admin-setup` | any token containing `admin-setup` |

Mock data uses documentation values only, and the production build swaps in the live client so no mock code or credential ships. To run the built console with the real BFF locally, use `pnpm build && pnpm pages:dev` (Wrangler, with a local D1 from `wrangler.toml` and secrets in an uncommitted `web/.dev.vars`).

## Checks

Run all of these before opening a pull request. CI runs them too.

```bash
# Backend: unit and HTTP tests against a fake Controller
cd api && python3 -m unittest discover -s tests -v

# Frontend: lint, typecheck, Vitest (UI, BFF handlers, Docker server), production build
cd web && pnpm verify

# Browser tests in mock mode: desktop, tablet and mobile, with axe accessibility checks
cd web && pnpm exec playwright install chromium && pnpm test:e2e

# Repository scripts and docs (the release workflow, the configuration tables in the docs)
python3 -m unittest discover -s scripts/tests -v

# The Docker image, end to end against the fake Controller (needs Docker)
docker build -t qm-test-quiet-mesh:smoke .
python3 scripts/docker_smoke_test.py --image qm-test-quiet-mesh:smoke --mode host
python3 scripts/docker_smoke_test.py --image qm-test-quiet-mesh:smoke --mode netns
```

`scripts/scan_real_values.py` checks tracked files for a maintainer's private list of production identifiers. It runs in CI and on release, and contributors do not need it locally. Use only documentation values in code, tests, fixtures and screenshots: Network ID `deadbeef00c0ffee`, Controller `deadbeef00`, subnet `192.0.2.0/24`, addresses `198.51.100.x` and `203.0.113.x`, `2001:db8::/32`, and `example.com` names.

## Conventions

- **Test first.** Write a failing test at the public boundary (an HTTP endpoint, a BFF handler, a component's rendered output), then the code. Keep tests about behavior, not internals.
- **One implementation of each rule.** Controller-facing rules belong in the backend and session, Registry and request rules in the shared BFF handlers, so both deployments get them ([ADR-0003](docs/adr/0003-docker-container-runs-node-bff-and-python-backend.md)).
- **A new backend endpoint** goes into [api/api-contract.md](api/api-contract.md) and, when it is an optional feature, behind a `capabilities` entry so the console can hide it for older backends.
- **A new BFF route** needs an entry in the single route table `web/server/routes.ts` (both deployments dispatch from it, and a sign-in, Setup link or password route must name a rate-limit bucket), a one-line Pages Function file under `web/functions/` whose exact text `functionFileSource` in the same module gives (`tests/functions/routes.test.ts` checks every route has one and none has drifted), and the same method in the mock client, so mock mode keeps working.
- **A new setting** must be documented in the configuration tables: README.md and README.zh-CN.md for the Docker deployment, and [docs/cloudflare-deployment.md](docs/cloudflare-deployment.md) for the backend and Pages. `scripts/tests/test_release_and_docs.py` fails when they drift.
- **UI text** goes into `web/src/i18n/messages.ts` in both Chinese and English.
- **Registry schema changes** are new numbered files in `web/migrations/`; never edit an applied one.
- **Secrets** never go into the repository, logs, Audit events or client bundles. The production build scans its output for secret markers.

## Releases

Maintainers release by pushing a version tag such as `v1.2.0`. [.github/workflows/release.yml](.github/workflows/release.yml) runs the real-value scan, builds the image, smoke-tests it, and publishes `linux/amd64` and `linux/arm64` images to GitHub Container Registry as `1.2.0`, `1.2`, `1` and `latest`. A pre-release tag (`v1.3.0-rc.1`) publishes only its exact version.

## License

By contributing you agree that your contribution is licensed under the [MIT License](LICENSE).
