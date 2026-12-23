# TrustLance

TrustLance is a freelance marketplace where the payment for each order is held by an Ethereum smart contract instead of the platform. The client locks ETH when creating an order; the contract pays the freelancer after approval, refunds the client on cancellation, or freezes the funds while an administrator resolves a dispute.

This monorepo holds the whole system: a Next.js web app, a KrakenD API gateway, two NestJS microservices and the Solidity contract.

## Contents

- [Features](#features)
- [Architecture](#architecture)
- [Database Schema](#database-schema)
- [Escrow](#escrow)
- [Use-Case Diagrams](#use-case-diagrams)
- [Requirements](#requirements)
- [Quick Start](#quick-start)
- [Configuration](#configuration)
- [Development](#development)
- [Repository Structure](#repository-structure)

## Features

### Escrow

- Lock, release and refund ETH from the browser through MetaMask.
- Disputes that freeze the funds until the contract owner settles them.
- A 2.5% default platform fee, capped at 10% in the contract.
- Wallet balance, gas price and live ETH/USD rate in the UI.

### Marketplace

- Hierarchical categories, and orders with full-text search, filters and sorting.
- The full order flow: apply, approve or reject an applicant, submit work, accept or reject it, rate the freelancer from 1 to 5 stars.
- Comments, abuse reports, public profiles and one-to-one chat over WebSocket.
- Global and per-category permissions for administrators.

### Accounts and security

- Email confirmation, password reset, and two-factor login by email code or TOTP app.
- RS256 access and refresh tokens in cookies, with immediate revocation at the gateway.
- Read-only and read/write API tokens.
- Sensitive account settings require a fresh identity check.

### AI assistant

- A chat widget backed by Groq that answers with the visible text of the current page as context.

### Gateway and observability

- One entry point that validates JWTs, limits request rates and detects bots.
- Two custom Go plugins: CAPTCHA (text, digit, math and audio) and API token validation.
- Prometheus metrics, Grafana dashboards and Jaeger traces.

## Architecture

The diagrams below come from the design stage; notes next to each diagram state where the current implementation differs.

![TrustLance C4 system context diagram](docs/images/c4-context.png)

*Code differences*: the diagram labels the blockchain as "Ethereum main blockchain", while `trustlance-contracts` only configures a local simulated Hardhat network (`chainId: 31337`). The browser talks directly to MetaMask and the Groq API rather than routing those calls through a backend service.

![TrustLance C4 container diagram](docs/images/c4-container.png)

*Code differences*: `Main Service` does not call the blockchain or Groq—`trustlance-frontend` sends escrow transactions via MetaMask and calls Groq directly from the browser, while `trustlance-main` only persists `contractTxHash` strings in MongoDB. The gRPC direction matches the code: `trustlance-auth` is the gRPC client calling `trustlance-main` (`SignUp`, `BanUser`, `UnbanUser`, `DeleteUser`).

![TrustLance C4 component diagram](docs/images/c4-component.png)

*Code differences*: `trustlance-main` has no LLM controller or service and makes no blockchain calls (both happen in the browser). KrakenD has no WebSocket proxy: the browser connects to the chat gateway directly. The diagram's "Orders" are `tasks` in the code, and it omits the `comments` and `reports` modules and the gRPC link from `trustlance-auth` to `trustlance-main`.

![TrustLance deployment diagram](docs/images/deployment.png)

*Code differences*: all local/Docker Compose links use plain `HTTP` (no TLS), not `HTTPS`. KrakenD exports Prometheus metrics on port `9091` (scraped by Prometheus) and sends OTLP traces directly to `jaeger:4317`—Prometheus and Jaeger are not connected to each other, and Grafana queries Prometheus (`http://prometheus:9090`). Real-time chat also connects directly from the browser to `trustlance-main` via `ws://localhost:3501/chat-ws`.

| Folder | Stack | Ports (Compose / Dev) | Responsibility |
| --- | --- | --- | --- |
| [`trustlance-frontend`](trustlance-frontend) | Next.js 15, React 19 RC, TypeScript, Tailwind CSS, ethers v6, `@assistant-ui/react` | `3002` (`pnpm dev`), `3000` (`pnpm start`) | Web UI, MetaMask escrow calls, direct Groq AI widget, `/api/eth-price` proxy |
| [`trustlance-api-gateway`](trustlance-api-gateway) | KrakenD CE, Go 1.25.3 (`jwt-revoker` + plugins), Prometheus, Grafana, Jaeger | `8080` (KrakenD), `9000` (revoker), `9090` (Prometheus), `3000` (Grafana), `16686`/`4317`/`4318` (Jaeger) | API routing, JWT/JWKS validation, CAPTCHA & token plugins, JWT revocation, metrics, traces |
| [`trustlance-auth`](trustlance-auth) | NestJS 11, Fastify, TypeORM, PostgreSQL, Redis, Nodemailer, `otpauth` | `3500` (Compose; code default `3000`), `5432` (PostgreSQL) | Accounts, RS256 JWT/JWKS, email OTP & TOTP 2FA, API tokens, gRPC client |
| [`trustlance-main`](trustlance-main) | NestJS 10, Fastify, Mongoose, MongoDB, gRPC, `ws` | `3501` (HTTP + `/chat-ws`), `50051` (gRPC), `27017` (MongoDB) | Tasks, categories, permissions, comments, reports, profiles, chat, gRPC server |
| [`trustlance-contracts`](trustlance-contracts) | Solidity `^0.8.20`, OpenZeppelin 5, Hardhat 3, ethers v6 | Local Hardhat (`chainId: 31337`) | `TaskEscrow` smart contract and deployment script |

## Database Schema

![TrustLance database schema diagram](docs/images/database-schema.png)

*Code differences*: the diagram shows the original single-database design. The implementation splits the data between the two services:

| Store | Service | Contents |
| --- | --- | --- |
| MongoDB | `trustlance-main` | `users`, `categories`, `tasks`, `comments`, `reports`, `messages`, `user_category_permissions`, `user_topic_permissions` |
| PostgreSQL | `trustlance-auth` | Accounts (password hash, ban, email confirmation and 2FA fields) and API tokens |
| Redis | `trustlance-auth` | Email codes, password reset tokens and the status of issued tokens |

- `topics` became `tasks`, which also store the applicants, performer, status, rating and escrow transaction hash.
- Profile fields, contacts, activity counters and global permissions are embedded in `users` instead of having their own collections.
- The edit and permission history, `topic_reviews`, `topic_actions`, `transactions`, `files`, `notifications` and `user_violations` collections are not implemented.

## Escrow

[`TaskEscrow.sol`](trustlance-contracts/contracts/TaskEscrow.sol) keys each task by `keccak256(abi.encodePacked(taskDbId))` (`1..64` bytes, `MAX_ID_LEN = 64`). Direct ETH transfers to `receive()` or `fallback()` revert with `"Use fundTask()"`. The default platform fee is `250` basis points (2.5%), configurable by the owner up to `MAX_FEE_BP = 1000` (10%).

```mermaid
stateDiagram-v2
  [*] --> Nonexistent
  Nonexistent --> Funded: fundTask()
  Funded --> Completed: releaseToFreelancer() [client, fee]
  Funded --> Cancelled: cancelTask() [client, full refund]
  Funded --> Disputed: raiseDispute() [client or owner]
  Funded --> Cancelled: adminRelease() [owner, no fee]
  Disputed --> Completed: resolveDispute(freelancer) [owner, fee]
  Disputed --> Cancelled: resolveDispute(client) [owner, no fee]
  Disputed --> Cancelled: adminRelease() [owner, no fee]
  Completed --> [*]
  Cancelled --> [*]
```

| Function | Caller | Allowed States | Behavior |
| --- | --- | --- | --- |
| `fundTask(taskDbId)` | Any (`payable`, unpaused) | `Nonexistent` | Locks `msg.value > 0` ETH and records `client = msg.sender` |
| `releaseToFreelancer(taskDbId, freelancer)` | `task.client` (unpaused) | `Funded` | Accrues fee to `pendingWithdrawals[feeRecipient]`, pays remainder to `freelancer` |
| `cancelTask(taskDbId)` | `task.client` (unpaused) | `Funded` | Refunds full `amount` to `client` with no fee |
| `raiseDispute(taskDbId)` | `task.client` or `owner()` (unpaused) | `Funded` | Freezes funds in `Disputed` (freelancers cannot call this on-chain; off-chain `POST /v1/tasks/:id/raise-dispute` allows client, freelancer, or admin) |
| `resolveDispute(taskDbId, recipient)` | `owner()` | `Disputed` | `recipient != client` -> `Completed` (deducts fee); `recipient == client` -> `Cancelled` (no fee) |
| `adminRelease(taskDbId, recipient)` | `owner()` | `Funded`, `Disputed` | Emergency settlement to `recipient` with no fee; sets state `Cancelled` |
| `withdraw()` | Any | Any | Pulls caller's `pendingWithdrawals[msg.sender]` balance (used for platform fees and failed push transfers) |
| `setFeeRecipient`, `setFeeBasisPoints`, `pause`, `unpause` | `owner()` | Any | Admin configuration and emergency pause controls |

ETH payouts use `_sendEth` (`call{value, gas: 30_000}`); if a push transfer fails, the amount is credited to `pendingWithdrawals[to]` for withdrawal via `withdraw()`. Platform fees are always accrued to `pendingWithdrawals[feeRecipient]`. The frontend ABI includes `withdraw()` and `pendingWithdrawals()`, but there is no UI button to call `withdraw()`. View functions: `getTask`, `getTaskState`, `getContractBalance`, `pendingWithdrawals`.

## Use-Case Diagrams

The original design-stage use-case diagrams (labels in Ukrainian) are collapsed below with English captions and implementation differences.

<details>
<summary>Escrow mechanism on blockchain (Ukrainian labels)</summary>

![Escrow mechanism use-case diagram](docs/images/use-case-escrow.png)

*Caption*: Client, Freelancer, and Administrator escrow actions—locking ETH on task creation, cancelling/refunding, confirming completion and releasing ETH, rejecting work, connecting a wallet, viewing balance/gas price, opening a dispute, accepting/submitting work, viewing escrow status, and admin dispute resolution.

*Code differences*: the contract uses `fundTask()`, `cancelTask()`, and `releaseToFreelancer()` instead of `lock()`, `refund()`, and `release()`. Freelancers cannot trigger on-chain dispute freezing in `TaskEscrow.raiseDispute()` (only the client or contract owner can; freelancers can only open an off-chain dispute). There is no pre-funding balance check or in-app on-chain transaction history view (only external `etherscan.io` links).

</details>

<details>
<summary>User profile and metadata (Ukrainian labels)</summary>

![User profile and metadata use-case diagram](docs/images/use-case-profile.png)

*Caption*: Rating and reviewing after completion, connecting/disconnecting an ETH wallet via MetaMask, AI bio generation, editing profile metadata and avatar, and viewing public profiles.

*Code differences*: AI bio generation, text reviews, avatar upload/deletion, birth date/contacts editing, and skills/specialization/language/portfolio fields are not implemented—profiles expose `bio`, `location`, `industry`, and `ethAddress`, ratings are 1–5 stars only, and avatars render the username's first initial. Only the client rates, after completion. Wallet connection requests `eth_requestAccounts` without a signature prompt, and public profile pages do not display `ethAddress`.

</details>

<details>
<summary>Two-factor authentication / 2FA and TOTP (Ukrainian labels)</summary>

![Two-factor authentication use-case diagram](docs/images/use-case-2fa.png)

*Caption*: Email confirmation, enabling/disabling email-based login 2FA, enabling TOTP via QR code and code verification, and disabling TOTP after identity verification.

*Code differences*: matches the implemented `trustlance-auth` MFA flows; toggling login MFA, initializing TOTP, and disabling TOTP require an elevated `ROOT` session token (obtained in the UI via an email verification modal).

</details>

<details>
<summary>AI subsystem: generation, pre-moderation, and support chatbot (Ukrainian labels)</summary>

![AI subsystem use-case diagram](docs/images/use-case-ai.png)

*Caption*: Manual vs. AI-generated order descriptions, LLM pre-moderation (`APPROVED`/`REJECTED`) before publishing, and a support chatbot with RAG and order/profile context.

*Code differences*: only the support chatbot exists (`AssistantModal` calling Groq directly from the browser with the current page's visible text). Order description generation, LLM pre-moderation, and knowledge-base RAG are not implemented.

</details>

## Requirements

- Docker and Docker Compose, plus `make` (for `trustlance-api-gateway` helper targets).
- Node.js 22 (matches the service `Dockerfile` base images `node:22-alpine`).
- `pnpm` (`11.0.9` in `packageManager` for `trustlance-contracts`, `trustlance-main`, `trustlance-frontend`) and `npm` (for `trustlance-auth`, which has no lockfile).
- OpenSSL (to generate RS256 key pairs for `trustlance-auth`).
- MetaMask browser extension (for signing and escrow transactions).
- Optional external credentials: SMTP account (for email verification, MFA codes, password reset) and a Groq API key (for the AI chat widget).

## Quick Start

> These commands were derived from the codebase and were not executed while writing this README.

1. **Clone and create the shared Docker network** (required by all three Compose stacks):

```bash
git clone https://github.com/AntonIO-OI/trustlance.git
cd trustlance
docker network create trustlance-network
```

2. **Start `trustlance-main` (MongoDB + NestJS API/gRPC/WebSocket)**:

`trustlance-main/docker-compose.yml` runs `pnpm start:dev` (`NODE_ENV=development`), which loads `.env.development` with `override: true` over `.env` and listens on port `3501` and gRPC `50051`. The committed `.env.development` already points at the Compose MongoDB, so no changes are needed.

```bash
cd trustlance-main
docker compose up -d --build
```

3. **Configure keys, environment, migrations, and start `trustlance-auth`**:

`trustlance-auth` requires three RS256 key pairs in `trustlance-auth/keys/` (gitignored) and expects `NETWORK_EXTERNAL=true` so Compose joins the shared `trustlance-network` instead of creating an isolated network. Copy `.env.example` to `.env`, set `PORT=3500` (`.env.example` defaults to `5000`, while KrakenD routes to `http://auth-service:3500`), `GRPC_SERVER_URL=main-service:50051`, `API_GATEWAY_TOKEN_REVOKE_URL=http://jwt-revoker:8080/add`, `HOST=0.0.0.0` (the example value `127.0.0.1` makes the container unreachable), `OTLP_COLLECTOR_URL=http://jaeger:4318/v1/traces`, and your SMTP/frontend URL values.

```bash
cd ../trustlance-auth
mkdir -p keys
for name in access refresh api; do
  openssl genrsa -out "keys/rsa-${name}.key" 2048
  openssl rsa -in "keys/rsa-${name}.key" -pubout -out "keys/rsa-${name}.key.pub"
done
cp .env.example .env
# Edit .env as noted above, then start the stack:
NETWORK_EXTERNAL=true docker compose up -d --build
# Enable uuid-ossp and apply the initial PostgreSQL migration (synchronize is false):
docker compose exec db psql -U postgres -d postgres -c 'CREATE EXTENSION IF NOT EXISTS "uuid-ossp";'
docker compose exec auth-service npm run migration:run
```

4. **Build KrakenD plugins and start `trustlance-api-gateway`**:

Plugin `.so` binaries are gitignored (`*.so`) and must be compiled before starting KrakenD. `config/krakend/krakend.json` is tracked in git; recompile it after editing templates or `settings/dev/*.json`.

```bash
cd ../trustlance-api-gateway
make build-plugins
make compile-flexible-config
make start
```

Services exposed by the gateway stack: KrakenD `http://localhost:8080`, `jwt-revoker` `http://localhost:9000`, Grafana `http://localhost:3000`, Prometheus `http://localhost:9090`, Jaeger UI `http://localhost:16686`.

*Known routing gap*: `trustlance-frontend` fetches `GET /v1/chat/ws-token` through KrakenD to authenticate real-time WebSocket chat, but `ws-token` is missing from `trustlance-api-gateway/config/krakend/settings/dev/chat_endpoints.json` and `krakend.json` (which still define the legacy `/v1/chat/stream` route). Add `{"path": "ws-token", "method": "GET", "auth": true}` to `chat_endpoints.json` and run `make compile-flexible-config` to enable live WebSocket push; HTTP chat send/history endpoints work without it.

5. **Deploy `TaskEscrow` locally (`trustlance-contracts`)**:

`pnpm deploy:local` runs `hardhat run scripts/deploy.ts --network hardhat`, which uses an ephemeral in-memory EDR network (`chainId: 31337`) that exits immediately—a browser wallet cannot reach it. To interact from MetaMask, start a persistent local RPC node in a separate terminal and deploy to `http://127.0.0.1:8545` (adding a `localhost` HTTP network in `hardhat.config.ts` if needed):

```bash
cd ../trustlance-contracts
pnpm install
pnpm build
# Terminal A (keep running; connect MetaMask to http://127.0.0.1:8545, chain ID 31337):
pnpm exec hardhat node
# Terminal B (deploy against the running node and copy the printed contract address):
pnpm exec hardhat run scripts/deploy.ts --network localhost
```

6. **Start `trustlance-frontend`**:

```bash
cd ../trustlance-frontend
cp .env.example .env.local
# Set NEXT_PUBLIC_CONTRACT_ADDRESS to the deployed TaskEscrow address (and optionally NEXT_PUBLIC_GROQ_API_KEY)
pnpm install
pnpm dev
```

Open `http://localhost:3002`. Always run the frontend on port `3002` in dev: KrakenD CORS and `krakend-captcha` hardcode `http://localhost:3002`, and `pnpm start` defaults to port `3000`, which conflicts with Grafana (`3000:3000`) in `trustlance-api-gateway/docker-compose.yml`.

**Security notes**:
- `NEXT_PUBLIC_GROQ_API_KEY` is bundled into client-side JavaScript and visible to anyone using the browser app.
- Compose files contain hardcoded development credentials: PostgreSQL `postgres`/`postgres`, MongoDB `mongoadmin`/`mongoadmin`, and Grafana `trustlance`/`trustlance`.
- Local inter-service traffic runs over plain HTTP (`disable_jwk_security: true` in KrakenD).

## Configuration

### `trustlance-frontend` (`.env.local`)

| Name | Meaning | Default | Required |
| --- | --- | --- | --- |
| `NEXT_PUBLIC_API_BASE_URL` | KrakenD gateway base URL | `http://localhost:8080` | No |
| `NEXT_PUBLIC_MAIN_WS_URL` | Direct WebSocket URL for `trustlance-main` chat | `ws://localhost:3501/chat-ws` | No |
| `NEXT_PUBLIC_GROQ_API_KEY` | Groq API key used in browser AI chat (publicly exposed) | none | Only for AI chat |
| `NEXT_PUBLIC_CONTRACT_ADDRESS` | Deployed `TaskEscrow` address (`0x...`) | none | Only for escrow |

### `trustlance-auth` (`.env`, overridden by `.env.<NODE_ENV>.local` in `development`/`test`)

Strict `class-validator` checks run only when `NODE_ENV=production`. Also requires 6 PEM files in `trustlance-auth/keys/` (`rsa-access`, `rsa-refresh`, `rsa-api` `.key` and `.key.pub`).

| Name | Meaning | Default | Required |
| --- | --- | --- | --- |
| `NODE_ENV` | Runtime environment (`development`, `test`, `production`, `ci`) | `production` (Compose: `ci`) | No |
| `PORT` / `HOST` | HTTP listen port and bind interface | `3000` (Compose: `3500`, `.env.example`: `5000`) / `0.0.0.0` (`.env.example`: `127.0.0.1`) | No |
| `DATABASE_URL` | PostgreSQL connection URL | `""` (Compose sets `db:5432`) | Yes |
| `REDIS_URL` | Redis connection URL | `""` (Compose sets `redis:6379`) | Yes |
| `GRPC_SERVER_URL` | `trustlance-main` gRPC address | `""` (`.env.example`: `0.0.0.0:50051`) | Yes |
| `API_GATEWAY_TOKEN_REVOKE_URL` | `jwt-revoker` `/add` endpoint URL | `""` (`.env.example`: `http://localhost:9000/add`) | Yes |
| `OTLP_COLLECTOR_URL` | OpenTelemetry OTLP HTTP trace endpoint | `""` (`.env.example`: `http://localhost:4317`) | In `production` |
| `EMAIL_HOST`, `EMAIL_PORT`, `EMAIL_FROM`, `EMAIL_USER`, `EMAIL_PASSWORD` | SMTP transport settings | `""`, `587`, `""`, `""`, `""` | Yes (for email) |
| `CONFIRM_EMAIL_FRONTEND_URL`, `RESET_PASSWORD_FRONTEND_URL` | Link templates with `:userId` and `:otp` / `:token` | `""` | Yes (for email) |
| `BCRYPT_SALT_ROUNDS`, `TOTP_SECRET_SIZE`, `API_TOKENS_LIMIT_PER_USER` | Bcrypt cost, TOTP secret size (bytes), API token limit | `10`, `20`, `5` | No |
| `JWT_ACCESS_TTL`, `JWT_REFRESH_TTL`, `TOTP_INIT_TTL`, `API_TOKENS_JTI_CACHE_TTL` | Token and JTI cache TTLs (seconds) | `900`, `604800`, `900`, `3600` | No |
| `EMAIL_CONFIRMATION_CODE_TTL`, `EMAIL_MFA_CODE_TTL`, `EMAIL_RESET_PASSWORD_LINK_TTL`, `EMAIL_TIME_TO_VERIFY_COOKIE` | Email OTP/reset/cookie TTLs in seconds (`EMAIL_MFA_CODE_TTL` is omitted from `.env.example`; `.env.example` sets reset TTL to `43200`) | `43200`, `1800`, `21600`, `300` | No |

Compose-only variables in `trustlance-auth/docker-compose.yml`: `APP_PORT` (default `3500`), `NETWORK_EXTERNAL` (default `false`), and `NODE_END` (typo for `NODE_ENV`, default `ci`).

### `trustlance-main` (`.env`, overridden by `.env.<NODE_ENV>` in `development`/`test`)

Validated at startup via `class-validator`.

| Name | Meaning | Default | Required |
| --- | --- | --- | --- |
| `NODE_ENV` | Runtime environment (`development`, `test`, `production`) | `production` (`start:dev`: `development`) | No |
| `PORT` / `IP` | HTTP + `/chat-ws` listen port and bind address | `3000` (`.env.example`: `3001`, Compose: `3501`) / `0.0.0.0` (`.env.example`: `127.0.0.1`) | No |
| `GRPC_URL` | gRPC server bind address (`users.UserGrpcService`) | `""` (`.env.example`: `127.0.0.1:50051`) | Yes |
| `MONGODB_URL` | MongoDB URI (falls back to in-memory `MongoMemoryReplSet` if unset) | none | No |
| `OTLP_COLLECTOR_URL` | OpenTelemetry OTLP gRPC collector URL | `""` (`.env.example`: `http://localhost:4318/v1/traces`) | Yes |

### `trustlance-contracts` (`.env`)

| Name | Meaning | Default | Required |
| --- | --- | --- | --- |
| `FEE_RECIPIENT` | Initial `feeRecipient` passed to `TaskEscrow` constructor in `scripts/deploy.ts` | Deployer address | No |

### `trustlance-api-gateway`

Configured through files rather than `.env`: `config/krakend/settings/dev/env.json` and `config/krakend/krakend.tmpl` (compiled into `config/krakend/krakend.json`), `config/prometheus/prometheus.yml`, `config/grafana/datasources/all.yml`, and `docker-compose.yml` (`GF_SECURITY_ADMIN_USER`, `GF_SECURITY_ADMIN_PASSWORD`, `GF_AUT_ANONYMOUS_ENABLED` [sic]). `jwt-revoker` accepts CLI flags `-server` (default `krakend:1234`, Dockerfile entrypoint sets `krakend_ce:1234`), `-key` (default `jti`), and `-port` (default `8080`).

## Development

| Service | Test Commands | Lint / Format / Build |
| --- | --- | --- |
| `trustlance-frontend` | None configured | `pnpm lint`, `pnpm build` |
| `trustlance-auth` | `npm test`, `npm run test:cov`, `npm run test:e2e` (uses `docker-compose.e2e.yml`) | `npm run lint`, `npm run format`, `npm run build` |
| `trustlance-main` | `pnpm test`, `pnpm test:cov`, `pnpm test:e2e` (uses `mongodb-memory-server`; needs the variables below) | `pnpm lint`, `pnpm format`, `pnpm build` |
| `trustlance-contracts` | `pnpm test` (`hardhat test`; no test files in repo yet) | `pnpm build` (`hardhat build`) |
| `trustlance-api-gateway` | None configured | `make build-plugins`, `make compile-flexible-config` |

The committed `trustlance-main/.env.test` is empty, so set the two required variables before `pnpm test:e2e`:

```bash
GRPC_URL=127.0.0.1:50061 OTLP_COLLECTOR_URL=http://127.0.0.1:4317 pnpm test:e2e
```

## Repository Structure

```text
trustlance/
├── docs/images/                 # C4, deployment, database, and Ukrainian use-case diagrams
├── trustlance-api-gateway/      # KrakenD templates/settings, Go plugins, jwt-revoker, Prometheus/Grafana/Jaeger
├── trustlance-auth/             # NestJS auth & 2FA service (PostgreSQL, Redis, TypeORM, gRPC client)
├── trustlance-contracts/        # Solidity TaskEscrow contract and Hardhat 3 deployment script
├── trustlance-frontend/         # Next.js 15 web app (MetaMask/ethers, Groq AI chat, Tailwind UI)
└── trustlance-main/             # NestJS marketplace service (MongoDB, gRPC server, /chat-ws WebSocket)
```
