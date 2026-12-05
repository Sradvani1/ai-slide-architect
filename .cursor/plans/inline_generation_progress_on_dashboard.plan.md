# Inline Generation Progress on Dashboard

## Goal

Replace the full-screen generation progress page with inline "Generating…" status on the dashboard card. User clicks Generate → returns to dashboard immediately. Multiple decks can generate concurrently. Clicking a generating card is a no-op.

## Files Changed

| File | Change |
|---|---|
| `src/components/Editor.tsx` | Navigate to `/` after firing generation, not `/project/:id` |
| `src/components/Dashboard.tsx` | Simplify generating card UI; skip slides subcollection read for generating projects |
| `src/components/SlideDeck.tsx` | Remove full-screen Loader; replace with simple banner for edge case |
| `functions/src/index.ts` | Add concurrency guard to POST `/generate-slides` |

---

## Step 1: Editor.tsx — redirect to dashboard after generation trigger

**File:** `src/components/Editor.tsx`

### 1a. In `handleGenerateSlides` (around line 354)

Replace:

```typescript
navigate(`/project/${newProjectId}`, { replace: true });
```

With:

```typescript
navigate('/', { replace: true });
```

This sends the user back to the dashboard immediately after creating the project doc and firing the generation request. The generation runs independently — the catch handler on `generateSlidesFromDocument()` already writes `status: 'failed'` to Firestore if the POST fails, so no ghost projects.

**Order in the function:** create project doc → navigate to dashboard → fire POST (already fire-and-forget with `.catch()`). No await needed before navigation.

### 1b. No other changes to Editor.tsx

The `onSnapshot` listener on the project doc remains for when a user navigates to an existing project directly (bookmark, etc.). The loading state handling there is fine.

---

## Step 2: Dashboard.tsx — simplify generating card + skip slides fetch

**File:** `src/components/Dashboard.tsx`

### 2a. Slides subcollection: skip for generating projects (lines ~67-69)

Current code does `getDocs(doc.ref, 'slides')` for every project in the snapshot callback. Add a `status !== 'generating'` guard:

```
// Before fetching slides, check status
if (projectData.status !== 'generating') {
    const slidesSnap = await getDocs(collection(doc.ref, 'slides'));
    // ... existing slides mapping ...
}
```

This avoids a Firestore read for every in-progress project (wasteful since slides are being written concurrently and the count is unreliable anyway).

### 2b. Generating card UI (lines ~433-550)

Replace the current generating state block. Currently it renders:
- `<div>` with `opacity-75 cursor-wait pointer-events-none`
- Absolute-positioned pulse border `div`
- `animate-ping` corner dot
- `bg-white/40` overlay overlay

Replace with a single `<div>` (no link wrapper, same as now) that shows:

```
<div className="relative rounded-xl bg-white border border-border-light p-4">
  <div className="flex items-center gap-3">
    <svg className="animate-spin h-5 w-5 text-primary" ... />
    <span className="text-sm text-secondary-text">Generating…</span>
  </div>
  <h3 className="mt-2 font-semibold text-primary-text">{project.title}</h3>
  <div className="flex gap-2 mt-1">
    <span className="badge">{project.subject}</span>
    <span className="badge">{project.gradeLevel}</span>
  </div>
</div>
```

No opacity change, no pulse, no pointer-events change, no delete button, no overlay. The card should look like a normal card with a spinner at the top.

### 2c. Delete button: keep hidden for generating cards (already done)

The delete button is already guarded with `{project.status !== 'generating' && ...}`. No change needed.

### 2d. Remix icon: keep hidden for generating cards (already done)

The remix icon at line ~495 only renders when status is NOT generating and NOT failed. No change needed.

---

## Step 3: SlideDeck.tsx — remove full-screen Loader

**File:** `src/components/SlideDeck.tsx`

### 3a. Remove Loader component (lines ~52-135)

Delete the `Loader` function component entirely. This removes:
- The `displayProgress` animation ticker (lines ~94-110)
- The progress bar rendering (lines ~112-132)
- The phase-to-message mapping (lines ~66-76)

### 3b. Replace Loader usage (line ~593-602)

In the main `SlideDeck` component, where `<Loader />` was rendered when `isLoading` is true, replace with:

```tsx
{isLoading && (
  <div className="text-center py-12">
    <p className="text-secondary-text mb-4">
      This deck is being generated.
    </p>
    <Link
      to="/"
      className="inline-block px-4 py-2 bg-primary text-white rounded-lg hover:bg-primary-dark transition-colors"
    >
      Back to Dashboard
    </Link>
  </div>
)}
```

This handles the edge case where a user navigates directly to a generating project's URL (e.g., bookmark from before the redirect change landed). The `useEffect` that re-navigates to dashboard when status goes to completed still runs, but doesn't need to — user can click "Back to Dashboard" or wait for completion (the existing `useEffect` on line ~218 already handles navigation on completion).

### 3c. Remove unused state

- Remove `displayProgress` and `progressInterval` refs
- Remove `loadDisplayProgress` function
- Remove `isPollingProgress` state if it was only used by the Loader
- Remove `handleRetry` if it was only used by the Loader's retry button (confirm by checking usage)

(Let the existing completed/failed/editor states remain unchanged.)

---

## Step 4: functions/src/index.ts — concurrency guard on POST /generate-slides

**File:** `functions/src/index.ts` (lines ~191-290)

### 4a. Add status check before returning 202

After verifying the project exists and belongs to the user (around line ~232), before writing `generationRequestId`:

```typescript
// Check if generation is already in progress
if (projectDoc.data()?.status === 'generating') {
    res.status(409).json({
        error: 'Slide generation already in progress for this project.'
    });
    return;
}
```

This mirrors the existing pattern in `/generate-prompt` (lines ~479-494). Place it **after** the `projectRef.get()` and project-existence check, but **before** writing `generationRequestId` and returning 202.

### 4b. Should it also burn a rate-limit slot?

No. The rate limiter runs after auth but the 409 check is free (just a read). If we reject early, the rate limiter hasn't incremented yet. This is the right order — reject semantic conflicts before consuming rate-limit capacity.

---

## Dependencies & Risk

| Risk | Mitigation |
|---|---|
| User navigates directly to `/project/:generatingId` via stale bookmark | Step 3 handles this with a simple fallback banner |
| Double-click on Generate button | Already guarded by `isSubmitting` state in Editor.tsx |
| Backend generation writes fail mid-way | Existing catch handler sets `status: 'failed'` (no change) |
| Dashboard re-fetch of generating project's slides fails | Step 2a skips the call entirely for generating status |

## Verification

1. Start a generation → confirm redirect to dashboard within ~200ms
2. Dashboard shows "Generating…" card with spinner for that project
3. Start a second generation → both cards show "Generating…"
4. Complete a deck → card transitions from "Generating…" to clickable completed card in real-time
5. Open a completed deck → editor shows slides normally
6. Navigate directly to `/project/:generatingId` → see fallback banner, click "Back to Dashboard"
7. Send two POSTs for the same project → second gets 409
