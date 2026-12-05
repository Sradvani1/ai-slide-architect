---
name: Phase 3 Explore Gallery
overview: Phase 3 adds a public `/explore` gallery backed by `GET /gallery` querying the existing `publicDecks` index, increments `remixCount` on first claim, deploys Firestore composite indexes, and adds per-deck SEO meta on share pages — without backfill, landing changes, or full-text search.
todos:
  - id: shared-gallery-types
    content: Add GalleryDeckItem, GalleryResponse, GallerySort to shared/types.ts
    status: pending
  - id: backend-list-gallery
    content: Implement listPublicDecks + incrementRemixCount in publicDeckService.ts; wire GET /gallery + galleryRateLimit in index.ts
    status: pending
  - id: claim-remix-count
    content: Call incrementRemixCount on first claim only in shareService.ts claimShareLink
    status: pending
  - id: firestore-indexes
    content: Add 8 composite indexes to firestore.indexes.json and deploy before functions
    status: pending
  - id: frontend-explore
    content: Extract apiBaseUrl util; build galleryService, usePageMeta, DeckCard, ExploreFilters, ExplorePage (URL sync); add /explore route in App.tsx
    status: pending
  - id: share-seo
    content: Add usePageMeta to SharePreview; add Browse public decks link to /explore
    status: pending
  - id: header-extend
    content: Extend Header.tsx with optional user prop for Dashboard vs Sign In
    status: pending
  - id: deploy-test
    content: Deploy indexes → functions → frontend; run manual test checklist
    status: pending
isProject: false
---

# Phase 3: Explore Gallery and Discovery — Detailed Implementation Plan

**Deliverable file:** [`.cursor/plans/phase_3_explore_gallery.plan.md`](.cursor/plans/phase_3_explore_gallery.plan.md)` (this document)

**Depends on:** Phase 2 deployed ([`a214a21`](functions/src/services/publicDeckService.ts) — `publicDecks` index, visibility toggle, enhanced `/share/preview`)

**Master plan reference:** [`.cursor/plans/slidesedu_charity_platform_a2fb7cbb.plan.md`](.cursor/plans/slidesedu_charity_platform_a2fb7cbb.plan.md) — Phase 3 section (lines ~199–225)

**Phase 2 boundary:** [`.cursor/plans/phase_2_public_sharing_38cac05c.plan.md`](.cursor/plans/phase_2_public_sharing_38cac05c.plan.md) — "Out of Scope (Phase 3+)"

---

## Sharpen Decisions (locked)

### Original open questions (Phase 3 planning)


| Question | Decision | Rationale |
| -------- | -------- | --------- |
| **`q` search implementation** | **Defer to v1.1 — no search UI, no `q` handler in Phase 3** | Firestore prefix search on title/topic requires new normalized fields (`titleLower`, `topicLower`) and multiplies composite indexes; conflicts with `sort` (range field must be first `orderBy`). Grade + subject + sort + pagination deliver core discovery. Document `q` as reserved in API notes for v1.1. |
| **`sort=popular` metric** | **`viewCount` descending** | Already incremented on every preview 200; meaningful before remix traffic. `remixCount` stays on cards for social proof but is not the sort key. |
| **Pagination cursor** | **Opaque base64url JSON: `{ sort: 'recent' \| 'popular', publishedAt?: number, viewCount?: number, token: string }`** | Stable tie-break via `token` (doc ID). Handler decodes cursor and calls `startAfter()` with the matching sort fields. Reject cursor if `sort` param differs (400). |
| **Rate limit for `GET /gallery`** | **New IP bucket `gallery` — same config as preview: 60 req/min/IP, `failOpen: true`** | Separate counter in `ipRateLimits` (`keyPrefix: 'gallery'`) so browsing does not exhaust preview budget. Reuse [`createIpRateLimiter`](functions/src/middleware/ipRateLimit.ts) factory. |
| **Empty gallery UX (pre-Phase 5 backfill)** | **Two copy variants + landing CTA** | **Global empty:** "No public decks yet. Be the first to publish!" **Filtered empty:** "No public {subject} decks yet" (or grade, or both). CTA: **"Create your deck"** → `/` (opens landing; logged-in users can navigate to Dashboard). Subtext: "Public decks appear here automatically when teachers finish creating." Do not promise ~99 legacy decks. |
| **SEO library** | **`document.title` + imperative meta injection via `usePageMeta` hook — no new dependency** | No `react-helmet-async` in [`package.json`](package.json). Small hook creates/updates `<meta name="description">` and `<link rel="canonical">`; cleanup on unmount. |
| **`remixCount` on idempotent re-claim** | **Increment only when `alreadyClaimed: false`** | Early return in [`claimShareLink`](functions/src/services/shareService.ts) (lines 207–211) must **not** bump count. Matches engagement semantics; parallel to `viewCount` on preview 200 only. |
| **Thumbnail fallback** | **CSS placeholder in `DeckCard` — no fetch, no default image asset** | Neutral surface + [`PptxIcon`](src/components/Dashboard.tsx) pattern + subject/grade badges. Optional `slideCount` label. Stale/missing thumbnails acceptable per Phase 2 staleness decision. |


### Sharpen pass (plan iteration — locked)


| Question | Decision | Rationale |
| -------- | -------- | --------- |
| **Gallery API field exposure** | **Omit `ownerId` and `projectId` from response** | Public catalog metadata only; prevents harvesting internal IDs. Keep `ownerDisplayName`, `token`, listing fields, counts. |
| **`limit` bounds** | **Default 24, min 1, max 50** | Matches 3-column grid × 8 rows; caps Firestore read cost. |
| **Invalid filter values** | **400 if `gradeLevel` or `subject` not in [`GRADE_LEVELS`](shared/constants.ts) / [`SUBJECTS`](shared/constants.ts)** | Fail fast; avoids silent empty results from typos. Empty string = no filter. |
| **`/explore` routing** | **Public route alongside `/share/:token` — outside auth gate in [`App.tsx`](src/App.tsx)** | Logged-in and logged-out users both access Explore. Do not redirect anonymous users away from `/explore`. |
| **`onSlideUpdated` trigger** | **Out of scope — accept stale thumbnails until project doc update** | Phase 2 locked staleness; only revisit if QA blocks ship. No trigger in this PR. |
| **Pagination UX** | **"Load more" button (cursor-based), not infinite scroll** | Simpler a11y and loading states; one `nextCursor` per response. |
| **Explore header** | **Minimal public header: logo → `/`, title "Explore", Sign in → landing auth pattern** | Reuse [`Header`](src/components/landing/Header.tsx) from landing with `onSignIn` modal or link to `/`. No Dashboard nav on Explore. |
| **Canonical domain** | **`https://www.slidesedu.org/share/{token}`** hardcoded | Matches master plan and [`Auth.tsx`](src/components/Auth.tsx) production URL convention. |


### Sharpen pass 2 (stress-test — locked)


| Question | Decision | Rationale |
| -------- | -------- | --------- |
| **URL-synced filters on `/explore`** | **Yes — `useSearchParams` for `gradeLevel`, `subject`, `sort`** | Discovery goal requires shareable filtered views (`/explore?subject=Science&sort=popular`). `useSearchParams` is ~15 lines, no router changes, back/forward works. Omit `cursor` from URL (session-only pagination). |
| **Logged-in Explore header** | **Show "Dashboard" link → `/` when `user` is set; "Sign in" when anonymous** | One conditional on existing [`Header`](src/components/landing/Header.tsx); no new nav component. Logged-in teachers need a path home without trapping them on a public page. |
| **Engagement stats on `DeckCard`** | **Show `viewCount` only when `> 0`; omit `remixCount` from cards in Phase 3** | Cards stay clean pre-traffic; API still returns both fields for future use. One `{viewCount > 0 && …}` guard — minimal markup. |
| **8 vs 4 Firestore indexes** | **Keep all 8 composites as planned** | Dual grade+subject filter matches Dashboard and master plan params. Restricting to one filter would save indexes but break expected UX; 8 is a one-time deploy cost. |
| **Static SEO on `/explore`** | **Yes — `usePageMeta` on mount with fixed copy** | Phase 3 SEO slice covers both discovery entry (`/explore`) and deck detail (`/share/:token`). One static hook call; no OG tags. |
| **`getApiBaseUrl` duplication** | **Extract to [`src/utils/apiBaseUrl.ts`](src/utils/apiBaseUrl.ts); import from share + gallery services** | Single source of truth for API URL logic (~15 lines moved); Phase 4 featured-deck fetch reuses it. Cleaner than a third copy. |


**Explore page meta (exact copy):**

- **title:** `Explore Public Slide Decks | SlidesEdu`
- **description:** `Browse free classroom slide decks by grade and subject. Remix and customize for your students.`
- **canonical:** `https://www.slidesedu.org/explore`

**URL param contract (frontend only):**

| Param | Values | Default |
| ----- | ------ | ------- |
| `gradeLevel` | `GRADE_LEVELS` value or omitted | omitted |
| `subject` | `SUBJECTS` value or omitted | omitted |
| `sort` | `recent` \| `popular` | `recent` |

Invalid URL values → reset to default (don't 400 the page; API validation stays server-side on fetch).

### Sharpen pass 3 (final — locked)


| Question | Decision | Rationale |
| -------- | -------- | --------- |
| **Header for logged-in Explore** | **Extend [`Header.tsx`](src/components/landing/Header.tsx) with optional `user?: User \| null`** | If `user` → render `<Link to="/">Dashboard</Link>`; else → existing Sign In button. One component, landing unchanged (passes no user). Avoids duplicate header markup in ExplorePage. |
| **SharePreview → Explore back-link** | **Yes — text link "Browse public decks" → `/explore` in sticky header area** | Closes discovery loop with one `<Link>`; no new component. Placed near CTAs, secondary styling (not a third button). |
| **Stale fetch on filter change** | **`fetchId` ref — increment before fetch; ignore response if id !== current** | Minimal race guard (~5 lines); no AbortController wiring. Filter/url change resets list and bumps id. |
| **`usePageMeta` cleanup** | **Capture `document.title` + existing meta description/canonical on first mount; restore on unmount** | No hardcoded fallback strings; works if `index.html` copy changes. Remove injected tags if they didn't exist before. |
| **Backend filter validation** | **Import `GRADE_LEVELS` + `SUBJECTS` from `@shared/constants` in `listPublicDecks` / route handler** | Single source of truth per shared-contracts skill; frontend and API stay in sync. |
| **`DeckCard` topic display** | **Title + one-line truncated `topic` subtitle (`line-clamp-1`)** | Titles alone are often generic ("Unit 3"); topic adds discovery signal at zero API cost. |

**Empty-state copy templates (exact):**

| Condition | Heading | Subtext |
| --------- | ------- | ------- |
| No filters | No public decks yet. | Public decks appear here automatically when teachers finish creating. |
| Subject only | No public {subject} decks yet. | Be the first to publish a {subject} deck. |
| Grade only | No public Grade {gradeLevel} decks yet. | Be the first to publish a Grade {gradeLevel} deck. |
| Both filters | No public Grade {gradeLevel} {subject} decks yet. | Try clearing filters or publish a matching deck. |

CTA on all empty states: **"Create your deck"** → `/`.

**`Header.tsx` contract change:**

```typescript
interface HeaderProps {
  onSignIn: () => void;
  user?: User | null;  // ExplorePage passes auth user; LandingPage omits
}
```

---

## Overview

Phase 3 turns the Phase 2 `publicDecks/{token}` index into a **browsable public catalog**. Anonymous visitors open `/explore`, filter by grade/subject, sort by recent or popular, and click cards to land on the existing `/share/{token}` preview. All listing reads go through **`GET /gallery`** (Admin SDK server-side) — the client never queries `users/*/projects`.

**North star:** Discovery without auth; remix still requires sign-in via existing claim flow.

**Pre-Phase 5 reality:** Gallery may be **empty or sparse** (~99 legacy completed decks are not indexed until backfill or owner update). Empty states must be intentional, not broken.

**Target behavior:** Zero AI cost for browse; bounded Firestore reads via pagination + IP rate limit.

---

## Architecture

```mermaid
flowchart TB
    subgraph public [Public - no auth]
        ExplorePage["/explore\nExplorePage"]
        SharePage["/share/token\nSharePreview"]
        ExplorePage --> GalleryAPI["GET /gallery"]
        SharePage --> PreviewAPI["GET /share/preview"]
    end

    subgraph server [Cloud Functions]
        GalleryAPI --> ListFn["listPublicDecks()\npublicDeckService"]
        ListFn --> PublicDecks[("publicDecks/{token}")]
        PreviewAPI --> ShareSvc["getSharePreview()"]
        ShareSvc --> IncrView["viewCount++"]
        ClaimAPI["POST /share/claim"] --> ClaimSvc["claimShareLink()"]
        ClaimSvc --> IncrRemix["remixCount++\nfirst claim only"]
    end

    subgraph ui [Explore UI]
        ExplorePage --> Filters["ExploreFilters\ngrade + subject + sort"]
        ExplorePage --> Cards["DeckCard grid"]
        Cards -->|"Link to /share/token"| SharePage
    end

    SharePage --> SEO["usePageMeta\ntitle + description + canonical"]
```

---

## API Contract: `GET /gallery`

**Auth:** none  
**Rate limit:** `galleryRateLimit` — 60 requests / minute / IP (`keyPrefix: 'gallery'`, `failOpen: true`)  
**Handler location:** [`functions/src/index.ts`](functions/src/index.ts)  
**Service:** new `listPublicDecks()` in [`functions/src/services/publicDeckService.ts`](functions/src/services/publicDeckService.ts)

### Query parameters

| Param | Type | Default | Validation |
| ----- | ---- | ------- | ---------- |
| `gradeLevel` | string | (none) | If present, must be in `GRADE_LEVELS` |
| `subject` | string | (none) | If present, must be in `SUBJECTS` |
| `sort` | `'recent' \| 'popular'` | `recent` | Invalid → 400 |
| `limit` | number | `24` | Clamped to 1–50 |
| `cursor` | string | (none) | Base64url JSON; invalid → 400 |
| `q` | — | — | **Not implemented Phase 3** — do not send; reserved v1.1 |

### Query logic

```
collection('publicDecks')
  .where('subject', '==', subject)      // if subject
  .where('gradeLevel', '==', gradeLevel) // if gradeLevel
  .orderBy(sort === 'popular' ? 'viewCount' : 'publishedAt', 'desc')
  .orderBy('token', 'desc')              // tie-break
  .limit(limit + 1)                      // +1 for hasMore
  .startAfter(...)                       // if cursor
```

Fetch `limit + 1`; if extra doc exists, pop it and set `nextCursor` from last returned item.

### 200 response

```typescript
interface GalleryDeckItem {
  token: string;
  title: string;
  topic: string;
  gradeLevel: string;
  subject: string;
  slideCount: number;
  thumbnailUrl?: string;
  ownerDisplayName: string;
  publishedAt: number;   // epoch ms
  viewCount: number;
  remixCount: number;
}

interface GalleryResponse {
  items: GalleryDeckItem[];
  nextCursor: string | null;
}
```

### Errors

| Condition | HTTP | Body |
| --------- | ---- | ---- |
| Invalid `sort`, `limit`, `cursor`, `gradeLevel`, or `subject` | 400 | `{ error: "<specific message>" }` |
| Rate limited | 429 | `{ error: "Too many requests" }` |
| Firestore / server error | 500 | `{ error: "Failed to load gallery" }` |

### Side effects

None — read-only endpoint.

---

## `remixCount` increment

In [`claimShareLink`](functions/src/services/shareService.ts), after successful first claim (`alreadyClaimed: false`):

```typescript
// publicDeckService.ts
export const incrementRemixCount = (token: string): void => {
  db.collection('publicDecks').doc(token)
    .update({ remixCount: FieldValue.increment(1) })
    .catch(err => console.warn('Failed to increment remixCount for', token, err));
};
```

Call **after** `copyProjectToUser` succeeds, fire-and-forget (same pattern as [`incrementViewCount`](functions/src/services/publicDeckService.ts)).

---

## Firestore Indexes

Update [`firestore.indexes.json`](firestore.indexes.json) (currently empty `[]`). Deploy **before** or **in parallel with** functions — indexes often need 5–30+ minutes to build.

All indexes on collection **`publicDecks`**, field paths match [`PublicDeckIndex`](shared/types.ts):

| # | Fields (in order) | Used when |
| - | ----------------- | --------- |
| 1 | `publishedAt` DESC, `token` DESC | `sort=recent`, no filters |
| 2 | `viewCount` DESC, `token` DESC | `sort=popular`, no filters |
| 3 | `subject` ASC, `publishedAt` DESC, `token` DESC | subject + recent |
| 4 | `subject` ASC, `viewCount` DESC, `token` DESC | subject + popular |
| 5 | `gradeLevel` ASC, `publishedAt` DESC, `token` DESC | grade + recent |
| 6 | `gradeLevel` ASC, `viewCount` DESC, `token` DESC | grade + popular |
| 7 | `subject` ASC, `gradeLevel` ASC, `publishedAt` DESC, `token` DESC | both filters + recent |
| 8 | `subject` ASC, `gradeLevel` ASC, `viewCount` DESC, `token` DESC | both filters + popular |

**Exact JSON entries (8 composites):**

```json
{
  "indexes": [
    { "collectionGroup": "publicDecks", "queryScope": "COLLECTION", "fields": [
      { "fieldPath": "publishedAt", "order": "DESCENDING" },
      { "fieldPath": "token", "order": "DESCENDING" }
    ]},
    { "collectionGroup": "publicDecks", "queryScope": "COLLECTION", "fields": [
      { "fieldPath": "viewCount", "order": "DESCENDING" },
      { "fieldPath": "token", "order": "DESCENDING" }
    ]},
    { "collectionGroup": "publicDecks", "queryScope": "COLLECTION", "fields": [
      { "fieldPath": "subject", "order": "ASCENDING" },
      { "fieldPath": "publishedAt", "order": "DESCENDING" },
      { "fieldPath": "token", "order": "DESCENDING" }
    ]},
    { "collectionGroup": "publicDecks", "queryScope": "COLLECTION", "fields": [
      { "fieldPath": "subject", "order": "ASCENDING" },
      { "fieldPath": "viewCount", "order": "DESCENDING" },
      { "fieldPath": "token", "order": "DESCENDING" }
    ]},
    { "collectionGroup": "publicDecks", "queryScope": "COLLECTION", "fields": [
      { "fieldPath": "gradeLevel", "order": "ASCENDING" },
      { "fieldPath": "publishedAt", "order": "DESCENDING" },
      { "fieldPath": "token", "order": "DESCENDING" }
    ]},
    { "collectionGroup": "publicDecks", "queryScope": "COLLECTION", "fields": [
      { "fieldPath": "gradeLevel", "order": "ASCENDING" },
      { "fieldPath": "viewCount", "order": "DESCENDING" },
      { "fieldPath": "token", "order": "DESCENDING" }
    ]},
    { "collectionGroup": "publicDecks", "queryScope": "COLLECTION", "fields": [
      { "fieldPath": "subject", "order": "ASCENDING" },
      { "fieldPath": "gradeLevel", "order": "ASCENDING" },
      { "fieldPath": "publishedAt", "order": "DESCENDING" },
      { "fieldPath": "token", "order": "DESCENDING" }
    ]},
    { "collectionGroup": "publicDecks", "queryScope": "COLLECTION", "fields": [
      { "fieldPath": "subject", "order": "ASCENDING" },
      { "fieldPath": "gradeLevel", "order": "ASCENDING" },
      { "fieldPath": "viewCount", "order": "DESCENDING" },
      { "fieldPath": "token", "order": "DESCENDING" }
    ]}
  ],
  "fieldOverrides": []
}
```

**No rules changes** — `publicDecks` read-only for clients already in [`firestore.rules`](firestore.rules).

---

## Shared Types (optional additions)

In [`shared/types.ts`](shared/types.ts), add API-facing types (keep separate from `PublicDeckIndex` to omit internal fields):

```typescript
export interface GalleryDeckItem { /* fields per API contract */ }
export interface GalleryResponse { items: GalleryDeckItem[]; nextCursor: string | null; }
export type GallerySort = 'recent' | 'popular';
```

Re-export via [`src/types.ts`](src/types.ts) if frontend imports from there.

---

## File-by-File Checklist (ordered)

### 1. Shared — [`shared/types.ts`](shared/types.ts)

- [ ] Add `GalleryDeckItem`, `GalleryResponse`, `GallerySort`

### 2. Backend — [`functions/src/services/publicDeckService.ts`](functions/src/services/publicDeckService.ts)

- [ ] `listPublicDecks(params)` — build query, map docs → `GalleryDeckItem`, encode/decode cursor
- [ ] Validate `gradeLevel` / `subject` against `GRADE_LEVELS` / `SUBJECTS` from `@shared/constants`
- [ ] `incrementRemixCount(token)` — fire-and-forget increment
- [ ] Helper: `mapIndexDocToGalleryItem(doc)` — convert Timestamp → epoch ms; omit ownerId/projectId

### 3. Backend — [`functions/src/services/shareService.ts`](functions/src/services/shareService.ts)

- [ ] Import `incrementRemixCount`
- [ ] After first claim path succeeds, call `incrementRemixCount(token)` (not on `alreadyClaimed: true` early return)

### 4. Backend — [`functions/src/index.ts`](functions/src/index.ts)

- [ ] `galleryRateLimit = createIpRateLimiter({ keyPrefix: 'gallery', ... })` (mirror lines 165–170)
- [ ] `GET /gallery` route with param validation → `listPublicDecks`
- [ ] Map errors to 400/429/500

### 5. Indexes — [`firestore.indexes.json`](firestore.indexes.json)

- [ ] Add all 8 composite indexes (see above)

### 6. Frontend util — new [`src/utils/apiBaseUrl.ts`](src/utils/apiBaseUrl.ts)

- [ ] Move `getApiBaseUrl` / `getApiBaseUrlDynamic` from [`src/services/shareService.ts`](src/services/shareService.ts)
- [ ] Update `shareService.ts` to import from util (no behavior change)

### 7. Frontend service — new [`src/services/galleryService.ts`](src/services/galleryService.ts)

- [ ] Import `getApiBaseUrl` from [`src/utils/apiBaseUrl.ts`](src/utils/apiBaseUrl.ts)
- [ ] `fetchGallery({ gradeLevel?, subject?, sort?, limit?, cursor? })` → `GalleryResponse`
- [ ] Handle 429/400 errors with thrown `Error(message)`

### 8. Frontend hook — new [`src/hooks/usePageMeta.ts`](src/hooks/usePageMeta.ts)

- [ ] `usePageMeta({ title, description, canonical })` — set `document.title`, upsert meta description + canonical link
- [ ] On first hook mount globally: capture initial title + existing meta/canonical; restore on unmount (Pass 3)

### 9. Frontend — new [`src/components/DeckCard.tsx`](src/components/DeckCard.tsx)

- [ ] Props: `GalleryDeckItem`
- [ ] `<Link to={/share/${token}}>` wrapping card (entire card clickable)
- [ ] Thumbnail: `<img>` if `thumbnailUrl`; `onError` → placeholder fallback (local state)
- [ ] Show title, **truncated topic** (`line-clamp-1`), ownerDisplayName, grade/subject badges, slideCount
- [ ] Thumbnail `loading="lazy"` when present
- [ ] Show viewCount only when `> 0` (e.g. "12 views"); **no remixCount on card**
- [ ] Card hover per [design guidelines](docs/frontend-design-guidelines.md) (subtle shadow, keyboard focus ring)

### 10. Frontend — new [`src/components/ExploreFilters.tsx`](src/components/ExploreFilters.tsx)

- [ ] Grade `<select>` — `GRADE_LEVELS` + "All grades"
- [ ] Subject `<select>` — `SUBJECTS` + "All subjects"
- [ ] Sort control: Recent / Popular (segmented or select)
- [ ] "Clear filters" when any filter active
- [ ] Controlled by parent; parent syncs to URL via `useSearchParams`
- [ ] Mirror Dashboard filter UX ([`Dashboard.tsx`](src/components/Dashboard.tsx) lines 254–287) — `input-field`, a11y labels

### 11. Frontend — new [`src/components/ExplorePage.tsx`](src/components/ExplorePage.tsx)

- [ ] Public layout: header + filters + grid + load-more + empty/error states
- [ ] **URL sync:** read/write `gradeLevel`, `subject`, `sort` via `useSearchParams`; invalid values → default
- [ ] **Header:** pass `user` to extended [`Header`](src/components/landing/Header.tsx) (Pass 3); logged-in → "Dashboard" → `/`; anonymous → "Sign in" modal
- [ ] **SEO:** `usePageMeta` with static Explore copy (see Sharpen pass 2)
- [ ] State: items[], cursor (not in URL), loading, error, hasMore, `fetchId` ref for stale-response guard
- [ ] On filter/sort change (URL change): reset list + cursor, bump `fetchId`, fetch page 1
- [ ] Empty states: exact copy templates from Sharpen pass 3
- [ ] Load more: append with `cursor`
- [ ] Empty states per sharpen decisions (global vs filtered copy)
- [ ] Loading skeleton grid (3-col pulse cards)
- [ ] 429 error: friendly "Too many requests — try again in a moment" + retry button

### 12. Frontend — [`src/components/landing/Header.tsx`](src/components/landing/Header.tsx)

- [ ] Add optional `user?: User | null` prop
- [ ] When `user` set: render `<Link to="/">Dashboard</Link>` instead of Sign In button
- [ ] LandingPage unchanged (no `user` prop)

### 13. Frontend — [`src/App.tsx`](src/App.tsx)

- [ ] Add `<Route path="/explore" element={<ExplorePage user={user} />} />` **before** auth conditional (with `/share/:token`)
- [ ] Ensure logged-in users can still reach `/explore` (route not inside `!user` catch-all)

### 14. Frontend — [`src/components/SharePreview.tsx`](src/components/SharePreview.tsx)

- [ ] On successful preview load, call `usePageMeta`:
  - **title:** `{title} — Grade {gradeLevel} {subject} | SlidesEdu`
  - **description:** `Free {subject} slide deck on {topic}. Created by {ownerName}. Remix and customize for your classroom.`
  - **canonical:** `https://www.slidesedu.org/share/{token}`
- [ ] Add secondary link: **"Browse public decks"** → `/explore` (text link, not a third button)
- [ ] Meta cleanup via `usePageMeta` on unmount (Pass 3)

### 15. Docs — [`README.md`](README.md) (minimal)

- [ ] Document `GET /gallery`, `/explore` route, index deploy note

### Do NOT touch in Phase 3

- Landing hero, featured decks, analytics events
- Backfill script, sitemap, robots.txt, JSON-LD, report link
- `onSlideUpdated` trigger
- `react-helmet-async` or OG tags on landing
- `/gallery` frontend route (API only)
- AI image generation re-enable
- `q` search UI or handler

---

## UI Before / After

### Explore page (`/explore`) — **After (new)**

```
┌─────────────────────────────────────────────────────────────┐
│ [SlidesEdu logo]                    Explore        [Sign in]│
├─────────────────────────────────────────────────────────────┤
│ Browse free slide decks for teachers                        │
│                                                             │
│ [All grades ▼]  [All subjects ▼]  [Recent | Popular]       │
│                                                             │
│ ┌──────────┐  ┌──────────┐  ┌──────────┐                   │
│ │ thumb/   │  │ thumb/   │  │ placeholder│                 │
│ │ placeholder│ │          │  │  📊       │                   │
│ │ Photosyn…│  │ Civil War│  │ Fractions │                  │
│ │ Jane D.  │  │ Mr. K.   │  │ …         │                   │
│ │ 7th·Sci  │  │ 8th·Hist │  │ 5th·Math  │                   │
│ └──────────┘  └──────────┘  └──────────┘                   │
│                                                             │
│              [ Load more ]                                  │
└─────────────────────────────────────────────────────────────┘
```

**Empty (no decks, Science filter):**

```
No public Science decks yet.
Be the first to publish — decks appear here when teachers finish creating.
[ Create your deck → ]  (links to /)
```

### SharePreview SEO — **After**

- Browser tab: `Photosynthesis — Grade 7th Science | SlidesEdu`
- `<meta name="description" content="Free Science slide deck on …">`
- `<link rel="canonical" href="https://www.slidesedu.org/share/{uuid}">`

**Before:** Generic `index.html` title only.

---

## Security

| Concern | Mitigation |
| ------- | ---------- |
| Public metadata exposure | Only `publicDecks` fields intended for catalog; no emails, no `ownerId`/`projectId` in API |
| Token enumeration via gallery | Listing exposes tokens already in index (by design); preview/claim still gated + rate limited |
| Rate abuse / scraping | IP limiter on `/gallery` (60/min) separate from preview |
| PII in owner name | `getOwnerDisplayName()` only — same as Phase 2 |
| Client writes to index | Rules unchanged: `allow write: if false` |
| Private deck leakage | Index only contains listable decks; deleted on private toggle (Phase 2) |

---

## Test Checklist

### Backend / API (manual)

- [ ] `GET /gallery` with no params → 200, `items` array, `nextCursor` null or string
- [ ] `sort=popular` orders by `viewCount` desc (seed 2 decks with different view counts)
- [ ] `gradeLevel` + `subject` filters return subset; invalid value → 400
- [ ] Pagination: `limit=2`, follow `nextCursor` → no duplicates, stable order
- [ ] Cursor with mismatched `sort` → 400
- [ ] 61 requests/min from same IP → 429
- [ ] First claim → `remixCount` +1 on `publicDecks/{token}`
- [ ] Re-claim same user → `alreadyClaimed: true`, `remixCount` unchanged
- [ ] Firestore query without index → fails in emulator until indexes deployed (verify index link in error)

### Explore UI (manual)

- [ ] `/explore` loads **without auth**
- [ ] Logged-in user can open `/explore` (not redirected to Dashboard)
- [ ] Filters change results; clear filters works
- [ ] URL updates on filter change (`/explore?subject=Science&sort=popular`); reload preserves filters
- [ ] Logged-in header shows "Dashboard" not "Sign in"
- [ ] Sort toggle recent ↔ popular refetches
- [ ] Card click → `/share/{token}` full preview
- [ ] Empty global state copy + CTA when index empty
- [ ] Filtered empty state copy includes subject/grade
- [ ] Load more appends cards
- [ ] Deck without thumbnail shows placeholder
- [ ] Topic subtitle visible on cards; rapid filter change does not flash stale results
- [ ] SharePreview "Browse public decks" link → `/explore`

### SEO (manual)

- [ ] `/explore` sets static title, description, canonical on mount
- [ ] Share page sets dynamic `document.title` after load
- [ ] Meta description + canonical present in DOM on both routes
- [ ] Navigate away → title/meta restored

### Regression

- [ ] `/share/preview` still works; `viewCount` still increments
- [ ] Private deck not in gallery results
- [ ] Phase 1: `/generate-image` still 403
- [ ] Visibility toggle still syncs index

### Automated (optional)

- [ ] Unit test cursor encode/decode + query param validation in `listPublicDecks` if test harness exists

---

## Deploy Order

1. **Merge shared types** (`GalleryDeckItem`, etc.)
2. **Deploy Firestore indexes FIRST:** `firebase deploy --only firestore:indexes` — **wait until all 8 show Enabled** in Firebase console (can take 15–30+ min)
3. **Functions:** implement `listPublicDecks`, `GET /gallery`, `incrementRemixCount`; `cd functions && npm run build`
4. **Deploy functions:** `firebase deploy --only functions`
5. **Smoke test API:** `curl` gallery with filters against prod/emulator
6. **Frontend:** Vercel production deploy
7. **Verify E2E:** complete one new deck → appears in `/explore` → card → share preview → remix bumps `remixCount`

**Do not run Phase 5 backfill in this PR.**

---

## Exit Criteria

- [ ] `/explore` loads publicly and lists decks from `GET /gallery`
- [ ] Grade, subject, and sort filters work server-side (no client-side fallback query on `users/*/projects`)
- [ ] Card click opens full share preview at `/share/:token`
- [ ] All 8 Firestore composite indexes deployed; queries succeed without index errors
- [ ] `remixCount` increments on first successful claim only
- [ ] Share pages set dynamic title, meta description, and canonical URL
- [ ] Empty gallery states render correctly pre-backfill
- [ ] No Phase 4 landing/analytics or Phase 5 backfill/sitemap code merged
- [ ] Builds pass; functions + indexes + frontend deployed

---

## Estimated Diff Size

| Area | Size | Notes |
| ---- | ---- | ----- |
| `publicDeckService.ts` + `shareService.ts` | **M** | ~100–150 lines (list + remix increment) |
| `functions/src/index.ts` | **S** | ~50 lines (route + rate limit) |
| `firestore.indexes.json` | **S** | 8 index definitions |
| `shared/types.ts` | **S** | ~25 lines |
| `apiBaseUrl.ts` + `galleryService.ts` + `usePageMeta.ts` | **S** | ~75 lines |
| `ExplorePage` + `DeckCard` + `ExploreFilters` | **M–L** | ~250–350 lines |
| `Header.tsx` + `SharePreview.tsx` + `App.tsx` | **S** | ~45 lines |
| **Overall PR** | **M–L** | ~520–720 lines across ~13 files |

---

## Out of Scope (Phase 4 / 5 / v1.1)

| Item | Phase |
| ---- | ----- |
| Landing hero reorientation, featured decks on `/` | Phase 4 |
| Firebase Analytics (`explore_viewed`, etc.) | Phase 4 |
| OG tags on landing, enriched `index.html` | Phase 4 |
| Onboarding redirect, auth copy fixes, quick-start template | Phase 4 |
| Bulk backfill ~99 decks, sitemap, robots.txt | Phase 5 |
| Report link, JSON-LD structured data | Phase 5 |
| `q` title/topic search (`titleLower` prefix + indexes) | v1.1 |
| `/gallery` as frontend route | Never (API only; UI is `/explore`) |
| Owner auth bypass on preview | Never |
| `onSlideUpdated` index refresh trigger | Phase 3+ only if stale thumbnails block UX |
| AI image generation re-enable | Out of initiative |
| Payments, ads, licensing | Out of initiative |

---

## Implementation Order

1. Shared gallery types
2. `listPublicDecks` + cursor helpers + `incrementRemixCount` in `publicDeckService.ts`
3. Wire `GET /gallery` + rate limit in `index.ts`
4. Update `claimShareLink` for `remixCount`
5. `firestore.indexes.json` → deploy indexes → **wait for build**
6. `apiBaseUrl.ts` extract + update `shareService.ts`
7. `galleryService.ts` (frontend)
8. `usePageMeta` hook
9. Extend `Header.tsx` (optional `user` prop)
10. `DeckCard` → `ExploreFilters` → `ExplorePage` (URL sync + static SEO + fetchId guard)
11. `App.tsx` route + `SharePreview` SEO + back-link
11. README snippet
12. Manual test checklist
13. Deploy: indexes (lead time) → functions → frontend
