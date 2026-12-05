---
name: SlidesEdu Charity Platform
overview: "Reorient SlidesEdu as a free, teacher-focused slide library: near-zero marginal cost (Flash + Brave search only), public-by-default decks with opt-out privacy, a browsable Explore gallery, and lightweight acquisition/analytics infrastructure to learn what users do—not to monetize."
todos:
  - id: phase-1-plan
    content: "Write detailed implementation plan for Phase 1: Cost Floor (disable AI image gen, search-only, copy updates)"
    status: pending
  - id: phase-2-plan
    content: "Write detailed implementation plan for Phase 2: Public-by-Default Sharing (visibility model, publicDecks index, enhanced SharePreview)"
    status: pending
  - id: phase-3-plan
    content: "Write detailed implementation plan for Phase 3: Explore Gallery (/explore, GET /gallery, indexes, SEO deck pages)"
    status: pending
  - id: phase-4-plan
    content: "Write detailed implementation plan for Phase 4: Acquisition Layer (landing reorientation, onboarding, Firebase Analytics events)"
    status: pending
  - id: phase-5-plan
    content: "Write detailed implementation plan for Phase 5: Launch and Seed (backfill script, sitemap, featured decks, trust/safety basics)"
    status: pending
isProject: false
---

# SlidesEdu Charity Platform — Master Plan

## North Star

**SlidesEdu becomes a free public good for teachers:** create classroom slide decks cheaply, publish them by default, browse and remix others' work without re-running AI generation.

**Success is measured by behavior, not revenue:**
- Completed decks per week (non-founder users)
- Public deck count in the gallery
- Remix (claim) rate from share/explore pages
- Activation: sign-up → first completed deck

**Explicitly out of scope for this initiative:** payments, ads, AI image generation, school licensing.

---

## Locked Decisions (sharpen-plan)

These choices are fixed for all phase detailed plans:

| Decision | Choice | Rationale |
|----------|--------|-----------|
| **Visibility UX** | Silent public on complete | Minimal friction; user flips to Private anytime in Editor/Dashboard — no modal, no opt-in step |
| **Backfill** | Bulk-publish all completed decks | ~99 existing decks seed the gallery immediately; no empty-library cold start |
| **Public URLs** | `/share/{uuid}` only | Reuse existing token infra; SEO via `document.title` + meta tags, not slug system |
| **Preview content** | Full slides + search images; speaker notes hidden | Best gallery/remix value without exposing teacher delivery notes |
| **Remix** | Sign-in required; view is public | Keeps existing claim flow; zero AI cost on remix |
| **Phase 1 scope** | Disable `/generate-image` **and** `/generate-prompt` | Search-only images; remove Visual Idea UI entirely |

---

## Current State (baseline)

| Area | Today |
|------|-------|
| Slide model | Already `gemini-3-flash-preview` in [`shared/constants.ts`](shared/constants.ts) |
| Image gen | Gemini Pro image model via `/generate-image` — **expensive, to remove** |
| Image search | Brave API via `/search-images` — **keep** |
| Sharing | Token links at `/share/:token`; auto-created on project create via [`onProjectCreate`](functions/src/index.ts) |
| Preview | Strips speaker notes **and all images** in [`sanitizeSlideForPreview`](functions/src/services/shareService.ts) |
| Gallery | **Does not exist** |
| Visibility | **No public/private flag** on [`ProjectData`](shared/types.ts) |
| Discovery | Public GitHub repo + `slidesedu.org` + Vercel; no SEO/indexing |
| Analytics | Firebase Analytics initialized in [`firebaseConfig.ts`](src/firebaseConfig.ts) but **no events logged** |

---

## Target Architecture

```mermaid
flowchart TB
    subgraph create [Create Flow]
        SignIn[Sign in] --> NewDeck["/new InputForm"]
        NewDeck --> Generate["POST /generate-slides"]
        Generate --> Project["users/uid/projects/id"]
        Project --> Complete["status: completed"]
    end

    subgraph publish [Publish Flow]
        Complete --> Visibility{"visibility?"}
        Visibility -->|public default| PublicDeck["publicDecks/token"]
        Visibility -->|private opt-out| Hidden[Not indexed]
        Complete --> ShareToken["shares/token"]
    end

    subgraph discover [Discovery Flow]
        Explore["/explore"] --> GalleryAPI["GET /gallery"]
        GalleryAPI --> PublicDeck
        SharePage["/share/token"] --> PreviewAPI["GET /share/preview"]
        PreviewAPI --> ShareToken
        Landing["Landing page"] --> Explore
        Landing --> Featured["Featured public decks"]
    end

    subgraph remix [Remix Flow - zero AI cost]
        SharePage --> View["View only - no auth"]
        SharePage --> Claim["POST /share/claim - auth required"]
        Claim --> Copy["copyProjectToUser"]
        Copy --> UserProject["claimant's project"]
    end
```

**Key design decision:** maintain a denormalized `publicDecks/{token}` collection (server-written only) for gallery queries. Do not query `users/*/projects` client-side — rules are owner-only today ([`firestore.rules`](firestore.rules)).

---

## Phase Overview

Each phase ends with a deployable increment. After you approve this master plan, **each phase gets its own detailed implementation plan** before coding begins.

```mermaid
flowchart LR
    P1[Phase 1\nCost Floor] --> P2[Phase 2\nPublic Sharing]
    P2 --> P3[Phase 3\nExplore Gallery]
    P3 --> P4[Phase 4\nAcquisition Layer]
    P4 --> P5[Phase 5\nLaunch and Seed]
```

---

## Phase 1: Cost Floor and Product Simplification

**Goal:** Reduce marginal cost to ~$0.001/deck; simplify the product story to "slides + real images."

### Deliverables
- Remove AI image generation **and Visual Idea prompt UI** from frontend; block `/generate-image` and `/generate-prompt` on backend (403)
- Keep Brave image search as the sole image workflow in [`SlideCard.tsx`](src/components/SlideCard.tsx)
- Update marketing copy: [`FAQ.tsx`](src/components/landing/FAQ.tsx), [`Features.tsx`](src/components/landing/Features.tsx), [`README.md`](README.md)
- Hide or remove `totalCost` display from [`Dashboard.tsx`](src/components/Dashboard.tsx) (charity framing, not a billing dashboard)
- Confirm all text generation paths use Flash; remove dead `MODEL_IMAGE_GENERATION` references from pricing init ([`initializePricing.ts`](functions/src/utils/initializePricing.ts))

### Key files
- [`src/components/SlideCard.tsx`](src/components/SlideCard.tsx) — primary UI change
- [`functions/src/index.ts`](functions/src/index.ts) — disable endpoints
- [`functions/src/services/imageGeneration.ts`](functions/src/services/imageGeneration.ts) — keep `generateImageSearchTerms` only; remove `generateImage` and `generateImagePrompts`
- [`shared/constants.ts`](shared/constants.ts) — document Flash-only policy

### Exit criteria
- No client path can trigger AI image generation or visual-idea prompt generation
- Search-images flow works end-to-end on a test deck
- Landing/FAQ accurately describe search-based images (no AI-generated image claims)

### Later phases unblocked
- Public previews can show search images (external URLs) without storage policy changes

---

## Phase 2: Public-by-Default Sharing Model

**Goal:** Completed decks are **silently public** on completion (no prompt); teachers opt out via a Private toggle. Share pages at `/share/{uuid}` are the canonical public deck view.

### Data model changes ([`shared/types.ts`](shared/types.ts))
```typescript
visibility?: 'public' | 'private';  // default: 'public'
publishedAt?: Timestamp;            // set when first listed
viewCount?: number;                 // on publicDecks doc
```

**Listing rule:** a deck appears publicly iff `status === 'completed'` AND `visibility !== 'private'`.

### Backend changes
- **Update** [`getSharePreview`](functions/src/services/shareService.ts): return 404 for private or incomplete decks; include `backgroundImage` and search-sourced `generatedImages`; **always strip `speakerNotes`**
- **Visibility updates** via owner-only project patch (existing update flow or dedicated endpoint)
- **Keep share token on project create** ([`onProjectCreate`](functions/src/index.ts)) but **gate preview and listing** until `status === 'completed'` AND `visibility !== 'private'`
- **New Cloud Function** `onProjectUpdate`: on complete or visibility change → upsert/delete `publicDecks/{shareToken}`

### `publicDecks/{token}` schema (denormalized)
| Field | Purpose |
|-------|---------|
| `token`, `ownerId`, `projectId` | Link back to source |
| `title`, `topic`, `gradeLevel`, `subject` | Gallery filters + SEO |
| `slideCount`, `thumbnailUrl` | Card display |
| `ownerDisplayName` | Attribution |
| `publishedAt`, `updatedAt` | Sort |
| `viewCount`, `remixCount` | Engagement metrics |

### Frontend changes
- **Privacy toggle** in [`Editor.tsx`](src/components/Editor.tsx) and/or [`Dashboard.tsx`](src/components/Dashboard.tsx): Public (default) / Private — small helper text: "Public decks appear in Explore and can be remixed"
- **No completion modal** — silent publish per locked decision
- **Enhance** [`SharePreview.tsx`](src/components/SharePreview.tsx):
  - Full slide rendering with search images (read-only `SlideDeck` mode); no speaker notes
  - Primary CTA: "Remix this deck" → auth modal if logged out, then existing claim flow
  - Secondary CTA: "Create your own deck" → `/new`
  - Increment `viewCount` server-side in preview handler (no extra client round-trip)

### Firestore rules
- `publicDecks/{token}`: **`allow read: if true`** (public catalog)
- **`allow write: if false`** (server-only via Admin SDK)

### Exit criteria
- New completed deck is public and previewable at `/share/:token`
- Private toggle hides deck from preview (404) and removes from index
- Share page shows slides with search images

---

## Phase 3: Explore Gallery and Discovery

**Goal:** Anyone can browse public decks without a token. Gallery becomes the acquisition surface.

### Backend
- **`GET /gallery`** (public, rate-limited): paginated list from `publicDecks`
  - Query params: `gradeLevel`, `subject`, `q` (title/topic search), `sort` (recent | popular), `limit`, `cursor`
- **Firestore indexes** in [`firestore.indexes.json`](firestore.indexes.json): composite indexes for `(subject, publishedAt desc)`, `(gradeLevel, publishedAt desc)`
- **No slug routes** — gallery cards link directly to `/share/{token}`
- Increment `remixCount` on successful claim in [`claimShareLink`](functions/src/services/shareService.ts)

### Frontend
- **New route** `/explore` in [`App.tsx`](src/App.tsx) — **public, no auth required**
- **New components:** `ExplorePage.tsx`, `DeckCard.tsx`, `ExploreFilters.tsx`
- Filter UI uses existing constants from [`shared/constants.ts`](shared/constants.ts) (`GRADE_LEVELS`, `SUBJECTS`)
- Deck cards link to `/share/:token`
- Empty state: "Be the first to publish a [subject] deck"

### SEO (per-deck)
- Dynamic document title + meta description on [`SharePreview.tsx`](src/components/SharePreview.tsx) (e.g. via `document.title` + meta tag injection, or `react-helmet-async`)
- Canonical URL: `https://www.slidesedu.org/share/{token}`

### Exit criteria
- `/explore` loads and filters public decks
- Clicking a card opens full share preview
- At least one Firestore index deployed and query performs without client-side fallback

---

## Phase 4: Acquisition Layer and Learning Infrastructure

**Goal:** Reorient top-of-funnel for the charity/sharing mission; instrument the funnel so you can learn what works.

### Landing page reorientation ([`LandingPage.tsx`](src/components/LandingPage.tsx) + landing/*)
- Hero: **"Free slide decks for teachers — create, share, remix"**
- Primary CTA: **Explore public decks** (no sign-in)
- Secondary CTA: **Create your own** (sign-in)
- **Featured decks section:** fetch 6 recent/popular from `GET /gallery?limit=6` — replaces generic marketing-only layout
- Add "How remixing works" (view → sign in → copy → edit → export)

### Onboarding improvements
- **New users with 0 projects:** redirect or prominent banner → `/new`
- Fix auth modal copy: "Welcome" for new users vs "Welcome back"
- **Optional quick-start template** in [`InputForm.tsx`](src/components/InputForm.tsx): one-click fill (e.g. "Photosynthesis — 7th Grade Science")
- Fix placeholder mismatch (`"9th Grade"` → `"9th"`, etc.)

### Analytics ([`firebaseConfig.ts`](src/firebaseConfig.ts))
Add `logEvent` calls at:
| Event | Trigger |
|-------|---------|
| `sign_up` / `login` | Auth success |
| `project_created` | First Firestore project |
| `generation_completed` | status → completed |
| `deck_published` | publicDecks upsert |
| `deck_viewed` | share preview load |
| `deck_remixed` | claim success |
| `explore_viewed` | /explore mount |

### SEO foundation
- Enrich [`index.html`](index.html): meta description, OG tags, favicon (replace `/vite.svg`)
- Add `/public/robots.txt` allowing crawl of `/`, `/explore`, `/share/*`
- Plan for `sitemap.xml` (Phase 5)

### Exit criteria
- Landing page leads with Explore + featured decks
- Firebase Analytics shows funnel events in console
- Link previews work when sharing `slidesedu.org` on social

---

## Phase 5: Launch, Seed, and Operate

**Goal:** Go from empty gallery to useful library; operational basics for a public charity site.

### Content seeding
- **Migration script** (`scripts/backfill-public-decks.ts`):
  - Set `visibility: 'public'` on **all** existing `status: 'completed'` projects (~99 decks)
  - Populate `publicDecks` for every completed deck across all users (including the one external creator's decks)
  - Use existing `gradeLevel`, `subject`, `title`, `topic` metadata — no manual tagging required
- **Landing featured section:** use 6 most recent from `publicDecks` (no manual curation flag in v1)

### SEO launch
- Generate `sitemap.xml` from `publicDecks` (Cloud Function or build script)
- Submit to Google Search Console for `slidesedu.org`
- Add structured data (JSON-LD `CreativeWork` / `LearningResource`) on share pages

### Trust and safety (minimal)
- **Report link** on share pages → `mailto:` or simple `POST /gallery/report` storing reports server-side
- Owner can set deck private anytime (already in Phase 2)
- Footer: brief "Public decks are shared by teachers" + link to FAQ on privacy

### Storage (if needed)
- Search images use external Brave URLs — **no storage rules change required** for gallery
- If any slides use Firebase Storage URLs for `backgroundImage`, add [`storage.rules`](storage.rules) with public read for paths referenced by public decks, OR proxy images through a signed-URL endpoint — **decide during Phase 2 detailed planning** based on actual image URL patterns in production data

### Documentation
- Update [`README.md`](README.md) with charity mission, architecture, and phase status
- Add `docs/CHARITY_PLATFORM.md` describing visibility model, gallery, and cost policy

### Exit criteria
- Gallery has ~99 backfilled public decks across subjects/grades
- Sitemap submitted; Search Console verified
- End-to-end test: landing → explore → view (no auth) → remix (auth) → edit → export

---

## Cross-Cutting Concerns

### Security
- All gallery/write paths remain server-side (Admin SDK)
- Rate-limit public endpoints: `/share/preview`, `/gallery`, `/share/view` (extend existing IP limiter in [`index.ts`](functions/src/index.ts))
- Never expose owner email on public pages — keep `ownerDisplayName` only

### Migration / backwards compatibility
- Existing projects without `visibility` field → treat as `public` once completed (during backfill)
- Existing share tokens remain valid
- Projects mid-generation stay private until completed

### Deployment order
Each phase deploys: **shared types → functions → Firestore rules/indexes → frontend**

### Cost envelope (post Phase 1)
| Action | Approx cost |
|--------|-------------|
| Generate new deck | ~$0.001 |
| Brave image search | ~free tier |
| View / remix / browse | $0 |
| Gallery index writes | negligible |

---

## Phase Dependency Matrix

| Phase | Depends on | Enables |
|-------|------------|---------|
| 1 Cost Floor | — | Safe public previews with images |
| 2 Public Sharing | 1 | Gallery has content rules + rich previews |
| 3 Explore Gallery | 2 | Landing featured decks, SEO pages |
| 4 Acquisition | 3 | Meaningful Explore CTA on homepage |
| 5 Launch | 1–4 | Public launch with seeded library |

---

## What Happens Next

1. **You approve this master plan**
2. **Phase 1 detailed plan** is written (file-level tasks, API changes, test checklist)
3. Build and deploy Phase 1
4. Repeat for Phases 2–5

Each detailed phase plan will include: exact file diffs scope, Firestore schema migrations, API contracts, UI mockup notes, test plan, and deploy checklist.
