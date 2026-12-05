---
name: Phase 4 Acquisition
overview: Phase 4 reorients the landing page toward Explore/remix discovery, adds onboarding polish and Firebase Analytics funnel events, and lays SEO foundation (index.html OG, robots.txt, favicon) — frontend-only, building on Phase 3 gallery infrastructure with graceful empty-gallery handling.
todos:
  - id: shared-analytics-constants
    content: Add ANALYTICS_EVENTS + QUICK_START_EXAMPLE to shared/constants.ts
    status: pending
  - id: analytics-util-assets
    content: Create src/utils/analytics.ts + public/ (favicon.svg, og-image.png, robots.txt) + index.html SEO
    status: pending
  - id: landing-reorientation
    content: Hero dual CTAs, FeaturedDecks.tsx, HowRemixWorks.tsx, LandingPage recomposition, Header/Footer Explore links
    status: pending
  - id: onboarding-polish
    content: App.tsx new-user flag + auth analytics; Auth/Dashboard copy; InputForm placeholders + quick-start in Editor
    status: pending
  - id: funnel-analytics
    content: Wire logAnalyticsEvent in Editor, Dashboard, ExplorePage, SharePreview; pendingAuthMethod ref in App/Auth; shared deck_published dedupe helper
    status: pending
  - id: deploy-verify
    content: Vercel deploy; verify OG previews, robots.txt, favicon, Firebase Analytics events
    status: pending
isProject: false
---

# Phase 4: Acquisition Layer and Learning Infrastructure — Detailed Implementation Plan

**Deliverable file:** `[.cursor/plans/phase_4_acquisition_<hash>.plan.md](.cursor/plans/phase_4_acquisition_<hash>.plan.md)` (this document)

**Depends on:** Phase 3 committed (`[b1d0938](.cursor/plans/phase_3_explore_gallery_85261f0b.plan.md)`) — `GET /gallery`, `/explore`, `DeckCard`, `galleryService`, `usePageMeta`, extended `Header`

**Prerequisite deploy:** Phase 3 Firestore indexes must be **Enabled** before featured-deck fetch works in prod:

```bash
firebase deploy --only firestore:indexes  # wait for all 8 Enabled
firebase deploy --only functions
# then Vercel frontend
```

**Master plan reference:** `[.cursor/plans/slidesedu_charity_platform_a2fb7cbb.plan.md](.cursor/plans/slidesedu_charity_platform_a2fb7cbb.plan.md)` — Phase 4 section (lines ~228–266)

**Phase 3 boundary:** Phase 3 explicitly deferred landing reorientation, analytics, OG tags, featured decks, onboarding — all in scope here.

---

## Sharpen Decisions (locked)

### Sharpen pass 1 — resolve open questions


| Question                                  | Decision                                                    | Rationale                                                                                                                                                                                                                                                                                                                                                           |
| ----------------------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Featured deck sort**                    | `**sort=recent`, `limit=6`**                                | Matches Phase 5 plan ("6 most recent from publicDecks"); no manual curation v1. `popular` reserved for Explore filters where `viewCount` matters.                                                                                                                                                                                                                   |
| **Empty featured section (pre-backfill)** | **Show section shell; compact empty state inside**          | Reuse Explore global empty copy. Heading: "Featured public decks". Body: "No public decks yet." + subtext from Phase 3. CTAs: primary **"Create your deck"** (auth modal), secondary **"Browse Explore"** → `/explore`. Skeleton grid while loading (3 cards, not 6). Do not hide the section — proves the feature exists.                                          |
| **New-user 0-project flow**               | **No hard redirect**                                        | Hard redirect from `/` → `/new` breaks returning users who deleted all projects and complicates share/email-link return flows. Enhance existing Dashboard empty state + heading copy instead.                                                                                                                                                                       |
| `**deck_published` trigger**              | **Client-only in Editor + Dashboard**                       | Server upsert in `onProjectUpdate` has no Firebase Analytics SDK. Avoid GA4 Measurement Protocol setup in Phase 4. Fire when: (a) Editor listener detects `generating` → `completed` with public visibility, (b) visibility toggled to `public` while `status === 'completed'`. Dedupe per `projectId` via `sessionStorage` key `analytics_published_{projectId}`.  |
| `**deck_viewed` trigger**                 | **Client-only on SharePreview after successful fetch**      | Server already owns `viewCount` increment in `getSharePreview`. Client `logEvent` once per mount per token (ref guard). Do not add server-side analytics — avoids double instrumentation and Measurement Protocol.                                                                                                                                                  |
| **Auth "Welcome" vs "Welcome back"**      | **Neutral modal copy; Dashboard differentiates**            | Modal cannot know new vs returning before auth completes. Replace "Welcome Back" with **"Welcome to SlidesEdu"**. Dashboard: **"Welcome, {name}"** when `sessionStorage.slidesedu_is_new_user === '1'`, else **"Welcome back, {name}"**. Flag set in `[App.tsx](src/App.tsx)` when user doc is created; cleared after first `project_created` event or on sign-out. |
| **OG tags scope**                         | `**index.html` static OG for root URL only**                | Social crawlers for `slidesedu.org` read static HTML. Per-deck OG + JSON-LD deferred Phase 5. `/explore` keeps existing `usePageMeta` (title/description/canonical) — no OG extension in Phase 4.                                                                                                                                                                   |
| **OG image**                              | **Static brand asset `public/og-image.png` (1200×630)**     | Teal SlidesEdu mark + tagline on `#FAFAF8` background. Not first-slide thumbnail (unreliable pre-backfill, privacy). Referenced from `index.html` `og:image`.                                                                                                                                                                                                       |
| **Landing sections keep/remove/reorder**  | **Reorder; replace creation HowItWorks with remix section** | New order: Hero → FeaturedDecks → HowRemixWorks → Features → UseCases → Footer. `[HowItWorks.tsx](src/components/landing/HowItWorks.tsx)` removed from landing import (file kept, unused on `/`). Features/UseCases demoted below acquisition content.                                                                                                              |
| **Quick-start template**                  | **Single preset button — fill only**                        | **"Try an example"** sets topic/grade/subject from `QUICK_START_EXAMPLE`; user clicks Generate manually (Pass 4).                                                                                                                                                                                                                                                   |


### Sharpen pass 2 — stress-test


| Question                                        | Decision                                                                 | Rationale                                                                                                                                                                                                                |
| ----------------------------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Hero CTA layout (logged-in trap)**            | **Not applicable on landing**                                            | `[LandingPage](src/components/LandingPage.tsx)` renders only when `!user` (`[App.tsx](src/App.tsx)` line 89). Primary CTA is `<Link to="/explore">`; secondary opens auth modal. Logged-in users never see landing hero. |
| **Header nav on landing**                       | **Add "Explore" link → `/explore`; hide on `/explore`**                  | Closes discovery loop on landing. Hidden when `pathname === '/explore'` (Pass 4). FAQ unchanged.                                                                                                                         |
| **Featured fetch errors**                       | **Inline error with retry; don't block page**                            | If `GET /gallery` fails, show compact error in featured section ("Couldn't load featured decks") + retry button. Hero and remix section still render. Mirror ExplorePage 429 handling.                                   |
| **Analytics: all client-side?**                 | **Yes — single `logAnalyticsEvent` wrapper**                             | New `[src/utils/analytics.ts](src/utils/analytics.ts)` wraps `logEvent(analytics, …)` with null guard for dev. Event name constants in `[shared/constants.ts](shared/constants.ts)`. No functions changes.               |
| `**sign_up` / `login` without per-visit noise** | `**pendingAuthMethod` ref** (Pass 4 — supersedes `isInitialAuth`)        | Set flag before intentional sign-in; consume in `onAuthStateChanged`. No flag on session restore → no event.                                                                                                             |
| `**generation_completed` dedupe**               | **Transition guard in Editor listener**                                  | Fire only when previous status was `generating` and new status is `completed`. Include `projectId`, `gradeLevel`, `subject`, `slideCount` params.                                                                        |
| `**project_created` timing**                    | **Immediately after `createProject` succeeds** in `handleGenerateSlides` | Before navigation to `/project/:id`. Params: `projectId`, `gradeLevel`, `subject`.                                                                                                                                       |
| `**deck_remixed` timing**                       | **SharePreview after `claimShareLink` returns `alreadyClaimed: false`**  | Do not fire on idempotent re-claim. Params: `token` (hashed or truncated if PII concern — use full token; it's already in URL).                                                                                          |
| `**usePageMeta` on landing**                    | **Yes — static copy**                                                    | title/description/canonical for `/`; restores on navigate away. Complements `index.html` for in-app routing; crawlers use static HTML.                                                                                   |
| **Favicon format**                              | `**public/favicon.svg` (32×32 viewBox) + update `index.html`**           | No `.ico` in v1 — SVG sufficient for modern browsers. Teal `#32B8C6` slide/deck glyph. Remove broken `/vite.svg` reference. Create `[public/](public/)` directory (does not exist today).                                |


### Sharpen pass 3 — final locks


| Question                                  | Decision                                                                                                                                                                                                                                                                                                  | Rationale                                                                                                                 |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| **Featured section heading copy (exact)** | **"Featured public decks"**                                                                                                                                                                                                                                                                               | Subheading: "Recently shared by teachers — browse, preview, and remix." Footer link: **"View all decks →"** → `/explore`. |
| **Hero copy (exact)**                     | **Headline:** "Free slide decks for teachers — create, share, remix" **Subhead:** "Browse classroom-ready presentations or build your own with AI-assisted research and speaker notes." **Primary CTA:** "Explore public decks" **Secondary CTA:** "Create your own"                                      |                                                                                                                           |
| **HowRemixWorks steps (exact)**           | 5 steps: **1 View** — "Browse public decks on Explore or open a shared link." **2 Sign in** — "Create a free account to save your copy." **3 Copy** — "Remix adds the deck to your dashboard." **4 Edit** — "Customize slides, notes, and images." **5 Export** — "Download PowerPoint or speaker notes." |                                                                                                                           |
| **InputForm placeholder fix**             | **Rewrite all 10 `PLACEHOLDER_PAIRS` entries** to use exact `GRADE_LEVELS` / `SUBJECTS` strings. Only `topic` shown in UI (unchanged). Fix `"9th Grade"` → `"9th"`, `"Social Studies"` → `"History-Social Science"`, etc.                                                                                 |                                                                                                                           |
| **Dashboard new-user banner**             | **Enhance existing empty state** — no new component. When `slidesedu_is_new_user` flag set: change h1 to "Welcome, {name}"; empty-state subtext adds "Start with a topic and grade level — your deck will appear in Explore when ready." CTA unchanged: "Create Project →" `/new`.                        |                                                                                                                           |
| **Footer Explore link**                   | **Add "Explore" link** next to FAQ/Home in `[Footer.tsx](src/components/landing/Footer.tsx)`                                                                                                                                                                                                              | Consistent with Header nav.                                                                                               |
| **Sitemap**                               | **Document only — Phase 5**                                                                                                                                                                                                                                                                               | Comment in plan + optional README note; no `sitemap.xml` file in this PR.                                                 |


### Sharpen pass 4 — first-principles stress-test (locked)


| Question                                                   | Decision                                              | Rationale                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ---------------------------------------------------------- | ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Auth analytics: session restore vs intentional sign-in** | `**pendingAuthMethod` ref — replace `isInitialAuth`** | First principle: log only when auth was user-initiated. Session restore on page load must be silent. Email-link first sign-in fires on the *first* `onAuthStateChanged`, so skipping it loses `sign_up`. **Pattern:** set `pendingAuthMethod = 'google' | 'email_link'` immediately before `signInWithCredential` (Auth.tsx) or `signInWithEmailLink` (App.tsx); in `onAuthStateChanged`, if `user && pendingAuthMethod`, read Firestore doc → log `sign_up` (doc created) or `login` (doc existed), then clear flag. No flag → no event (restore). |
| `**deck_published` from Dashboard**                        | **Yes — shared dedupe helper**                        | First principle: event tracks "deck became public," not "which UI surface." Dashboard already toggles visibility on completed projects. Extract `logDeckPublishedOnce(projectId, params)` in `analytics.ts` (sessionStorage guard); call from Editor listener, Editor `handleVisibilityChange`, and Dashboard `handleVisibilityChange` when `next === 'public' && status === 'completed'`.                                                                                                                                                          |
| `**robots.txt` Sitemap line**                              | **Omit until Phase 5**                                | First principle: don't reference resources that 404. Add `Sitemap:` line in Phase 5 when `sitemap.xml` exists. Phase 4 robots.txt: three `Allow` lines only.                                                                                                                                                                                                                                                                                                                                                                                        |
| **Header Explore link on `/explore`**                      | **Hide when already on Explore**                      | First principle: nav links should go somewhere new. `Header.tsx`: `useLocation()` — render Explore link only when `pathname !== '/explore'`. Landing only (SharePreview has separate "Browse public decks" link). |
| **Quick-start button behavior**                            | **Fill fields only — no auto-submit**                 | First principle: reduce setup friction without spending generation cost or surprising the user. "Try an example" sets topic/grade/subject from `QUICK_START_EXAMPLE`; user clicks Generate manually.                                                                                                                                                                                                                                                                                                                                                |
| `**generation_completed` on Editor reload**                | **Seed `prevStatusRef` on first snapshot — no event** | First principle: events mean transitions, not state reads. Initialize `prevStatusRef.current = projectData.status` on first listener callback; only fire when `prev === 'generating' && next === 'completed'`.                                                                                                                                                                                                                                                                                                                                      |
| `**deck_published` dedupe implementation**                 | **Single helper in `analytics.ts`**                   | Avoid three copies of sessionStorage logic. `logDeckPublishedOnce(projectId, { grade_level, subject })` sets `analytics_published_{projectId}` before logging.                                                                                                                                                                                                                                                                                                                                                                                      |


### Sharpen pass 5 — `/answers-minimal` (locked)

| Question | Decision | Rationale |
| -------- | -------- | --------- |
| **User doc vs auth analytics ordering** | **Always ensure user doc on every auth; analytics only when pending flag set** | Data integrity is independent of instrumentation. Every authenticated callback upserts user doc; `consumePendingAuthMethod()` gates `sign_up` / `login` only. |
| **Hero secondary CTA styling** | **Outline secondary — match ExplorePage empty-state** | One primary action per viewport. Secondary uses `text-primary border border-primary/30 rounded-lg hover:bg-primary/5 px-6 py-2.5 text-sm font-semibold min-h-[44px]`. |
| **`deck_published` guard** | **`isPubliclyListable({ status, visibility })` from `@shared/types`** | Mirror server index semantics: `status === 'completed' && visibility !== 'private'`. |
| **SharePreview nav** | **No Header refactor** | Custom sticky header + existing "Browse public decks" link is sufficient for Phase 4. |
| **Features / UseCases copy** | **Unchanged — reorder only** | Acquisition message lives in Hero/Featured/HowRemixWorks; minimal diff below the fold. |
| **`og-image.png` production** | **Static PNG committed to `public/`** | No build script; simple brand layout at implementation time. |
| **Featured partial grid** | **Render 1–6 cards as returned** | No empty placeholder slots. |
| **HowRemixWorks layout** | **`grid-cols-1 md:grid-cols-5`** | Stack on mobile; row on md+. |


### Sharpen pass 6 — `/answers-minimal` (locked)

| Question | Decision | Rationale |
| -------- | -------- | --------- |
| **`slidesedu_is_new_user` flag timing** | **Set only on `sign_up` (`isNewUser && method`)** | Pass 5 pseudocode incorrectly set the flag on any new doc creation, including silent backfill for legacy auth users on session restore. Flag gates Dashboard "Welcome, {name}" copy — must align with intentional first sign-up only. Silent doc backfill: `setDoc` yes, flag no, analytics no. |
| **Quick-start button visibility** | **`!projectId` only (`/new` route)** | InputForm renders on `/project/:id` too; "Try an example" would overwrite in-progress edits. Show button only when `useParams().projectId` is undefined. |
| **Email-link pending flag order** | **`setPendingAuthMethod('email_link')` immediately before `await signInWithEmailLink`** | Same pattern as Google sign-in. Set in `completeEmailLinkSignIn` in App.tsx, not inferred later in the callback. |
| **Plan readiness** | **Implementation-ready after Pass 6** | Five sharpen passes lock scope, copy, analytics contract, edge cases, and pseudocode. No further planning passes required before build. |

**App.tsx auth pseudocode (Pass 6 — supersedes Pass 5):**

```typescript
onAuthStateChanged(async (user) => {
  const method = user ? consumePendingAuthMethod() : null;

  if (user) {
    const userRef = doc(db, 'users', user.uid);
    const userSnap = await getDoc(userRef);
    const isNewUser = !userSnap.exists();

    if (isNewUser) {
      await setDoc(userRef, {
        email: user.email,
        displayName: user.displayName,
        photoURL: user.photoURL,
        createdAt: serverTimestamp(),
      });
    }

    if (method) {
      if (isNewUser) {
        sessionStorage.setItem('slidesedu_is_new_user', '1');
        logAnalyticsEvent(SIGN_UP, { method });
      } else {
        logAnalyticsEvent(LOGIN, { method });
      }
    }
  } else {
    sessionStorage.removeItem('slidesedu_is_new_user');
  }

  setUser(user);
  setIsAuthLoading(false);
});
```

**Email-link completion (App.tsx `completeEmailLinkSignIn`):**

```typescript
setPendingAuthMethod('email_link');
await signInWithEmailLink(auth, email, window.location.href);
```

**Landing page meta (exact copy for `usePageMeta`):**

- **title:** `Free Slide Decks for Teachers | SlidesEdu`
- **description:** `Create, share, and remix free classroom slide decks. Browse public presentations by grade and subject, or build your own in minutes.`
- **canonical:** `https://www.slidesedu.org/`

---

## Overview

Phase 4 turns the homepage from a creation-only funnel into a **charity/discovery acquisition surface** while instrumenting the full funnel in Firebase Analytics. It composes Phase 3 gallery infrastructure (`fetchGallery`, `DeckCard`) into a featured section, adds remix-oriented storytelling, polishes onboarding, and fixes static SEO for root-domain social sharing.

**North star:** Anonymous visitors discover public decks first; creation is secondary. Every funnel step emits a named analytics event.

**Pre-Phase 5 reality:** Featured section may show 0 decks — empty state is intentional, not broken.

**Target behavior:** Frontend-only PR (~450–650 lines). No Cloud Functions changes. No backfill.

---

## Architecture

```mermaid
flowchart TB
    subgraph public [Public routes - no auth gate]
        Landing["/ LandingPage"]
        Explore["/explore ExplorePage"]
        Share["/share/token SharePreview"]
    end

    subgraph landingUI [Landing composition]
        Hero["Hero dual CTAs"]
        Featured["FeaturedDecks"]
        Remix["HowRemixWorks"]
        Hero --> Featured
        Featured -->|"fetchGallery limit=6 sort=recent"| GalleryAPI
        Featured --> DeckCard
        DeckCard -->|"Link /share/token"| Share
        Hero -->|"Primary CTA"| Explore
    end

    subgraph analytics [Firebase Analytics - client only]
        Util["logAnalyticsEvent util"]
        AppEv["App: sign_up / login"]
        EditorEv["Editor + Dashboard: deck_published"]
        ExploreEv["ExplorePage: explore_viewed"]
        ShareEv["SharePreview: deck_viewed deck_remixed"]
        Util --> AppEv
        Util --> EditorEv
        Util --> ExploreEv
        Util --> ShareEv
    end

    subgraph seo [SEO foundation]
        IndexHTML["index.html meta + OG"]
        Robots["public/robots.txt"]
        Favicon["public/favicon.svg + og-image.png"]
        PageMeta["usePageMeta on Landing + Explore + Share"]
    end

    Landing --> landingUI
    GalleryAPI["GET /gallery"] --> PublicDecks[("publicDecks")]
```



---

## Analytics Event Contract

**Wrapper:** `[src/utils/analytics.ts](src/utils/analytics.ts)`

```typescript
import { logEvent } from 'firebase/analytics';
import { analytics } from '../firebaseConfig';
import { ANALYTICS_EVENTS } from '@shared/constants';

export function logAnalyticsEvent(
  eventName: string,
  params?: Record<string, string | number>
): void {
  if (!analytics) return;
  logEvent(analytics, eventName, params);
}

/** Dedupe deck_published per project per browser session */
export function logDeckPublishedOnce(
  projectId: string,
  params: { grade_level: string; subject: string }
): void {
  const key = `analytics_published_${projectId}`;
  if (sessionStorage.getItem(key)) return;
  sessionStorage.setItem(key, '1');
  logAnalyticsEvent(ANALYTICS_EVENTS.DECK_PUBLISHED, {
    project_id: projectId,
    ...params,
  });
}
```

**Auth pending flag (module-level or exported from `analytics.ts`):**

```typescript
export type PendingAuthMethod = 'google' | 'email_link';
let pendingAuthMethod: PendingAuthMethod | null = null;

export function setPendingAuthMethod(method: PendingAuthMethod): void {
  pendingAuthMethod = method;
}

export function consumePendingAuthMethod(): PendingAuthMethod | null {
  const m = pendingAuthMethod;
  pendingAuthMethod = null;
  return m;
}
```

- **Auth.tsx:** call `setPendingAuthMethod('google')` immediately before `signInWithCredential`.
- **App.tsx:** call `setPendingAuthMethod('email_link')` immediately before `signInWithEmailLink`.
- **App.tsx `onAuthStateChanged`:** when `user && consumePendingAuthMethod()`, read/create user doc → log `sign_up` or `login` with `{ method }`.

**Constants:** add to `[shared/constants.ts](shared/constants.ts)`:

```typescript
export const ANALYTICS_EVENTS = {
  SIGN_UP: 'sign_up',
  LOGIN: 'login',
  PROJECT_CREATED: 'project_created',
  GENERATION_COMPLETED: 'generation_completed',
  DECK_PUBLISHED: 'deck_published',
  DECK_VIEWED: 'deck_viewed',
  DECK_REMIXED: 'deck_remixed',
  EXPLORE_VIEWED: 'explore_viewed',
} as const;
```


| Event                  | Params                                              | Trigger location                                                                            | Notes                                                                                                                                        |
| ---------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `sign_up`              | `{ method: 'google' | 'email_link' }`               | `[App.tsx](src/App.tsx)` `onAuthStateChanged`                                               | When `method` set and `!userSnap.exists()` before `setDoc`. Sets `slidesedu_is_new_user` only in this branch (Pass 6). |
| `login`                | `{ method: 'google' | 'email_link' }`               | `[App.tsx](src/App.tsx)`                                                                    | Same pending-flag gate. No event on session restore.                                                                                         |
| `project_created`      | `{ project_id, grade_level, subject }`              | `[Editor.tsx](src/components/Editor.tsx)` `handleGenerateSlides`                            | Immediately after `createProject` returns ID. Clear `slidesedu_is_new_user` flag.                                                            |
| `generation_completed` | `{ project_id, grade_level, subject, slide_count }` | `[Editor.tsx](src/components/Editor.tsx)` Firestore project listener                        | When `prevStatus === 'generating' && status === 'completed'`. Seed `prevStatusRef` on first snapshot (no event on reload).                   |
| `deck_published`       | `{ project_id, grade_level, subject }`              | `[Editor.tsx](src/components/Editor.tsx)` + `[Dashboard.tsx](src/components/Dashboard.tsx)` | Via `logDeckPublishedOnce()` only when `isPubliclyListable({ status: 'completed', visibility })`. Dedupe in helper. |
| `deck_viewed`          | `{ token }`                                         | `[SharePreview.tsx](src/components/SharePreview.tsx)`                                       | After `fetchSharePreview` success. Ref `loggedViewForToken` prevents double-fire on re-render.                                               |
| `deck_remixed`         | `{ token }`                                         | `[SharePreview.tsx](src/components/SharePreview.tsx)`                                       | After `claimShareLink` when `alreadyClaimed === false`.                                                                                      |
| `explore_viewed`       | none                                                | `[ExplorePage.tsx](src/components/ExplorePage.tsx)`                                         | `useEffect` on mount (empty deps).                                                                                                           |


**Firebase console:** Events appear in Analytics → Events within ~24h (DebugView immediately if `debug_mode` enabled locally). No new env vars — `VITE_FIREBASE_MEASUREMENT_ID` already in `[firebaseConfig.ts](src/firebaseConfig.ts)`.

---

## SEO Spec

### `[index.html](index.html)` — replace `<head>` content

```html
<meta name="description" content="Free slide decks for teachers — create, share, and remix classroom presentations. Browse public decks by grade and subject." />
<link rel="icon" type="image/svg+xml" href="/favicon.svg" />
<link rel="canonical" href="https://www.slidesedu.org/" />

<meta property="og:type" content="website" />
<meta property="og:url" content="https://www.slidesedu.org/" />
<meta property="og:title" content="Free Slide Decks for Teachers | SlidesEdu" />
<meta property="og:description" content="Create, share, and remix free classroom slide decks. Browse public presentations or build your own in minutes." />
<meta property="og:image" content="https://www.slidesedu.org/og-image.png" />
<meta property="og:site_name" content="SlidesEdu" />

<meta name="twitter:card" content="summary_large_image" />
<meta name="twitter:title" content="Free Slide Decks for Teachers | SlidesEdu" />
<meta name="twitter:description" content="Create, share, and remix free classroom slide decks." />
<meta name="twitter:image" content="https://www.slidesedu.org/og-image.png" />

<title>Free Slide Decks for Teachers | SlidesEdu</title>
```

Remove `<link rel="icon" … href="/vite.svg" />`.

### `[public/robots.txt](public/robots.txt)` — new file

```
User-agent: *
Allow: /
Allow: /explore
Allow: /share/
```

No `Sitemap:` line until Phase 5 (`sitemap.xml` does not exist yet).

### Static assets (new `[public/](public/)` directory)


| File                  | Spec                                                                       |
| --------------------- | -------------------------------------------------------------------------- |
| `public/favicon.svg`  | 32×32, teal `#32B8C6` deck/slide icon on transparent or white background   |
| `public/og-image.png` | 1200×630 PNG committed to repo — teal `#32B8C6` wordmark + tagline on `#FAFAF8`; no build script |


---

## File-by-File Checklist (ordered)

### 1. Shared — `[shared/constants.ts](shared/constants.ts)`

- [ ] Add `ANALYTICS_EVENTS` object (event name constants)
- [ ] Add `QUICK_START_EXAMPLE` object: `{ topic, gradeLevel, subject }` for Photosynthesis preset

### 2. Analytics util — new `[src/utils/analytics.ts](src/utils/analytics.ts)`

- [ ] `logAnalyticsEvent(name, params?)` — null-safe wrapper
- [ ] `logDeckPublishedOnce(projectId, params)` — sessionStorage dedupe
- [ ] `setPendingAuthMethod` / `consumePendingAuthMethod` — auth intent flag
- [ ] Import event names from `@shared/constants`

### 3. Static assets — new `[public/](public/)` directory

- [ ] `favicon.svg` — brand icon
- [ ] `og-image.png` — social preview image
- [ ] `robots.txt` — per SEO spec above

### 4. SEO shell — `[index.html](index.html)`

- [ ] Replace head with meta description, OG tags, Twitter cards, favicon, canonical, updated title
- [ ] Remove `/vite.svg` reference

### 5. Landing Hero — `[src/components/landing/Hero.tsx](src/components/landing/Hero.tsx)`

- [ ] Update props: `onCreateOwn: () => void` (replaces single `onGetStarted`)
- [ ] Exact headline/subhead copy (Sharpen pass 3)
- [ ] Primary: `<Link to="/explore">` styled as `btn-primary`
- [ ] Secondary: outline button per Pass 5 classes (not `btn-primary`)
- [ ] Responsive flex gap for dual CTAs on mobile (stack vertically)

### 6. Featured decks — new `[src/components/landing/FeaturedDecks.tsx](src/components/landing/FeaturedDecks.tsx)`

- [ ] On mount: `fetchGallery({ limit: 6, sort: 'recent' })`
- [ ] Loading: 3-card skeleton pulse grid (reuse ExplorePage skeleton classes)
- [ ] Success: grid with 1–6 cards (no placeholder padding for sparse results)
- [ ] Empty: compact empty state — exact Explore global copy + dual CTAs (Create → auth callback prop, Browse → `/explore`)
- [ ] Error: inline message + retry button
- [ ] Section header + "View all decks →" link to `/explore`
- [ ] `DeckCard` links to `/share/{token}` (already built-in)

### 7. Remix section — new `[src/components/landing/HowRemixWorks.tsx](src/components/landing/HowRemixWorks.tsx)`

- [ ] 5-step grid: `grid-cols-1 md:grid-cols-5` (Pass 5)
- [ ] Exact step copy (Sharpen pass 3)
- [ ] Section title: **"How remixing works"**

### 8. Header — `[src/components/landing/Header.tsx](src/components/landing/Header.tsx)`

- [ ] Add `<Link to="/explore">Explore</Link>` in nav — `hidden sm:block`, **omit when `useLocation().pathname === '/explore'`**
- [ ] FAQ link unchanged

### 9. Footer — `[src/components/landing/Footer.tsx](src/components/landing/Footer.tsx)`

- [ ] Add `<Link to="/explore">Explore</Link>` in footer links

### 10. Landing orchestrator — `[src/components/LandingPage.tsx](src/components/LandingPage.tsx)`

- [ ] Import `FeaturedDecks`, `HowRemixWorks`; remove `HowItWorks` import
- [ ] Section order: Hero → FeaturedDecks → HowRemixWorks → Features → UseCases
- [ ] Pass `onCreateOwn={handleGetStarted}` to Hero; pass same to FeaturedDecks empty-state CTA
- [ ] Add `usePageMeta` with landing copy (Sharpen pass 3)

### 11. Auth bootstrap — `[src/App.tsx](src/App.tsx)`

- [ ] `setPendingAuthMethod('email_link')` immediately before `await signInWithEmailLink` in `completeEmailLinkSignIn`
- [ ] In `onAuthStateChanged`: **always** ensure user doc exists; set `slidesedu_is_new_user` **only** when `isNewUser && method`; log auth events only when `method` is set (Pass 6 pseudocode)
- [ ] On sign-out: `sessionStorage.removeItem('slidesedu_is_new_user')`
- [ ] **Do not change route table** — `/explore` and `/share/:token` stay public

### 12. Auth modal — `[src/components/Auth.tsx](src/components/Auth.tsx)`

- [ ] `setPendingAuthMethod('google')` immediately before `signInWithCredential`
- [ ] Title: **"Welcome to SlidesEdu"** (replace "Welcome Back")
- [ ] Subtitle: **"Sign in to create, share, and remix slide decks"**

### 13. Dashboard — `[src/components/Dashboard.tsx](src/components/Dashboard.tsx)`

- [ ] Read `sessionStorage.slidesedu_is_new_user` for heading: "Welcome, …" vs "Welcome back, …"
- [ ] When flag set + empty projects: enhanced subtext (Sharpen pass 3)
- [ ] No auto-redirect to `/new`
- [ ] `handleVisibilityChange`: `logDeckPublishedOnce` when `next === 'public' && isPubliclyListable({ status: 'completed', visibility: next })`

### 14. Input form — `[src/components/InputForm.tsx](src/components/InputForm.tsx)`

- [ ] Fix all `PLACEHOLDER_PAIRS` to use canonical grade/subject strings
- [ ] Add optional `showQuickStart?: boolean` prop (default false)
- [ ] **"Try an example"** button — fills from `QUICK_START_EXAMPLE`; render only when `showQuickStart` is true
- [ ] Editor passes `showQuickStart={!projectId}` to InputForm

### 15. Editor analytics — `[src/components/Editor.tsx](src/components/Editor.tsx)`

- [ ] Pass `showQuickStart={!projectId}` to InputForm
- [ ] After `createProject`: log `project_created`; clear new-user flag
- [ ] Project listener: seed `prevStatusRef` on first snapshot; on `generating → completed` log `generation_completed`
- [ ] Same transition: `logDeckPublishedOnce` only if `isPubliclyListable({ status: 'completed', visibility })`
- [ ] `handleVisibilityChange`: `logDeckPublishedOnce` when toggling to public and `isPubliclyListable` holds

### 16. Explore analytics — `[src/components/ExplorePage.tsx](src/components/ExplorePage.tsx)`

- [ ] Mount effect: `logAnalyticsEvent(EXPLORE_VIEWED)`

### 17. Share analytics — `[src/components/SharePreview.tsx](src/components/SharePreview.tsx)`

- [ ] After successful preview load: log `deck_viewed` (ref guard per token)
- [ ] After claim success with `!alreadyClaimed`: log `deck_remixed`

### Do NOT touch in Phase 4

- Cloud Functions / `publicDeckService` / Firestore rules / indexes
- SharePreview Header refactor (uses custom header today)
- Features / UseCases copy rewrite
- Backfill script, `sitemap.xml` generation, Search Console
- JSON-LD on share pages, report link, `q` search
- AI image generation re-enable
- `usePageMeta` OG extension (static `index.html` only)
- Phase 5 footer trust copy ("Public decks are shared by teachers")

---

## UI Before / After

### Landing hero — Before

```
┌─────────────────────────────────────────────────────────────┐
│ SlidesEdu                                          [Sign In]│
├─────────────────────────────────────────────────────────────┤
│         Create Classroom Slides in Seconds                  │
│   Turn any topic or document into a slide presentation…     │
│                                                             │
│              [ Start Creating ]                             │
└─────────────────────────────────────────────────────────────┘
```

### Landing hero — After

```
┌─────────────────────────────────────────────────────────────┐
│ SlidesEdu          Explore  FAQ                   [Sign In]│
├─────────────────────────────────────────────────────────────┤
│   Free slide decks for teachers — create, share, remix      │
│   Browse classroom-ready presentations or build your own…   │
│                                                             │
│   [ Explore public decks ]    [ Create your own ]           │
│        (primary/link)            (secondary/modal)          │
└─────────────────────────────────────────────────────────────┘
```

### Featured section — After (with decks)

```
┌─────────────────────────────────────────────────────────────┐
│ Featured public decks                    View all decks →   │
│ Recently shared by teachers — browse, preview, and remix.   │
│                                                             │
│ ┌──────────┐  ┌──────────┐  ┌──────────┐                   │
│ │ thumb    │  │ thumb    │  │ thumb    │                   │
│ │ Photosyn…│  │ Civil War│  │ Fractions│                   │
│ │ 7th·Sci  │  │ 8th·Hist │  │ 5th·Math │                   │
│ └──────────┘  └──────────┘  └──────────┘                   │
│         (up to 6 cards, 3-col grid)                         │
└─────────────────────────────────────────────────────────────┘
```

### Featured section — After (empty, pre-backfill)

```
┌─────────────────────────────────────────────────────────────┐
│ Featured public decks                    View all decks →   │
│ Recently shared by teachers — browse, preview, and remix.   │
│                                                             │
│              No public decks yet.                           │
│   Public decks appear here automatically when teachers      │
│              finish creating.                               │
│                                                             │
│   [ Create your deck ]        Browse Explore →              │
└─────────────────────────────────────────────────────────────┘
```

### How remixing works — After (new section)

```
┌─────────────────────────────────────────────────────────────┐
│                   How remixing works                        │
│  ① View    ② Sign in   ③ Copy    ④ Edit    ⑤ Export        │
│  Browse…   Free acc…   Remix…    Custom…   Download…        │
└─────────────────────────────────────────────────────────────┘
```

---

## Test Checklist

### Landing / featured (manual)

- [ ] `/` loads without auth; hero shows dual CTAs with exact copy
- [ ] Primary CTA navigates to `/explore` without sign-in
- [ ] Secondary CTA opens auth modal
- [ ] Header Explore link hidden on `/explore`; visible on landing only (SharePreview unchanged — uses existing "Browse public decks" link)
- [ ] Featured section fetches `GET /gallery?limit=6&sort=recent`
- [ ] With 0 decks: empty state copy matches spec + CTAs work
- [ ] With 1+ decks: up to 6 `DeckCard`s render; card click → `/share/{token}`
- [ ] "View all decks →" → `/explore`
- [ ] Gallery API error shows retry; rest of page renders
- [ ] HowRemixWorks section visible with 5 steps
- [ ] Features + UseCases still render below remix section
- [ ] `usePageMeta` sets landing title/description/canonical

### Onboarding (manual)

- [ ] Auth modal shows "Welcome to SlidesEdu" (not "Welcome Back")
- [ ] New Google account: Dashboard shows "Welcome, {name}"; flag cleared after first project
- [ ] Returning user: Dashboard shows "Welcome back, {name}"
- [ ] Zero projects: no auto-redirect to `/new`; empty state CTA works
- [ ] InputForm "Try an example" fills Photosynthesis / 7th / Science (does not auto-submit)
- [ ] Topic placeholder uses valid grade/subject strings in rotation pool
- [ ] Email-link sign-in from `/explore` returns to `/explore` (unchanged)
- [ ] Email-link sign-in from `/share/:token` preserves claim flow (unchanged)

### Analytics (manual — Firebase DebugView or Events dashboard)

- [ ] Legacy auth user without Firestore doc: session restore creates doc silently — no `sign_up`, no `slidesedu_is_new_user` flag
- [ ] New sign-up emits `sign_up` via pending flag (Google + email-link); page refresh when logged in emits nothing
- [ ] "Try an example" visible on `/new` only; hidden on `/project/:id`
- [ ] Creating project emits `project_created`
- [ ] Generation finishing emits `generation_completed`
- [ ] Completed public deck emits `deck_published` once (not on reload)
- [ ] Toggling private → public on completed deck emits `deck_published` once (Editor or Dashboard)
- [ ] Reloading completed project does not re-emit `generation_completed`
- [ ] Opening `/explore` emits `explore_viewed`
- [ ] Loading share preview emits `deck_viewed`
- [ ] First remix claim emits `deck_remixed`; re-claim does not
- [ ] Dev mode: no errors when `analytics === null`

### SEO (manual)

- [ ] `index.html` contains meta description, OG tags, Twitter cards
- [ ] `/favicon.svg` loads (no 404)
- [ ] `/og-image.png` loads (no 404)
- [ ] `/robots.txt` allows `/`, `/explore`, `/share/`; no Sitemap line
- [ ] Share `https://www.slidesedu.org` in Slack/iMessage/Twitter card validator — title, description, image appear
- [ ] Navigate to `/explore` → title changes; navigate away → restored

### Regression

- [ ] `/explore` filters, pagination, empty states unchanged
- [ ] `/share/preview` API + `viewCount` increment unchanged
- [ ] Phase 1: `/generate-image` still 403
- [ ] Visibility toggle still syncs `publicDecks` index
- [ ] Logged-in user at `/` still sees Dashboard (not LandingPage)
- [ ] Public routes work logged-in and logged-out

---

## Deploy Order

1. **Verify Phase 3 prerequisite:** all 8 Firestore indexes **Enabled**; `GET /gallery` returns 200 in prod
2. **Merge Phase 4 PR** (frontend-only — no functions deploy required)
3. **Vercel production deploy** — ensures `public/` assets (`favicon.svg`, `og-image.png`, `robots.txt`) are served
4. **Smoke test prod:**
  - Landing hero + featured section
  - `/robots.txt`, `/favicon.svg`, `/og-image.png` return 200
  - Firebase Analytics DebugView (optional: append `?debug_mode=true` with debug token)
5. **Social preview check:** paste `https://www.slidesedu.org` into [Facebook Sharing Debugger](https://developers.facebook.com/tools/debug/) or equivalent — confirm OG title/description/image
6. **No Firebase functions deploy** unless Phase 3 not yet deployed

**Analytics console config:** No new setup if GA4 property already linked to Firebase project (`measurementId` present). Verify Events tab after 24h post-deploy traffic.

---

## Exit Criteria

- [ ] Landing hero leads with Explore CTA + charity/remix messaging
- [ ] Featured section fetches 6 recent decks via `GET /gallery`; graceful empty state pre-backfill
- [ ] "How remixing works" section documents view → sign in → copy → edit → export
- [ ] Onboarding: neutral auth copy, new-user Dashboard greeting, quick-start example, placeholder fixes
- [ ] All 8 analytics events fire at documented triggers (visible in Firebase console)
- [ ] `index.html` OG tags + `robots.txt` + favicon deployed; root URL social previews work
- [ ] No Phase 5 backfill, sitemap implementation, JSON-LD, or server-side analytics merged
- [ ] Builds pass; Vercel deploy complete

---

## Estimated Diff Size


| Area                                                   | Size    | Notes                              |
| ------------------------------------------------------ | ------- | ---------------------------------- |
| `shared/constants.ts`                                  | **S**   | ~25 lines (events + quick-start)   |
| `src/utils/analytics.ts`                               | **S**   | ~15 lines                          |
| `public/` assets + `robots.txt`                        | **S**   | 3 new files                        |
| `index.html`                                           | **S**   | ~20 lines                          |
| `Hero.tsx` + `FeaturedDecks.tsx` + `HowRemixWorks.tsx` | **M**   | ~180–220 lines                     |
| `LandingPage.tsx` + `Header.tsx` + `Footer.tsx`        | **S**   | ~40 lines                          |
| `App.tsx` + `Auth.tsx` + `Dashboard.tsx`               | **S**   | ~50 lines                          |
| `InputForm.tsx` + `Editor.tsx`                         | **S–M** | ~60–80 lines                       |
| `ExplorePage.tsx` + `SharePreview.tsx`                 | **S**   | ~25 lines                          |
| **Overall PR**                                         | **M**   | ~450–650 lines across ~16–18 files |


---

## Out of Scope (Phase 5 / v1.1)


| Item                                                      | Phase             |
| --------------------------------------------------------- | ----------------- |
| Backfill ~99 legacy decks to `publicDecks`                | Phase 5           |
| `sitemap.xml` generation + Search Console submission      | Phase 5           |
| JSON-LD `CreativeWork` on share pages                     | Phase 5           |
| Per-deck OG tags / dynamic `og:image` on `/share/*`       | Phase 5           |
| Report link / `POST /gallery/report`                      | Phase 5           |
| Footer trust copy ("Public decks are shared by teachers") | Phase 5           |
| `q` full-text search on gallery                           | v1.1              |
| Server-side analytics (GA4 Measurement Protocol)          | v1.1              |
| AI image generation re-enable                             | Out of initiative |
| Payments / ads                                            | Out of initiative |


---

## Implementation Order

1. `ANALYTICS_EVENTS` + `QUICK_START_EXAMPLE` in `shared/constants.ts`
2. `src/utils/analytics.ts` (logAnalyticsEvent + logDeckPublishedOnce + pendingAuthMethod)
3. `public/favicon.svg`, `public/og-image.png`, `public/robots.txt`
4. `index.html` SEO enrichment
5. `Hero.tsx` dual CTAs + copy
6. `FeaturedDecks.tsx` (gallery fetch + empty/error/loading)
7. `HowRemixWorks.tsx`
8. `Header.tsx` + `Footer.tsx` Explore links
9. `LandingPage.tsx` recomposition + `usePageMeta`
10. `App.tsx` pendingAuthMethod + auth analytics + new-user flag
11. `Auth.tsx` setPendingAuthMethod('google') + copy
12. `Dashboard.tsx` copy + deck_published on visibility toggle
13. `InputForm.tsx` placeholders + quick-start; wire in `Editor.tsx`
14. `Editor.tsx` project/generation/publish events
15. `ExplorePage.tsx` + `SharePreview.tsx` events
16. Manual test checklist
17. Vercel deploy + OG/analytics verification

