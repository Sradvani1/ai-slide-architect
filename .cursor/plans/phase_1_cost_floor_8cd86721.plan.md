---
name: Phase 1 Cost Floor
overview: Disable (not delete) AI image generation via a single feature flag; hide Visual Idea UI in SlideCard; 403 on disabled endpoints; keep all image-gen code, prompts, and types for easy re-enable. Search-only is the live product path.
todos:
  - id: feature-flag
    content: Add IMAGE_GENERATION_ENABLED = false to shared/constants.ts; re-export via src/constants.ts
    status: pending
  - id: backend-guard
    content: Guard /generate-image and /generate-prompt with early 403 when flag false; keep full handler bodies
    status: pending
  - id: frontend-slidecard
    content: Hide generate UI behind flag in SlideCard; search-only when false; no handler deletion
    status: pending
  - id: frontend-dashboard-copy
    content: Hide totalCost on Dashboard; update FAQ and README (note disabled endpoints)
    status: pending
  - id: deploy-test
    content: Deploy functions first, then frontend; run manual test checklist
    status: pending
isProject: false
---

# Phase 1: Cost Floor and Product Simplification — Detailed Implementation Plan

**Deliverable file:** [`.cursor/plans/phase_1_cost_floor_8cd86721.plan.md`](.cursor/plans/phase_1_cost_floor_8cd86721.plan.md) (this document)

---

## Sharpen Decisions (locked)

| Question | Decision | Rationale |
|----------|----------|-----------|
| Legacy `source: 'generated'` images in SlideCard | **Hide when flag false** | Search-only story; data stays in Firestore |
| Disabled endpoints | **403 guard via feature flag** | Routes and handler bodies preserved for re-enable |
| Legacy Firestore type fields | **Leave silent — no type changes** | `imagePrompts`, `promptGenerationState` stay in DB and types |
| Landing copy scope | **FAQ only** | Features.tsx already says "image search" |
| Plan filename | **Keep auto-generated name** | This file |

### User override (plan iteration)

**Disable, don't delete.** Image prompts, generated images in Firestore, backend service functions, client service functions, model constants, and pricing rows are **kept intact**. Phase 1 hides the UI and blocks live API calls via a single feature flag — not a permanent removal.

---

## Overview

Phase 1 switches SlidesEdu to **search-only images** for the charity experiment (~$0.001/deck marginal cost) by setting `IMAGE_GENERATION_ENABLED = false`. The Visual Idea UI and generate/search toggle are **hidden** in [`SlideCard.tsx`](src/components/SlideCard.tsx) when the flag is off; `/generate-image` and `/generate-prompt` return **403** before reaching business logic. All image-generation code, Firestore prompt data, and re-enable infrastructure remain in the repo — restoring the feature is a one-line flag flip plus redeploy.

**Target marginal cost (flag off):** ~$0.001/deck (Flash text + search terms only).

---

## Re-Enable Path (future)

To turn AI image generation back on:

1. Set `IMAGE_GENERATION_ENABLED = true` in [`shared/constants.ts`](shared/constants.ts)
2. Redeploy Firebase Functions + Vercel frontend
3. Update FAQ/README copy if shipping gen to production users again

No code archaeology required — handlers, services, types, and SlideCard generate UI all remain.

---

## Scope

### In scope
- Add `IMAGE_GENERATION_ENABLED` feature flag (default `false`) in shared constants
- **Guard** (not delete) `POST /generate-image` and `POST /generate-prompt` with early 403 when flag is false
- **Hide** generate/search toggle, Visual Idea editor, aspect ratio picker, legacy generated-image strip in SlideCard when flag is false
- Keep `POST /search-images` and `POST /download-images-zip` unchanged
- Hide `totalCost` on Dashboard
- Update [`FAQ.tsx`](src/components/landing/FAQ.tsx) and [`README.md`](README.md)
- Confirm `MODEL_SLIDE_GENERATION = gemini-3-flash-preview` (no change)

### Explicitly preserved (do NOT delete)
- [`generateImage`](functions/src/services/imageGeneration.ts), [`generateImagePrompts`](functions/src/services/imageGeneration.ts), [`generateImageSearchTerms`](functions/src/services/imageGeneration.ts)
- [`generateImagePromptsForSingleSlide`](functions/src/services/slideGeneration.ts)
- [`generateImageFromPrompt`](src/services/geminiService.ts), [`generatePrompt`](src/services/geminiService.ts)
- [`uploadImageToStorage`](src/services/projectService.ts)
- `MODEL_IMAGE_GENERATION`, `STYLE_GUIDELINES` in [`shared/constants.ts`](shared/constants.ts)
- `buildSingleSlideImagePromptSystemInstructions` in [`shared/promptBuilders.ts`](shared/promptBuilders.ts)
- Model mapping entries: `image-generation`, `image-prompt` in [`modelMappingService.ts`](functions/src/services/modelMappingService.ts)
- `MODEL_IMAGE_GENERATION` pricing row in [`initializePricing.ts`](functions/src/utils/initializePricing.ts)
- All Firestore `imagePrompts`, `promptGenerationState`, `generatedImages` data — **no migration, no cleanup**

### Out of scope (Phase 2+)
- Phase 2–5 charity platform work (visibility, gallery, analytics, seed)
- PPTX image embedding (text-only export today)
- Firestore data migration
- [`Features.tsx`](src/components/landing/Features.tsx), Hero, HowItWorks copy

---

## Architecture

```mermaid
flowchart LR
    subgraph phase1 [Phase 1 - flag false]
        SC[SlideCard search UI only] --> SI["POST /search-images"]
        SI --> GST[generateImageSearchTerms Flash]
        GP["POST /generate-prompt"] -->|403 FEATURE_DISABLED| Block1[Guard]
        GI["POST /generate-image"] -->|403 FEATURE_DISABLED| Block2[Guard]
    end

    subgraph reenable [Re-enable - flag true]
        SC2[SlideCard full UI] --> GP2["POST /generate-prompt"]
        SC2 --> GI2["POST /generate-image"]
        GP2 --> GIP[generateImagePrompts]
        GI2 --> GIM[generateImage]
    end
```

**Verified risk (no blocker):** `generateImagePromptsForSingleSlide` is not called during slide deck generation — only via `/generate-prompt`, which is guarded when flag is false.

---

## Feature Flag

**File:** [`shared/constants.ts`](shared/constants.ts)

```typescript
/**
 * Phase 1 charity mode: false = search-only images, /generate-* returns 403.
 * Set true to re-enable Visual Idea UI and AI image generation.
 */
export const IMAGE_GENERATION_ENABLED = false;
```

**Re-export:** [`src/constants.ts`](src/constants.ts) — add `IMAGE_GENERATION_ENABLED` to existing re-exports from `../shared/constants`.

**Usage:**
| Location | When `false` | When `true` |
|----------|--------------|-------------|
| `functions/src/index.ts` | Early 403 on `/generate-image`, `/generate-prompt` | Existing handler logic runs |
| `SlideCard.tsx` | Search-only footer UI | Full generate/search toggle + Visual Idea UI |

---

## API Contract Changes

### Guarded endpoints (routes stay registered)

**`POST /generate-image`** and **`POST /generate-prompt`**

When `IMAGE_GENERATION_ENABLED === false`:

| Field | Value |
|-------|-------|
| Status | `403` |
| Body | `{ "error": "AI image generation is currently disabled. Use image search instead.", "code": "FEATURE_DISABLED" }` |
| Middleware | Unchanged (`verifyAuth`; `/generate-image` keeps `rateLimitMiddleware`) |

When `IMAGE_GENERATION_ENABLED === true`: existing behavior unchanged.

Implementation pattern in each handler — **first lines only**:

```typescript
import { IMAGE_GENERATION_ENABLED } from '@shared/constants';

app.post('/generate-image', verifyAuth, rateLimitMiddleware, async (req, res) => {
  if (!IMAGE_GENERATION_ENABLED) {
    res.status(403).json({
      error: 'AI image generation is currently disabled. Use image search instead.',
      code: 'FEATURE_DISABLED',
    });
    return;
  }
  // ... existing handler body unchanged below
});
```

Same guard at top of `/generate-prompt` handler.

### Unchanged endpoints
- `POST /search-images` — always active
- `POST /download-images-zip` — always active

---

## Existing Data Handling

| Data | Decision | Rationale |
|------|----------|-----------|
| `imagePrompts` on slides | **Preserve in Firestore; no UI when flag false** | User requirement — prompts not deleted |
| `promptGenerationState`, `currentPromptId` | **Preserve; no UI reads/writes when flag false** | Re-enable picks up where left off |
| `generatedImages` with `source: 'generated'` | **Hide strip when flag false; show when flag true** | Legacy data preserved, UI gated |
| `generatedImages` with `source: 'search'` | **Always active** | Core Phase 1 workflow |
| `backgroundImage` | **Unchanged in Firestore** | May reference gen or search URL |
| Project `totalCost` | **Hide on Dashboard only** | Historical data preserved |

**New slide generation:** continues to initialize `imagePrompts: []` on freshly generated slides — does not wipe prompts on existing decks.

---

## UI Before / After — SlideCard (flag false)

### Hidden when `IMAGE_GENERATION_ENABLED === false`
- Search / Generate toggle (L693–714)
- Visual Idea section + edit/copy/expand (L527–582)
- Prompt failure retry banner (L505–525)
- Aspect ratio picker (L716–743)
- Legacy generated-image strip (L671–691)
- Generate-mode primary action routing (L404–428)

### Visible when flag false (search-only)
```
[Slide content + speaker notes — unchanged]

[Search results strip — if searchImages exist]
  thumbnails | select | download selected | open in modal

[Single primary button: "Search Images"]

[ImageViewerModal — search images only]
```

### When flag true
Full current UI restored — no code rewrites needed.

**Implementation:** Wrap hidden sections in `{IMAGE_GENERATION_ENABLED && (...)}`. Wrap search-only simplified footer in `{!IMAGE_GENERATION_ENABLED && (...)}` OR use single footer with conditional branches. **Do not delete** generate handlers (`handleGenerateImage`, `handleGeneratePrompt`, etc.) — they stay callable when flag is true.

Remove only truly dead code: unused imports in [`SlideDeck.tsx`](src/components/SlideDeck.tsx) (`generateImageFromPrompt` import with no usage).

---

## Code Preservation Policy

| Location | Policy |
|----------|--------|
| Backend service functions | **Keep all** — no deletions in `imageGeneration.ts`, `slideGeneration.ts` |
| Backend route handlers | **Keep full bodies** — add 3-line guard at top only |
| Frontend service functions | **Keep** `generateImageFromPrompt`, `generatePrompt`, `uploadImageToStorage` |
| Frontend SlideCard handlers | **Keep** — gate UI rendering, not function definitions |
| Shared constants/models | **Keep** `MODEL_IMAGE_GENERATION`, `STYLE_GUIDELINES` |
| Shared promptBuilders | **Keep all** including `buildSingleSlideImagePromptSystemInstructions` |
| Model mapping + pricing | **Keep** `image-generation`, `image-prompt` entries and pricing row |
| `shared/types.ts` | **No changes** |

---

## File-by-File Changes (ordered checklist)

### 1. Shared — [`shared/constants.ts`](shared/constants.ts)
- [ ] Add `IMAGE_GENERATION_ENABLED = false` with re-enable comment
- [ ] Add cost-policy comment: active path uses Flash + search when flag is false
- [ ] **Keep** `MODEL_IMAGE_GENERATION`, `STYLE_GUIDELINES` unchanged

### 2. Shared — [`src/constants.ts`](src/constants.ts)
- [ ] Re-export `IMAGE_GENERATION_ENABLED`

### 3. Shared — [`shared/types.ts`](shared/types.ts), [`shared/promptBuilders.ts`](shared/promptBuilders.ts)
- [ ] **No changes**

### 4. Backend — [`functions/src/index.ts`](functions/src/index.ts)
- [ ] Import `IMAGE_GENERATION_ENABLED` from `@shared/constants`
- [ ] Add early-403 guard as **first logic** in `/generate-image` (L275+) and `/generate-prompt` (L399+)
- [ ] **Leave all existing handler code below guard untouched**
- [ ] Verify `/search-images` and `/download-images-zip` untouched

### 5. Backend — [`functions/src/services/imageGeneration.ts`](functions/src/services/imageGeneration.ts)
- [ ] **No changes** (all functions preserved)

### 6. Backend — [`functions/src/services/slideGeneration.ts`](functions/src/services/slideGeneration.ts)
- [ ] **No changes** (`generateImagePromptsForSingleSlide` preserved)

### 7. Backend — [`functions/src/services/modelMappingService.ts`](functions/src/services/modelMappingService.ts)
- [ ] **No changes**

### 8. Backend — [`functions/src/utils/initializePricing.ts`](functions/src/utils/initializePricing.ts)
- [ ] **No changes**

### 9. Frontend — [`src/components/SlideCard.tsx`](src/components/SlideCard.tsx)
- [ ] Import `IMAGE_GENERATION_ENABLED` from `../constants`
- [ ] Wrap generate-mode UI blocks in `{IMAGE_GENERATION_ENABLED && (...)}`
- [ ] When flag false: render search-only footer (single Search button, search results strip, modal)
- [ ] **Keep** all generate handlers and state — used when flag true
- [ ] Default `imageMode` to `'search'` (already is) — moot when toggle hidden

### 10. Frontend — [`src/components/SlideDeck.tsx`](src/components/SlideDeck.tsx)
- [ ] Remove unused import `generateImageFromPrompt` (L5) only

### 11. Frontend — [`src/components/ImageViewerModal.tsx`](src/components/ImageViewerModal.tsx)
- [ ] **No changes required**

### 12. Frontend — [`src/services/geminiService.ts`](src/services/geminiService.ts)
- [ ] **No changes** — keep `generateImageFromPrompt`, `generatePrompt`

### 13. Frontend — [`src/services/projectService.ts`](src/services/projectService.ts)
- [ ] **No changes** — keep `uploadImageToStorage`

### 14. Frontend — [`src/components/Dashboard.tsx`](src/components/Dashboard.tsx)
- [ ] Remove `formatCost()` helper (L132–141)
- [ ] Remove cost `<span>` blocks (L443–448, L484–489)

### 15. Marketing — [`src/components/landing/FAQ.tsx`](src/components/landing/FAQ.tsx)
- [ ] Replace L77–78 answer with search-based copy (see prior plan text)

### 16. Marketing — [`src/components/landing/Features.tsx`](src/components/landing/Features.tsx)
- [ ] **No changes**

### 17. Docs — [`README.md`](README.md)
- [ ] Update Image Workflow section to describe search-only as **current** mode
- [ ] Document `IMAGE_GENERATION_ENABLED` flag and that `/generate-*` return 403 when false
- [ ] Keep API docs for `/generate-image` and `/generate-prompt` with "(disabled when flag false)" note

---

## Deployment Steps

1. **Build functions:** `cd functions && npm run build`
2. **Deploy functions:** `firebase deploy --only functions` (project: `ai-slide-architect-9de88`)
3. **Smoke test:**
   - `POST /generate-image` → **403** `FEATURE_DISABLED`
   - `POST /generate-prompt` → **403** `FEATURE_DISABLED`
   - `POST /search-images` → 200
4. **Deploy frontend:** Vercel production
5. **Prefer functions-first** deploy order

---

## Test Checklist (manual)

### Core flow (flag false)
- [ ] No Search/Generate toggle, Visual Idea, aspect ratio, or legacy gen strip visible
- [ ] Search Images → select → backgroundImage set → modal → zip download
- [ ] Export PPTX succeeds

### Guarded endpoints
- [ ] `POST /generate-image` → **403** `{ code: "FEATURE_DISABLED" }`
- [ ] `POST /generate-prompt` → **403** `{ code: "FEATURE_DISABLED" }`

### Data preservation
- [ ] Existing deck with `imagePrompts` in Firestore → prompts **still in Firestore** (verify in console); not shown in UI
- [ ] Existing `source: 'generated'` images → hidden in UI; still in Firestore

### Re-enable smoke (local only, optional pre-merge)
- [ ] Set flag `true` locally → Visual Idea UI appears → endpoints return 200 (do not deploy true to prod)

### Marketing / Dashboard
- [ ] Dashboard: no `totalCost`
- [ ] FAQ: search-based images copy

### Regression
- [ ] Slide generation completes
- [ ] OCR `/extract-text` works
- [ ] Share preview loads

---

## Estimated Diff Size

| Area | Size | Notes |
|------|------|-------|
| `SlideCard.tsx` | **M** | ~80–120 lines changed (conditional wraps, search-only branch) — not mass deletion |
| `index.ts` | **S** | ~20 lines added (two guards + import) |
| `shared/constants.ts` + `src/constants.ts` | **S** | ~8 lines |
| Dashboard + FAQ + README | **S** | ~25 lines |
| Backend services | **None** | Preserved |
| **Overall PR** | **M** | ~150–250 lines changed |

---

## Exit Criteria

- [ ] No client path triggers AI image gen or prompt gen **while flag is false**
- [ ] `/generate-image` and `/generate-prompt` return **403** when flag is false
- [ ] Search-images flow works end-to-end
- [ ] FAQ describes search-based images only
- [ ] `totalCost` not shown on Dashboard
- [ ] All image-gen code, prompts in Firestore, and re-enable flag in place
- [ ] Deployed to production (Vercel + Firebase Functions)

---

## Implementation Order

1. Add `IMAGE_GENERATION_ENABLED` to `shared/constants.ts` + re-export
2. Add 403 guards to `functions/src/index.ts` (two handlers)
3. `functions` build + emulator smoke test (403 + search)
4. Gate SlideCard UI + search-only branch
5. Dashboard + FAQ + README
6. Manual test checklist
7. Deploy functions → frontend
