# AnyList ↔ Skylight Sync Server

> **Claude Code context file.** Place this at the root of the project repo as `CLAUDE.md`.
> Claude Code reads this automatically as project-level instructions.

---

## Project Goal

A self-hosted Node.js/TypeScript service that runs on the home network (Kubernetes on Synology NAS) and keeps **AnyList shopping lists ↔ Skylight grocery lists** in sync.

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
- **Containerization:** Docker → deployed to Kubernetes on Synology NAS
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
│   │   └── types.ts          # Normalized types
│   ├── skylight/
│   │   ├── client.ts         # Auth + HTTP client (fetch-based)
│   │   ├── endpoints/
│   │   │   └── lists.ts      # Shopping list CRUD
│   │   └── types.ts          # Skylight API response types
│   ├── sync/
│   │   ├── lists.ts          # Shopping list sync logic
│   │   ├── reconcile.ts      # Startup list alignment (AnyList wins)
│   │   └── state.ts          # SQLite state store for diffing
│   └── utils/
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
SKYLIGHT_FRAME_ID=abc123          # Household identifier — see "Finding Your Frame ID" below

# Sync config
LIST_SYNC_PAIRS=Grocery List=Grocery List   # Comma-separated: AnyList Name=Skylight Name
SYNC_INTERVAL_MS=60000                      # How often to poll Skylight (default: 60s, min 10s)
TIMEZONE=America/Chicago

# Optional
LOG_LEVEL=info                    # debug | info | warn | error
STATE_DB_PATH=/data/sync-state.db # SQLite file path (mount as volume in k8s)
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

---

## Skylight API

**Status:** Unofficial / reverse-engineered from `@eaglebyte/skylight-mcp` package source
**Base URL:** `https://app.ourskylight.com`
**⚠️ Warning:** No official API. May break if Skylight updates their backend without notice.

### Authentication (2-step)

**Step 1 — Login:**
```
POST https://app.ourskylight.com/api/sessions
Content-Type: application/json

{ "email": "...", "password": "..." }
```

**Response:**
```json
{
  "data": {
    "id": "userId",
    "attributes": {
      "email": "...",
      "token": "abc123token",
      "subscription_status": "plus"
    }
  }
}
```

**Step 2 — All subsequent requests:**
```
Authorization: Basic base64(userId + ":" + token)
Accept: application/json
```

Token is stable — cache it and re-login only on 401.

### Finding Your Frame ID

The `frameId` is your household identifier. One-time setup:

1. Install [Proxyman](https://proxyman.io/) or [mitmproxy](https://mitmproxy.org/) on your Mac/PC
2. Configure your phone to route traffic through it
3. Open the Skylight app and navigate around
4. Look for requests to `app.ourskylight.com/api/frames/{frameId}/...`
5. Copy that `frameId` value — it won't change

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
| Get list + items | GET | `/api/frames/{frameId}/lists/{listId}` |
| Create list | POST | `/api/frames/{frameId}/lists` |
| Update list | PUT | `/api/frames/{frameId}/lists/{listId}` |
| Delete list | DELETE | `/api/frames/{frameId}/lists/{listId}` |
| Add item | POST | `/api/frames/{frameId}/lists/{listId}/list_items` |
| Update item | PUT | `/api/frames/{frameId}/lists/{listId}/list_items/{itemId}` |
| Delete item | DELETE | `/api/frames/{frameId}/lists/{listId}/list_items/{itemId}` |

**List kinds:** `"shopping"` or `"to_do"`

**Create/Update list body (JSON:API):**
```json
{
  "data": {
    "type": "list",
    "attributes": {
      "label": "Grocery List",
      "kind": "shopping",
      "color": null
    }
  }
}
```

**Create item body:** Note — the live client uses flat (non-JSON:API) bodies for item create/update.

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

On startup reconcile: unmatched Skylight-only items are deleted; items are matched by label when possible to avoid duplicates.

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
  last_write_source TEXT         -- 'anylist' | 'skylight'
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

See `src/skylight/client.ts` for login, Basic auth, 401 re-login, and retry behavior.

---

## Docker / Kubernetes

### Dockerfile

Multi-stage `node:20-alpine` build; runtime runs as non-root; SQLite on `/data`.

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
            claimName: sync-data-pvc
```

SQLite DB file should live on a PVC mounted at `/data` so state survives pod restarts. Only one replica — dual instances will conflict.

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

# Build Docker image
docker build -t anylist-skylight-sync .
```

---

## References

- AnyList npm package: https://github.com/codetheweb/anylist
- AnyList API docs: https://codetheweb.github.io/anylist/
- Skylight MCP source (inspected): https://github.com/TheEagleByte/skylight-mcp
- Skylight base URL: `https://app.ourskylight.com`
- JSON:API spec: https://jsonapi.org/
