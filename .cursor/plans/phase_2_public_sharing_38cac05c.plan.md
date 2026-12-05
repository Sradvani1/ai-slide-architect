---
name: Phase 2 Public Sharing
overview: Phase 2 makes completed decks silently public-by-default with an opt-out Private toggle, enriches `/share/{uuid}` previews with slides plus search images only (speaker notes and legacy AI images stripped), and maintains a server-written `publicDecks/{token}` index for Phase 3 gallery — without backfill, gallery routes, or analytics.
todos:
  - id: shared-types
    content: Add ProjectVisibility, PublicDeckIndex, isPubliclyListable, ProjectData.visibility/publishedAt to shared/types.ts
    status: pending
  - id: public-deck-service
    content: Create publicDeckService.ts with upsert/delete/viewCount; update shareService sanitize + gates
    status: pending
  - id: firestore-triggers
    content: Add onProjectUpdate and onProjectDeleted triggers in functions/src/index.ts
    status: pending
  - id: firestore-rules
    content: Extend isValidProject for visibility; add publicDecks read-only rules
    status: pending
  - id: visibility-toggle-ui
    content: Build VisibilityToggle; wire into Editor.tsx and Dashboard.tsx; hide share UI when private
    status: pending
  - id: share-preview-ui
    content: SlideCard read-only search images only, SharePreview CTAs and 404 empty state
    status: pending
  - id: deploy-test
    content: Deploy functions → rules → frontend; run manual test checklist
    status: pending
isProject: false
---

# Phase 2: Public-by-Default Sharing Model — Detailed Implementation Plan

**Deliverable file:** [`.cursor/plans/phase_2_public_sharing_38cac05c.plan.md`](.cursor/plans/phase_2_public_sharing_38cac05c.plan.md) (this document)

**Depends on:** Phase 1 complete (`IMAGE_GENERATION_ENABLED = false`, search-only live path)

**Master plan reference:** [`.cursor/plans/slidesedu_charity_platform_a2fb7cbb.plan.md`](.cursor/plans/slidesedu_charity_platform_a2fb7cbb.plan.md) — Phase 2 section + Locked Decisions

---

## Sharpen Decisions (locked)

### Original open questions (Phase 2 planning)

| Question | Decision | Rationale |
|----------|----------|-----------|
| **Image URL patterns in production** | **Search images = external Brave URLs only in preview** | Verified in [`imageSearch.ts`](functions/src/services/imageSearch.ts). Legacy AI-gen images use Firebase Storage via [`uploadImageToStorage`](src/services/projectService.ts) — **excluded from public preview** (see sharpen pass). **No storage.rules or image-proxy in Phase 2.** |
| **Visibility update path** | **Client Firestore patch via existing `updateProject()`** | Matches owner-write pattern in [`projectService.ts`](src/services/projectService.ts). `onProjectUpdate` trigger is authoritative for `publicDecks` sync — no dedicated API endpoint. |
| **Default for new projects** | **Implicit default: treat missing `visibility` as public in server listing/preview logic** | Aligns with Phase 5 backfill note ("treat as public once completed"). Do **not** write `visibility` on create — avoids extra writes. Write `visibility: 'private'` only when user opts out. |
| **`viewCount` increment** | **In `getSharePreview` only, on successful 200** | Master plan: no extra client round-trip. Increment `publicDecks/{token}.viewCount` via `FieldValue.increment(1)` after visibility/status gates pass. Do not store `viewCount` on project doc. |
| **Privacy toggle UX** | **Both Editor and Dashboard** | Master: "Private toggle anytime in Editor/Dashboard." Helper text (exact): **"Public decks appear in Explore and can be remixed."** Editor: toggle in share/settings area (visible when deck exists; disabled while `status === 'generating'`). Dashboard: compact toggle on completed project cards only. |
| **Firestore rules validation** | **Extend `isValidProject()` with optional `visibility` enum** | Add: `(!data.keys().hasAny(['visibility']) \|\| data.visibility in ['public', 'private'])`. Allow optional `publishedAt` (timestamp). Do **not** allow client writes to `publicDecks`. |
| **Incomplete/generating decks** | **Preview and claim return 404 until `status === 'completed'`** | Confirmed baseline: preview currently serves any existing project; claim already blocks `generating`. Phase 2 gates both paths. Use unified 404 message to avoid leaking private vs incomplete. |

### Sharpen pass (plan iteration — locked)

| Question | Decision | Rationale |
|----------|----------|-----------|
| **Owner preview of own private deck** | **No auth bypass on `/share/preview`** | Owner uses Editor as canonical view. Preview endpoint stays anonymous-only with one code path — no token auth on GET. |
| **Legacy AI-generated images in preview** | **Search images only — ignore all `source: 'generated'` content** | Do not include `backgroundImage` in preview payload. `generatedImages` filtered to `source === 'search'` only. Aligns with Phase 1 search-only product story. |
| **Remix copy visibility** | **Omit `visibility` on claimed copy (implicit public)** | `copyProjectToUser` must not copy `visibility` or `publishedAt`. Copy gets implicit public default when user completes/remixes. |
| **Private deck share-link UI** | **Hide/disable share controls when Private** | No Share button, no copy-link panel while `visibility === 'private'`. Toggle to Public reveals share UI. Token still exists server-side; link simply 404s if leaked. |
| **~99 existing completed decks** | **Defer to Phase 5 backfill only** | Locked master decision. No lazy upsert on preview read, no Phase 2 admin script. |
| **Toggle back to Public** | **Write `visibility: 'public'` explicitly** | Unambiguous UI state; Firestore rules already allow enum. Do not use `deleteField('visibility')`. |

### Sharpen pass 2 (plan iteration — locked)

| Question | Decision | Rationale |
|----------|----------|-----------|
| **Remix (claim) slide copy** | **Full fidelity — same as today** | Preview sanitization is for anonymous public view only. Remix copy is private to claimant; keep speaker notes + all images so teachers can edit without re-running AI. |
| **`publicDecks` staleness on slide edits** | **Accept staleness in Phase 2** | Preview API reads live slides every request (always fresh). Index `thumbnailUrl` / metadata refreshes only when project doc updates. No slide trigger, no client `updatedAt` bump. Phase 3 gallery is when stale thumbnails matter. |
| **Dashboard share-link action** | **Editor only** | Copy/share link UI lives in Editor when Public. Dashboard cards get visibility toggle only — no copy-link icon. |
| **Toggle UI when `visibility` absent** | **Display as Public** | Matches server implicit-default (`visibility !== 'private'`). Toggle reads/writes `'public'` explicitly only when user flips from Private → Public. |
| **Toggle on failed decks** | **Completed only** | Dashboard + Editor toggle enabled when `status === 'completed'` only. Failed/generating cards: no toggle (aligns with listing rule). |
| **Completion publish feedback** | **Silent — no toast/banner** | Locked master decision. Deck becomes public on `status → completed` with no modal, no "Your deck is now public" message. |

---

## Overview

Phase 2 turns `/share/{uuid}` into the **canonical public deck view** for completed, non-private decks. When a project reaches `status: 'completed'`, it is **silently listed** (no modal) unless the owner sets `visibility: 'private'`. A denormalized `publicDecks/{shareToken}` collection is **server-written only** and prepares Phase 3 gallery queries without implementing `/explore` or `GET /gallery`.

**North star:** Teachers publish by default; viewers see full slide content + **search images only**; speaker notes and legacy AI images never leak; remix still requires sign-in via existing claim flow.

**Target behavior:** Zero AI cost for view/remix; ~negligible Firestore write cost per completion/visibility change.

---

## Architecture

```mermaid
flowchart TB
    subgraph owner [Owner Flow]
        Complete["status → completed"] --> Trigger["onProjectUpdate"]
        Toggle["visibility toggle\nEditor + Dashboard"] --> Patch["updateProject()\nusers/uid/projects/id"]
        Patch --> Trigger
    end

    subgraph server [Server Sync]
        Trigger --> Gate{"completed AND\nvisibility !== private?"}
        Gate -->|yes| Upsert["upsert publicDecks/token"]
        Gate -->|no| Delete["delete publicDecks/token"]
    end

    subgraph public [Public View - no auth]
        SharePage["/share/token"] --> PreviewAPI["GET /share/preview"]
        PreviewAPI --> Gate2{"same gate +\nshares doc exists"}
        Gate2 -->|200| Render["SharePreview\nSlideDeck readOnly + search images"]
        Gate2 -->|404| NotAvail["Deck not available"]
        PreviewAPI --> Incr["viewCount++\non publicDecks"]
    end

    subgraph remix [Remix - auth required]
        SharePage --> Claim["POST /share/claim"]
        Claim --> Gate3{"same gate as preview"}
        Gate3 --> Copy["copyProjectToUser\nno visibility field"]
    end
```

---

## Data Model Changes

### [`shared/types.ts`](shared/types.ts)

Add:

```typescript
export type ProjectVisibility = 'public' | 'private';

/** Denormalized gallery index doc at publicDecks/{shareToken}. Server-written only. */
export interface PublicDeckIndex {
    token: string;
    ownerId: string;
    projectId: string;
    title: string;
    topic: string;
    gradeLevel: string;
    subject: string;
    slideCount: number;
    thumbnailUrl?: string;
    ownerDisplayName: string;
    publishedAt: FirebaseTimestamp;   // first upsert only
    updatedAt: FirebaseTimestamp;
    viewCount: number;
    remixCount: number;               // initialized 0; incremented in Phase 3
}
```

Extend `ProjectData`:

```typescript
visibility?: ProjectVisibility;   // absent = public (implicit)
publishedAt?: any;                // set by trigger on first public listing
// viewCount stays OFF project doc — lives on publicDecks only
```

**Listing rule (single source of truth):**

```typescript
export function isPubliclyListable(
    project: Pick<ProjectData, 'status' | 'visibility'>
): boolean {
    return project.status === 'completed' && project.visibility !== 'private';
}
```

Place `isPubliclyListable` in [`shared/types.ts`](shared/types.ts) or new [`shared/utils/visibility.ts`](shared/utils/visibility.ts) and import from functions + frontend.

### `publicDecks/{token}` schema

Document ID = existing `shareToken` (UUID). Fields per master plan + decisions above.

**`thumbnailUrl` derivation (Phase 2):** first slide (by `sortOrder`) with a `generatedImages` entry where `source === 'search'` — use `thumbnailUrl || url`. **Do not use `backgroundImage`** (may point to legacy AI-gen Storage URL). Empty/omit OK if no search images.

**`ownerDisplayName`:** reuse `getOwnerDisplayName()` from [`shareService.ts`](functions/src/services/shareService.ts) — never write email.

---

## API Contract Changes

### `GET /share/preview?token={uuid}`

**Rate limit:** unchanged — [`sharePreviewRateLimit`](functions/src/index.ts) (60 req/min/IP).

| Condition | HTTP | Body |
|-----------|------|------|
| Missing/invalid token format | 400 | `{ error: "Missing required query param: token" }` or invalid token |
| `shares/{token}` not found | 404 | `{ error: "This deck is not available" }` |
| Project not found | 404 | same |
| `status !== 'completed'` | 404 | same |
| `visibility === 'private'` | 404 | same |
| Public completed deck | 200 | see below |

**No owner auth bypass** — logged-in owners viewing their own private deck get 404 at this endpoint; they use Editor.

**200 response shape** (unchanged top-level keys, enriched slides):

```typescript
{
  ownerName: string;
  project: { title, topic, gradeLevel, subject };
  slides: Slide[];  // sanitized — see below
}
```

**`sanitizeSlideForPreview` (replace current impl in [`shareService.ts`](functions/src/services/shareService.ts)):**

| Field | Preview behavior |
|-------|------------------|
| `title`, `content`, `layout`, `aspectRatio`, `sortOrder`, `id` | Include |
| `speakerNotes` | **Always `''`** |
| `backgroundImage` | **Omit** (legacy AI-gen may live here) |
| `generatedImages` | **Include only `source === 'search'`**; map to `{ id, url, thumbnailUrl, source, aspectRatio, createdAt }` |
| `imagePrompts`, `currentPromptId`, `promptGenerationState`, tokens | **Omit** |

**Side effect on 200:** `publicDecks/{token}.viewCount` increment (fire-and-forget `.catch` log — do not fail preview if index doc missing yet).

### `POST /share/claim`

Add same visibility/status gate as preview before copy. Map to **404** `"This deck is not available"` (not 409) for private/incomplete — consistent with preview.

**`copyProjectToUser` update:** strip `visibility`, `publishedAt`, `shareToken`, `shareCreatedAt` from copied **project** metadata. Remixed deck starts with implicit public default. **Slides copy full fidelity** (speaker notes + all images unchanged) — preview sanitization does not apply to claim.

### Visibility update

**No new endpoint.** Client calls:

```typescript
await updateProject(userId, projectId, { visibility: 'private' | 'public' });
```

Toggle to Public always writes `'public'` explicitly. Toggle to Private writes `'private'`.

---

## Cloud Function Triggers

### New: `onProjectUpdate`

**File:** [`functions/src/index.ts`](functions/src/index.ts)

```typescript
import { onDocumentUpdated, onDocumentDeleted } from 'firebase-functions/v2/firestore';
```

**Path:** `users/{userId}/projects/{projectId}`

**Logic** (extract to [`functions/src/services/publicDeckService.ts`](functions/src/services/publicDeckService.ts)):

```
before, after = event.data
if !after → return  // handled by onProjectDeleted

shareToken = after.shareToken
if !shareToken → return  // onProjectCreate will eventually set; no index without token

if isPubliclyListable(after):
  upsertPublicDeck(shareToken, userId, projectId, after)
  if !after.publishedAt → projectRef.update({ publishedAt: serverTimestamp() })  // one-time
else:
  deletePublicDeck(shareToken)
  // do NOT clear publishedAt on project — historical marker OK
```

**`upsertPublicDeck`:** Admin SDK read slides subcollection, compute `slideCount`, `thumbnailUrl` (search-only), `ownerDisplayName`; merge into `publicDecks/{token}`. On first create set `publishedAt`; always set `updatedAt`. Initialize `viewCount: 0`, `remixCount: 0` on create; preserve counts on update.

**Trigger conditions for upsert/delete:**

| Event | Action |
|-------|--------|
| `status` → `completed` (was generating) | Upsert if not private |
| `visibility` → `private` | Delete |
| `visibility` → `public` (explicit) while completed | Upsert |
| `status` → `failed` or back to `generating` | Delete |
| Metadata change while public+completed | Upsert (refresh title, thumbnail, etc.) |
| Project deleted | Delete (see below) |

### New: `onProjectDeleted` (same file)

On delete of `users/{userId}/projects/{projectId}`: if `before.shareToken`, `deletePublicDeck(token)`. Do not delete `shares/{token}` (claim history preserved).

### Unchanged: `onProjectCreate`

Keep [`onProjectCreate`](functions/src/index.ts) — still creates `shares/{token}` immediately. Preview/index remain gated until completed.

---

## Firestore Rules + Index Changes

### [`firestore.rules`](firestore.rules)

**1. Extend `isValidProject()`:**

```
&& (!data.keys().hasAny(['visibility']) || data.visibility in ['public', 'private'])
&& (!data.keys().hasAny(['publishedAt']) || data.publishedAt is timestamp)
```

**2. Add `publicDecks` collection:**

```
match /publicDecks/{token} {
  allow read: if true;
  allow write: if false;
}
```

**3. No changes** to `shares/{token}` (server-only read/write remains).

### [`firestore.indexes.json`](firestore.indexes.json)

**No new indexes in Phase 2.** Gallery composite indexes (`subject + publishedAt`, etc.) are Phase 3. Phase 2 only uses direct doc reads: `publicDecks/{token}`.

---

## File-by-File Checklist (ordered)

### 1. Shared — [`shared/types.ts`](shared/types.ts)
- [ ] Add `ProjectVisibility`, `PublicDeckIndex`, `isPubliclyListable()`
- [ ] Add optional `visibility?`, `publishedAt?` to `ProjectData`

### 2. Shared — optional [`shared/utils/visibility.ts`](shared/utils/visibility.ts)
- [ ] Move `isPubliclyListable` here if types file gets crowded; re-export from types or constants

### 3. Frontend types — [`src/services/projectService.ts`](src/services/projectService.ts)
- [ ] Sync duplicated `ProjectData` interface with new fields (or replace with import from `../types`)

### 4. Backend — new [`functions/src/services/publicDeckService.ts`](functions/src/services/publicDeckService.ts)
- [ ] `upsertPublicDeck(token, ownerId, projectId, projectData)`
- [ ] `deletePublicDeck(token)`
- [ ] `incrementViewCount(token)` — used by preview
- [ ] Thumbnail helper: **search images only** + slideCount

### 5. Backend — [`functions/src/services/shareService.ts`](functions/src/services/shareService.ts)
- [ ] Replace `sanitizeSlideForPreview` (search images in; notes + backgroundImage + prompts out)
- [ ] Add `assertPreviewable(projectData)` → throws unified not-available error
- [ ] Update `getSharePreview`: gate → sanitize → increment viewCount
- [ ] Update `claimShareLink`: same gate before copy
- [ ] Update `copyProjectToUser`: omit `visibility`, `publishedAt`, `shareToken`, `shareCreatedAt` from project doc; **slides copied full fidelity** (no preview sanitization)

### 6. Backend — [`functions/src/index.ts`](functions/src/index.ts)
- [ ] Export `onProjectUpdate`, `onProjectDeleted` triggers
- [ ] Map new error strings to 404 in preview/claim handlers

### 7. Rules — [`firestore.rules`](firestore.rules)
- [ ] `visibility` / `publishedAt` validation + `publicDecks` read-only block

### 8. Frontend service — [`src/services/projectService.ts`](src/services/projectService.ts)
- [ ] Add `updateProjectVisibility(userId, projectId, visibility)` thin wrapper (optional clarity)

### 9. Frontend — new [`src/components/VisibilityToggle.tsx`](src/components/VisibilityToggle.tsx)
- [ ] Reusable toggle: Public / Private switch or segmented control
- [ ] **Default display:** treat absent `visibility` as **Public** (controlled value: `visibility ?? 'public'`)
- [ ] Helper text: **"Public decks appear in Explore and can be remixed."**
- [ ] Props: `value`, `onChange`, `disabled`, `loading`
- [ ] Disabled when `status !== 'completed'` (generating, failed, or undefined)

### 10. Frontend — [`src/components/Editor.tsx`](src/components/Editor.tsx)
- [ ] Load `visibility` from project + Firestore listener
- [ ] Render `VisibilityToggle` near deck toolbar (pass into `SlideDeck` or render above it)
- [ ] On change: `updateProject({ visibility: 'public' | 'private' })`; disabled when `status === 'generating'`
- [ ] **Hide share UI when private:** do not pass `onShare` / `shareUrl` to `SlideDeck` when `visibility === 'private'` (or pass `shareDisabled={true}` + hide button entirely)
- [ ] When completed + public (implicit or explicit): share link works immediately (no publish modal)

### 11. Frontend — [`src/components/Dashboard.tsx`](src/components/Dashboard.tsx)
- [ ] On **completed** cards only: show `VisibilityToggle` (not on generating/failed)
- [ ] **No share/copy-link action** on Dashboard cards — Editor only
- [ ] Stop propagation on toggle click (card navigates to editor)
- [ ] Optional: small globe/lock icon for at-a-glance status

### 12. Frontend — [`src/components/SlideCard.tsx`](src/components/SlideCard.tsx)
- [ ] **New read-only image block** when `readOnly && searchImagesForSlide.length > 0`:
  - Read-only strip/grid of search thumbnails only (no select/download/search buttons)
  - **Do not render `backgroundImage`** in read-only mode
- [ ] Keep existing `{!isReadOnly && (` footer unchanged for editor mode

### 13. Frontend — [`src/components/SharePreview.tsx`](src/components/SharePreview.tsx)
- [ ] Update header copy: "Shared by {owner}" (drop "Preview —" prefix or soften)
- [ ] Primary CTA: **"Remix this deck"** (logged out → auth modal → claim)
- [ ] Secondary CTA: **"Create your own deck"** → `navigate('/new')`
- [ ] Handle 404 with friendly empty state ("This deck isn't available. It may be private or still generating.")
- [ ] Pass `readOnly={true}` to `SlideDeck` (unchanged)

### 14. Frontend — [`src/components/SlideDeck.tsx`](src/components/SlideDeck.tsx)
- [ ] Accept `visibility` + `onVisibilityChange` props for toggle placement in toolbar (optional)
- [ ] **Hide Share button entirely** when deck is private (not just disabled)
- [ ] Ensure read-only export buttons stay disabled (speaker notes never exported from share page)

### 15. Docs — [`README.md`](README.md) (minimal)
- [ ] Document visibility model, `/share/{uuid}` public preview, Phase 2 scope note

### Do NOT touch in Phase 2
- `/gallery`, `/explore`, `App.tsx` new routes
- Landing hero, FAQ (unless one line on privacy — optional defer)
- Analytics `logEvent`
- Backfill script
- `remixCount` increment on claim (Phase 3)
- [`firestore.indexes.json`](firestore.indexes.json) composite indexes

---

## UI Before / After

### SharePreview (`/share/{token}`)

**Before:** Strips all images; CTA "Log in to edit and download"; generic preview header.

**After:**
```
┌─────────────────────────────────────────────────────────┐
│ Shared by Jane D.                                       │
│ Photosynthesis — 7th Grade Science                      │
│ [Remix this deck]  [Create your own deck →]             │
└─────────────────────────────────────────────────────────┘
│ [Slide 1: title + bullets + search image thumbs]        │
│ [Slide 2: ...]                                          │  ← NO speaker notes, NO legacy AI images
└─────────────────────────────────────────────────────────┘
```

### Editor — share area (completed deck)

**Before:** Share button + copy link panel; no visibility control.

**After:**
- **Public / Private toggle** with helper text: "Public decks appear in Explore and can be remixed."
- **Public (implicit or explicit):** Share button + copy-link panel visible when completed.
- **Private:** Share button and copy-link panel **hidden**. Owner edits in Editor only.

### Dashboard — completed card

**Before:** Title, badges, date, delete.

**After:** Add **Public/Private toggle** on completed cards. Generating/failed cards: no toggle.

---

## Existing Data Handling

| Scenario | Behavior |
|----------|----------|
| Projects without `visibility` field | Treated as **public** when `status === 'completed'` (implicit default) |
| In-progress / failed decks | Not in `publicDecks`; preview 404; toggle disabled (generating) or N/A |
| Existing share tokens | Remain valid server-side; preview/index gated until completed + public |
| Legacy previews (images stripped) | Phase 2 serves **search images only** for eligible decks |
| ~99 completed decks without backfill | **Not listed** until Phase 5 backfill or owner triggers project update — **accepted** |
| Legacy `source: 'generated'` images | **Never shown** on share preview (even if `backgroundImage` points to Storage URL) |
| `publishedAt` on old projects | Set by trigger on first upsert after eligible project doc update |
| Owner visits `/share/{token}` on own private deck | **404** — use Editor |
| Slide image edits without project metadata change | Preview shows new search images immediately; `publicDecks.thumbnailUrl` may be stale until next project doc update — **accepted** |
| Remix claim slide data | Full copy including speaker notes + all images (not preview-sanitized) |

**Deploy note:** Existing completed public-implicit decks won't appear in `publicDecks` until Phase 5 backfill or their project doc receives an update. No Phase 2 migration script.

---

## Security

| Concern | Mitigation |
|---------|------------|
| Owner email exposure | `getOwnerDisplayName()` only — never return email in preview or `publicDecks` |
| Client writes to `publicDecks` | Rules: `allow write: if false` |
| Token probing | Unified 404 message; existing IP rate limit on preview |
| Private deck leakage | Server-side gate in preview + claim + index; sanitized slides strip notes + legacy images |
| Visibility tampering | Only owner can update project doc per existing rules |
| `viewCount` inflation | Increment only in server preview handler after gates |
| Owner private preview bypass | **Rejected** — no auth on preview endpoint |

---

## Test Checklist

### Public preview (manual)
- [ ] Complete a new deck → visit `/share/{token}` without auth → 200, slides visible, **search images** render, no speaker notes in API payload
- [ ] Deck with legacy AI `backgroundImage` only → preview shows **no images** (search-only policy)
- [ ] Generating deck share URL → 404 "not available"
- [ ] Toggle Private → preview 404; `publicDecks/{token}` deleted; **Share button hidden** in Editor
- [ ] Toggle back Public (`visibility: 'public'`) → preview 200; index doc recreated; Share button returns
- [ ] `viewCount` increments on repeated preview loads (Firestore console)
- [ ] Owner on own private deck at `/share/{token}` → 404 (no bypass)

### Remix
- [ ] Logged-out: "Remix this deck" → auth modal → claim → editor opens copy
- [ ] Logged-in: claim works; copy has **no `visibility` field** (implicit public)
- [ ] Claimed copy retains **speaker notes and all slide images** (full fidelity)
- [ ] Private deck claim → 404

### UI
- [ ] Editor toggle disabled while generating; enabled when completed
- [ ] Dashboard toggle on **completed** cards only (not failed/generating); no share link on Dashboard
- [ ] Toggle shows **Public** when `visibility` field absent; click doesn't navigate away
- [ ] No toast/banner when generation completes (silent publish)
- [ ] Helper text exact match on Editor + Dashboard
- [ ] Secondary CTA "Create your own deck" → `/new`
- [ ] Private deck: no share link UI in Editor

### Rules / triggers
- [ ] Client can `updateDoc` with `visibility: 'private'` or `'public'` on own project
- [ ] Client cannot write `publicDecks/{token}` (permission denied)
- [ ] Emulator: complete project → `publicDecks` doc appears with correct metadata

### Regression
- [ ] Owner editor still works (search images, slide edit)
- [ ] Share link copy works when Public
- [ ] Phase 1: `/generate-image` still 403

### Automated (optional, low priority)
- [ ] Unit test `isPubliclyListable()` and `sanitizeSlideForPreview()` in functions test harness if one exists; otherwise manual only

---

## Deploy Order

1. **Shared types** — merge `shared/types.ts` (+ visibility util if split)
2. **Functions** — `publicDeckService`, `shareService` updates, triggers; `cd functions && npm run build`
3. **Deploy functions:** `firebase deploy --only functions`
4. **Firestore rules:** `firebase deploy --only firestore:rules`
5. **Smoke test** (emulator or prod): trigger upsert, preview 200/404 matrix
6. **Frontend** — Vercel production
7. **Verify** end-to-end on one fresh deck

**Do not deploy indexes** (none needed). **Do not run backfill.**

---

## Exit Criteria

- [ ] New completed deck (default public) previewable at `/share/:token` with **search images only**, no speaker notes
- [ ] Private toggle hides deck from preview (404), removes `publicDecks` doc, and **hides share UI** in Editor
- [ ] `publicDecks/{token}` created/updated/deleted only by Cloud Functions
- [ ] Privacy toggle in **both** Editor and Dashboard with correct helper copy
- [ ] SharePreview CTAs: Remix primary, Create your own secondary
- [ ] Remix copy omits `visibility` (implicit public)
- [ ] No Phase 3 gallery/explore code merged
- [ ] Builds pass; deployed functions + rules + frontend

---

## Estimated Diff Size

| Area | Size | Notes |
|------|------|-------|
| `shareService.ts` + `publicDeckService.ts` | **M** | ~120–180 lines |
| `functions/src/index.ts` | **S** | ~60 lines (2 triggers + error mapping) |
| `shared/types.ts` | **S** | ~40 lines |
| `firestore.rules` | **S** | ~15 lines |
| `VisibilityToggle.tsx` + Editor + Dashboard + SlideDeck | **M** | ~110–160 lines (includes hide-share-when-private) |
| `SlideCard.tsx` read-only search images | **S–M** | ~30–50 lines |
| `SharePreview.tsx` | **S** | ~30–40 lines |
| **Overall PR** | **M–L** | ~350–550 lines across ~10–12 files |

---

## Out of Scope (Phase 3+)

Explicitly **not** in this PR:

| Item | Phase |
|------|-------|
| `GET /gallery`, `/explore` route, `DeckCard`, filters | Phase 3 |
| Firestore composite indexes for gallery queries | Phase 3 |
| `remixCount` increment on claim | Phase 3 |
| Bulk backfill of ~99 decks | Phase 5 |
| Landing hero reorientation, featured decks | Phase 4 |
| Firebase Analytics events (`deck_viewed`, `deck_published`) | Phase 4 |
| SEO meta tags, canonical URLs, JSON-LD | Phase 3–4 |
| Report link, sitemap | Phase 5 |
| `storage.rules` / image proxy | Phase 5 only if needed |
| Owner auth bypass on share preview | Never (by design) |
| Lazy upsert / Phase 2 backfill script | Phase 5 only |
| `onSlideUpdated` trigger for index refresh | Phase 3+ if stale thumbnails become a problem |
| Completion publish toast/banner | Never (silent publish) |

---

## Implementation Order

1. Shared types + `isPubliclyListable`
2. `publicDeckService.ts` + update `shareService.ts` (sanitize, gates, viewCount, copy strip)
3. Firestore triggers in `index.ts`
4. `firestore.rules` update
5. Functions build + emulator smoke (upsert, preview matrix)
6. `VisibilityToggle` + Editor + Dashboard + SlideDeck (hide share when private)
7. `SlideCard` read-only search images + `SharePreview` CTAs
8. README snippet
9. Manual test checklist
10. Deploy: functions → rules → frontend
