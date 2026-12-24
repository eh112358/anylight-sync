# AnyList ↔ Skylight Sync Server

> **Claude Code context file.** Place this at the root of the project repo as `CLAUDE.md`.
> Claude Code reads this automatically as project-level instructions.

---

## Project Goal

A self-hosted Node.js/TypeScript service that runs on the home network and keeps **AnyList shopping lists ↔ Skylight grocery lists** in sync.

**Confirmed scope:**
- Shopping list sync only
- Meal planning sync is out of scope
- **AnyList wins** (source of truth)
- Timezone: `America/Chicago`

---

## Tech Stack

- **Runtime:** Node.js (LTS)
- **Language:** TypeScript (strict mode)
- **Package manager:** npm
- **Containerization:** Docker Compose (QNAP NAS) or Kubernetes
- **AnyList client:** [`anylist`](https://github.com/codetheweb/anylist) npm package (unofficial, reverse-engineered)
- **Skylight client:** Custom HTTP client built from reverse-engineered API (no official SDK for the calendar product)
- **State/diffing:** SQLite via `better-sqlite3` (lightweight, no external DB needed)

---

## Project Structure

```
anylight-sync/
├── CLAUDE.md
├── README.md
├── Dockerfile
├── docker-compose.yml
├── k8s/
│   └── deployment.yaml
├── src/
│   ├── index.ts              # Entry point, starts sync loops
│   ├── config.ts             # Env var loading + validation
│   ├── anylist/
│   │   ├── client.ts         # Wrapper around 'anylist' npm package
│   │   ├── token.ts          # Account id from AnyList access token
│   │   └── types.ts          # Normalized types
│   ├── skylight/
│   │   ├── auth.ts           # OAuth login + refresh token cache
│   │   ├── client.ts         # HTTP client (Bearer + API version)
│   │   ├── frames.ts         # Frame listing / selection
│   │   ├── json.ts
│   │   ├── endpoints/
│   │   │   └── lists.ts      # Shopping list CRUD
│   │   └── types.ts          # Skylight API response types
│   ├── scripts/
│   │   └── list-frames.ts    # npm run list-frames
│   ├── sync/
│   │   ├── lists.ts          # Shopping list sync logic
│   │   ├── reconcile.ts      # Startup list alignment (AnyList wins)
│   │   └── state.ts          # SQLite state store for diffing
│   └── utils/
│       ├── dotenv.ts
│       ├── logger.ts
│       └── retry.ts
├── package.json
└── tsconfig.json
```

---

## Environment Variables

```env
# AnyList credentials
ANYLIST_EMAIL=your@email.com
ANYLIST_PASSWORD=yourpassword

# Skylight credentials
SKYLIGHT_EMAIL=your@email.com
SKYLIGHT_PASSWORD=yourpassword
SKYLIGHT_FRAME_ID=            # Optional when the account has one frame
# SKYLIGHT_REFRESH_TOKEN=     # Optional; rotated and stored on the data volume
# SKYLIGHT_LOGIN_CODE=        # Optional 6-digit code from a login email; consumed once

# Sync config
LIST_SYNC_PAIRS=Grocery List=Grocery List   # Comma-separated: AnyList Name=Skylight Name
SYNC_INTERVAL_MS=60000                      # How often to poll Skylight (default: 60s, min 10s)
TIMEZONE=America/Chicago          # Validated and logged at startup; list sync does not use it for dates
# TZ=America/Chicago              # Container clock; Compose sets this from TIMEZONE

# Optional
LOG_LEVEL=info                    # debug | info | warn | error
STATE_DB_PATH=/data/sync-state.db # SQLite file path (mount as volume). AnyList writes anylist-credentials beside it.
```

---

## AnyList API

**Package:** `npm install anylist`
**Source:** https://github.com/codetheweb/anylist
**Auth:** Email + password (stored as env vars)

### Key Capabilities

```typescript
import AnyList from 'anylist';

const any = new AnyList({ email, password });
await any.login();
await any.getLists();

// Real-time updates via WebSocket (no polling needed on AnyList side)
any.on('lists-update', (lists) => {
  // fires whenever any list changes
});

// Force a fresh fetch — the package caches lists in memory.
// Call getLists(true) at the start of every poll / reconcile.
await any.getLists(true);

// List operations
const list = any.getListByName('Grocery List');
const item = any.createItem({ name: 'Milk', quantity: '1 gallon' });
await list.addItem(item);
item.checked = true;
await item.save();
await list.removeItem(item);

// Always call teardown before exit
any.teardown();
```

### AnyList Item Fields (relevant ones)

```typescript
{
  id: string;
  name: string;           // item label
  quantity: string;       // e.g., "2 lbs", "1 gallon"
  checked: boolean;       // completion status
  categoryMatchId?: string;
  note?: string;
}
```

`anylist` 0.8.6 leaves `uid` unset. The client copies the account id from the access token's `sub` claim before loading lists so writes persist.

---

## Skylight API

**Status:** Unofficial / reverse-engineered
**Base URL:** `https://app.ourskylight.com`
**⚠️ Warning:** No official API. May break if Skylight updates their backend without notice.

### Authentication

`POST /api/sessions` with Basic auth is no longer accepted. As of December 2026 it returns 401: "This version of Skylight is no longer supported."

Sign in the way the current app does:

1. `GET /auth/session/new` and read the form `authenticity_token` (keep the session cookie).
2. `POST /auth/session` with the email, password, and token.
3. `GET /oauth/authorize` with PKCE (`client_id=skylight-mobile`, S256 `code_challenge`).
4. `POST /oauth/token` with the authorization code and `code_verifier`.

API calls then use `Authorization: Bearer <access_token>` and `Skylight-Api-Version: 2026-05-01`. Refresh tokens rotate. `GET /api/frames` lists frame ids after login.

Skylight may email a 6-digit code instead of finishing step 2. The service waits for that code in `/data/skylight-login-code`.

### Finding Your Frame ID

After login, `GET /api/frames` returns every frame. `npm run list-frames` prints them, and the service logs them at startup. If the account has one frame, `SKYLIGHT_FRAME_ID` can be left blank.

### Response Format (JSON:API)

All responses follow the [JSON:API](https://jsonapi.org/) spec:
```json
{
  "data": [...],
  "included": [...],
  "meta": { ... }
}
```

---

## Skylight API Endpoints (shopping lists)

All endpoints are relative to `https://app.ourskylight.com` and require `{frameId}` substitution.

| Operation | Method | Path |
|---|---|---|
| Get all lists | GET | `/api/frames/{frameId}/lists` |
| Get list items | GET | `/api/frames/{frameId}/lists/{listId}/list_items` |
| Create list | POST | `/api/frames/{frameId}/lists` |
| Update list | PUT | `/api/frames/{frameId}/lists/{listId}` |
| Delete list | DELETE | `/api/frames/{frameId}/lists/{listId}` |
| Add item | POST | `/api/frames/{frameId}/lists/{listId}/list_items` |
| Update item | PATCH | `/api/frames/{frameId}/lists/{listId}/list_items/{itemId}` |
| Delete item | DELETE | `/api/frames/{frameId}/lists/{listId}/list_items/{itemId}` |

**List kinds:** `"shopping"` or `"to_do"`

The live client uses flat (non-JSON:API) bodies for item create/update.

**Item `status` values:** `"pending"` | `"completed"`

**List response includes:**
- `attributes.label` — list name
- `attributes.kind` — `"shopping"` or `"to_do"`
- `attributes.default_grocery_list` — boolean, marks the primary grocery list
- `relationships.list_items.data` — array of item ID references (not full items)

**Item fields:**
- `attributes.label` — item name
- `attributes.status` — `"pending"` | `"completed"`
- `attributes.section` — category string (e.g., `"Dairy"`, `"Produce"`) or null

---

## Sync Architecture

### Problem: Asymmetric Update Models

| Platform | Update model |
|---|---|
| AnyList | WebSocket push (real-time) + HTTP; package caches lists in memory |
| Skylight | Poll-only (no webhooks) |

### Solution: Hybrid Approach

```
┌─────────────────────────────────────────────────────┐
│                   Sync Service                      │
│                                                     │
│  AnyList WebSocket ──► onChange → immediate poll    │
│                              │                      │
│                              ▼                      │
│                     refreshLists()                  │
│                     Diff against SQLite             │
│                              │                      │
│                              ▼                      │
│                     Push to Skylight                │
│                                                     │
│  Skylight poll (60s) ──► fetch state                │
│                              │                      │
│                              ▼                      │
│                     Diff against SQLite             │
│                              │                      │
│                              ▼                      │
│                     Push to AnyList                 │
└─────────────────────────────────────────────────────┘
```

**Critical:** Call `getLists(true)` / `refreshLists()` at the start of every poll. Reading the in-memory cache without refresh makes AnyList edits invisible until restart.

### Conflict Resolution Strategy

**Source of truth:** AnyList wins.

When a change is applied FROM AnyList TO Skylight, record the resulting state in SQLite with a `syncedAt` timestamp and `last_write_source = 'anylist'`. If a Skylight poll detects a "change" within 10 seconds of a write we just made, treat it as an echo and skip it (`ECHO_WINDOW_MS`).

On startup reconcile: items are matched by label when possible to avoid duplicates. Unmatched Skylight-only items are copied onto AnyList, matching live poll behavior. If AnyList deleted a previously paired item while the service was down, that delete wins and the leftover Skylight item is removed.

### State Store (SQLite schema)

```sql
-- Tracks the synced state of each item pairing
CREATE TABLE list_item_map (
  id INTEGER PRIMARY KEY,
  anylist_item_id TEXT NOT NULL,
  skylight_item_id TEXT NOT NULL,
  anylist_list_id TEXT NOT NULL,
  skylight_list_id TEXT NOT NULL,
  label TEXT NOT NULL,
  status TEXT NOT NULL,          -- 'pending' | 'completed'
  synced_at INTEGER NOT NULL,    -- Unix ms
  last_write_source TEXT NOT NULL -- 'anylist' | 'skylight'
);
```

---

## Sync Logic: Shopping Lists

### AnyList → Skylight

1. On poll (scheduled or WebSocket-triggered), `refreshLists()` then fetch the target list from AnyList by name
2. Diff current items against `list_item_map` SQLite state
3. For each **new** item: create on Skylight
4. For each **deleted** item: delete on Skylight
5. For each **updated** item (label or status changed): update on Skylight
6. Update SQLite state with `last_write_source = 'anylist'`

### Skylight → AnyList (polled every `SYNC_INTERVAL_MS`)

1. Fetch Skylight list items
2. Diff against SQLite state (skip echoes within 10s of our AnyList→Skylight writes)
3. For each new/deleted/updated item, apply the inverse operation on AnyList
4. Update SQLite state

### Item Mapping Notes

| AnyList field | Skylight field |
|---|---|
| `item.name` | `attributes.label` |
| `item.checked === true` | `attributes.status === "completed"` |
| `item.checked === false` | `attributes.status === "pending"` |
| `item.quantity` | Prepend to label: `"2 lbs Ground Beef"` (Skylight has no quantity field) |
| _(no equivalent)_ | `attributes.section` (grocery category) |

---

## Skylight Client Implementation Notes

See `src/skylight/auth.ts` and `src/skylight/client.ts` for OAuth login, Bearer requests, 401 refresh, and retry behavior. Do not use the old Basic-auth `POST /api/sessions` sample.

---

## Docker / Compose / Kubernetes

### Dockerfile

Multi-stage `node:20-alpine` build with `python3`/`make`/`g++` for `better-sqlite3`; runtime runs as non-root; SQLite, AnyList credentials, and Skylight tokens on `/data`.

### Docker Compose (QNAP NAS)

`docker-compose.yml` loads `.env`, mounts `sync-data` at `/data`, sets `TZ` and `TIMEZONE` from `.env` (default `America/Chicago`), and restarts unless stopped. `TIMEZONE` is validated and logged at startup. `TZ` sets the container clock. `k8s/deployment.yaml` sets both to `America/Chicago`.

### k8s Deployment sketch

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: anylist-skylight-sync
spec:
  replicas: 1
  template:
    spec:
      containers:
        - name: sync
          image: anylist-skylight-sync:latest
          envFrom:
            - secretRef:
                name: anylist-skylight-sync-secrets
          volumeMounts:
            - name: data
              mountPath: /data
      volumes:
        - name: data
          persistentVolumeClaim:
            claimName: anylist-skylight-sync-data
```

SQLite DB file should live on a volume mounted at `/data` so state survives restarts. Only one replica — dual instances will conflict.

---

## Known Limitations & Risks

1. **Both APIs are unofficial** — either could break without warning if the companies update their backends
2. **AnyList has no public API TOS** — use responsibly, avoid hammering with requests
3. **Skylight rate limiting** — unknown limits; use polite intervals (60s+) and back off on 429s
4. **Item quantity:** Skylight has no quantity field — encode it in the label (e.g., `"2 lbs Ground Beef"`) or drop it
5. **AnyList categories vs Skylight sections:** AnyList auto-categorizes items; Skylight uses freeform section strings. Mapping is approximate

---

## Development Workflow

```bash
# Install deps
npm install

# Dev mode with hot reload
npm run dev

# Build
npm run build

# Type check
npm run typecheck

# Run tests
npm test

# Print Skylight frame ids
npm run list-frames

# Build Docker image
docker build -t anylist-skylight-sync .
```

---

## References

- AnyList npm package: https://github.com/codetheweb/anylist
- AnyList API docs: https://codetheweb.github.io/anylist/
- Skylight base URL: `https://app.ourskylight.com`
- JSON:API spec: https://jsonapi.org/
