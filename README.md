# Offload

A fast, self-hosted task manager built around the **Eisenhower Matrix**. Capture ideas in your Inbox, organize tasks into Projects with Tags, and prioritize what matters.

Built with **Next.js 15 (PWA)**, **Fastify**, **Prisma**, **PostgreSQL**, and **Caddy** (automatic HTTPS).

---

## Features

- 📥 **Inbox & Projects** — quick task capture, custom projects, and color-coded tags.
- 🎯 **Eisenhower Matrix** — 4-quadrant prioritization (*Do First, Schedule, Delegate, Eliminate*) with drag-and-drop.
- ⚡ **Priority & Date Sorting** — sort tasks by priority (P1–P4) or date added.
- 📱 **Progressive Web App (PWA)** — install on desktop or mobile with offline capabilities.
- 🔒 **Self-Hosted & Secure** — automatic SSL/TLS via Caddy, JWT + HTTP-only cookie sessions, isolated internal Docker network.

---

## Quick Start (Production)

### Prerequisites
- Linux server with **Docker** & **Docker Compose**
- A domain name pointing to your server IP (ports 80 and 443 open)

### 1. Clone repository
```bash
git clone https://github.com/nordcorp/offload.git
cd offload
```

### 2. Configure environment
```bash
cp .env.production.example .env.production
```

Edit `.env.production` and set your domain and secrets:
```ini
APP_DOMAIN=tasks.yourdomain.com
IMAGE_TAG=latest

POSTGRES_USER=offload
POSTGRES_PASSWORD=generate-a-strong-password
POSTGRES_DB=offload
DATABASE_URL=postgresql://offload:generate-a-strong-password@postgres:5432/offload

JWT_SECRET=generate-at-least-32-random-characters
COOKIE_SECRET=generate-at-least-32-random-characters
COOKIE_SECURE=true
```

> **Tip:** Generate random secrets with:
> ```bash
> openssl rand -base64 32
> ```

### 3. Start application
```bash
docker compose --env-file .env.production up -d
```

Database migrations run automatically before the API starts. Caddy provisions and renews SSL certificates automatically.

Open `https://tasks.yourdomain.com` in your browser.

---

## Updating

To update to the latest release:

```bash
git pull
docker compose --env-file .env.production pull
docker compose --env-file .env.production up -d
```

---

## Reverse Proxy Trust

The API rate limiter keys requests by client IP, so it must know which
forwarding headers it may trust.

**Shipped topology: Caddy → Next.js → API.** Caddy is the only public ingress
and replaces client-supplied `X-Forwarded-For` with the real client IP; the
Next.js rewrite forwards that single sanitized entry to the API. The API
container is not published to the host and is reachable only from the web
container on the isolated `backend` Docker network.

The API defaults to **trusting no proxy headers**: the rate-limit identity is
the direct peer address. That is correct for the supported local development
path (API reached directly on `localhost:3001`) and for any deployment that
exposes the API without a proxy.

Trust is opt-in and explicit via `TRUST_PROXY` on the API service:

| Value | Behavior |
|---|---|
| unset / `false` (default) | Ignore `X-Forwarded-For`; identity = direct peer |
| `uniquelocal` (Compose default) | Trust the built-in private-range alias (Docker pool, host LAN, VPN ranges) as proxy hop(s); identity = the client IP Caddy recorded. Assumes only configured internal ingress can reach the API |
| comma-separated IP/CIDR list (e.g. `10.0.0.5`, `172.16.0.0/12`) | Trust exactly those proxy addresses/ranges — use for custom network topologies |
| `true` | Trust every hop — **only** safe when nothing but your own proxy chain can reach the API and the ingress rewrites `X-Forwarded-For` |

Numeric hop counts are rejected at startup: Fastify 5 fails closed on them,
which would silently disable proxy trust.

---

## Local Testing (without domain)

To run a quick instance locally on `http://localhost`:

1. Copy config:
   ```bash
   cp .env.production.example .env.production
   ```
2. Set in `.env.production`:
   ```ini
   APP_DOMAIN=localhost
   CORS_ORIGIN=http://localhost
   COOKIE_SECURE=false
   JWT_SECRET=<output of: openssl rand -base64 32>
   COOKIE_SECRET=<output of: openssl rand -base64 32>
   ```
   The API refuses to start in production with a placeholder or missing
   `JWT_SECRET`, or one shorter than 32 characters — generate real values.
3. Start stack:
   ```bash
   docker compose --env-file .env.production up -d
   ```
4. Open `http://localhost` in your browser.

---

## Useful Commands

```bash
# View live logs
docker compose --env-file .env.production logs -f

# Check container status
docker compose --env-file .env.production ps

# Stop all services
docker compose --env-file .env.production down

# Backup database
docker compose --env-file .env.production exec -T postgres pg_dump -U offload offload > backup.sql
```

---

## Development

Requirements: **Node.js 22.13+**, **pnpm**, and **Docker**.

```bash
# 1. Install dependencies
pnpm install

# 2. Configure API environment
cp .env.example apps/api/.env

# 3. Start development PostgreSQL
docker compose -f docker-compose.dev.yml up -d

# 4. Run database migrations
pnpm db:migrate

# 5. Start dev servers
pnpm dev
```

- Web app: `http://localhost:3000`
- API server: `http://localhost:3001`

### Running tests
```bash
pnpm test
pnpm build
```
