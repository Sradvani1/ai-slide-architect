import * as admin from 'firebase-admin';
import { FieldValue } from 'firebase-admin/firestore';
import * as crypto from 'crypto';
import type { Slide, ProjectData, GeneratedImage, AttributionSource } from '@shared/types';
import { isPubliclyListable, getAttribution } from '@shared/types';
import { deriveThumbnailUrl, incrementRemixCount } from './publicDeckService';
import { getOwnerDisplayName } from '../utils/ownerDisplayName';

const db = admin.firestore();

export const DECK_NOT_AVAILABLE = 'This deck is not available';

export const assertPreviewable = (project: ProjectData): void => {
    if (!isPubliclyListable(project)) {
        throw new Error(DECK_NOT_AVAILABLE);
    }
};

const sanitizeSearchImage = (img: GeneratedImage): GeneratedImage => ({
    id: img.id,
    url: img.url,
    thumbnailUrl: img.thumbnailUrl,
    source: img.source,
    aspectRatio: img.aspectRatio,
    createdAt: img.createdAt,
});

const sanitizeSlideForPreview = (slide: Slide): Slide => {
    const searchImages = (slide.generatedImages || [])
        .filter(img => img.source === 'search')
        .map(sanitizeSearchImage);

    const sanitized: Slide = {
        id: slide.id,
        sortOrder: slide.sortOrder,
        title: slide.title,
        content: slide.content,
        speakerNotes: '',
        layout: slide.layout,
        aspectRatio: slide.aspectRatio,
    };

    if (searchImages.length > 0) {
        sanitized.generatedImages = searchImages;
    }

    return sanitized;
};

const fetchProjectWithSlides = async (ownerId: string, projectId: string) => {
    const projectRef = db.collection('users').doc(ownerId).collection('projects').doc(projectId);
    const projectSnap = await projectRef.get();
    if (!projectSnap.exists) {
        throw new Error(DECK_NOT_AVAILABLE);
    }
    const projectData = projectSnap.data() as ProjectData;
    const slidesSnap = await projectRef.collection('slides').orderBy('sortOrder', 'asc').get();
    const slides = slidesSnap.docs.map(doc => doc.data() as Slide);
    return { projectData, slides, projectRef };
};

export const createShareLink = async (ownerId: string, projectId: string) => {
    const { projectData, projectRef } = await fetchProjectWithSlides(ownerId, projectId);

    const existingToken = (projectData as ProjectData & { shareToken?: string }).shareToken;
    if (existingToken) {
        const shareRef = db.collection('shares').doc(existingToken);
        const shareSnap = await shareRef.get();
        if (!shareSnap.exists) {
            await shareRef.set({
                token: existingToken,
                ownerId,
                projectId,
                createdAt: FieldValue.serverTimestamp(),
                lastClaimedAt: null,
                claimCount: 0
            });
        }
        return { token: existingToken };
    }

    const token = crypto.randomUUID();
    const shareRef = db.collection('shares').doc(token);

    await shareRef.set({
        token,
        ownerId,
        projectId,
        createdAt: FieldValue.serverTimestamp(),
        lastClaimedAt: null,
        claimCount: 0
    });

    await projectRef.update({
        shareToken: token,
        shareCreatedAt: FieldValue.serverTimestamp()
    });

    return { token };
};

const getAttributionForPreview = (
    projectData: ProjectData
): { parent?: AttributionSource; root?: AttributionSource } => getAttribution(projectData);

const getCountsForPreview = async (token: string): Promise<{ viewCount: number; remixCount: number }> => {
    try {
        const indexSnap = await db.collection('publicDecks').doc(token).get();
        if (!indexSnap.exists) return { viewCount: 0, remixCount: 0 };
        const data = indexSnap.data() as { viewCount?: unknown; remixCount?: unknown };
        return {
            viewCount: typeof data.viewCount === 'number' ? data.viewCount : 0,
            remixCount: typeof data.remixCount === 'number' ? data.remixCount : 0,
        };
    } catch {
        return { viewCount: 0, remixCount: 0 };
    }
};

export const getSharePreview = async (token: string) => {
    const shareRef = db.collection('shares').doc(token);
    const shareSnap = await shareRef.get();
    if (!shareSnap.exists) {
        throw new Error(DECK_NOT_AVAILABLE);
    }
    const shareData = shareSnap.data() as { ownerId: string; projectId: string };

    const [{ projectData, slides }, ownerSnap] = await Promise.all([
        fetchProjectWithSlides(shareData.ownerId, shareData.projectId),
        db.collection('users').doc(shareData.ownerId).get()
    ]);

    assertPreviewable(projectData);

    const ownerData = ownerSnap.exists ? (ownerSnap.data() as { displayName?: string; email?: string }) : undefined;
    const ownerName = getOwnerDisplayName(ownerData);

    const thumbnailUrl = deriveThumbnailUrl(slides);
    const counts = await getCountsForPreview(token);
    const { parent, root } = getAttributionForPreview(projectData);

    return {
        ownerName,
        project: {
            title: projectData.title,
            topic: projectData.topic,
            gradeLevel: projectData.gradeLevel,
            subject: projectData.subject,
        },
        slides: slides.map(sanitizeSlideForPreview),
        viewCount: counts.viewCount,
        remixCount: counts.remixCount,
        isPublished: projectData.isPublished === true,
        ...(parent ? { parent } : {}),
        ...(root ? { root } : {}),
        ...(thumbnailUrl ? { thumbnailUrl } : {}),
    };
};

const sanitizeSlideForRemix = (slide: Slide): Slide => {
    const {
        generatedImages,
        backgroundImage: _backgroundImage,
        imagePrompts: _imagePrompts,
        currentPromptId: _currentPromptId,
        promptGenerationState: _promptGenerationState,
        promptGenerationError: _promptGenerationError,
        promptRequestId: _promptRequestId,
        ...rest
    } = slide;

    // Only search-sourced images are part of the public artifact.
    const searchImages = (generatedImages || []).filter(img => img.source === 'search');
    return {
        ...rest,
        ...(searchImages.length > 0 ? { generatedImages: searchImages } : {})
    };
};

const copyProjectToUser = async (
    projectData: ProjectData,
    slides: Slide[],
    claimantId: string,
    attribution: { parent: AttributionSource; root: AttributionSource }
) => {
    const projectRef = db.collection('users').doc(claimantId).collection('projects').doc();
    const {
        userId: _userId,
        createdAt: _createdAt,
        updatedAt: _updatedAt,
        publishedAt: _publishedAt,
        shareToken: _shareToken,
        shareCreatedAt: _shareCreatedAt,
        remixedFrom: _remixedFrom,
        parent: _parent,
        root: _root,
        isPublished: _isPublished,
        files: _files,
        researchContent: _researchContent,
        totalCost: _totalCost,
        textInputTokens: _textInputTokens,
        textOutputTokens: _textOutputTokens,
        imageInputTokens: _imageInputTokens,
        imageOutputTokens: _imageOutputTokens,
        sources,
        ...rest
    } = projectData as ProjectData & {
        userId?: string;
        createdAt?: unknown;
        updatedAt?: unknown;
    };

    // File sources reference the original owner's uploads; keep only web URLs.
    const sanitizedSources = Array.isArray(sources)
        ? sources.filter(source => typeof source === 'string' && !source.trim().startsWith('File:'))
        : undefined;

    await projectRef.set({
        ...rest,
        ...(sanitizedSources && sanitizedSources.length > 0 ? { sources: sanitizedSources } : {}),
        userId: claimantId,
        status: 'completed',
        isPublished: false,
        generationProgress: null,
        generationPhase: null,
        generationMessage: null,
        generationError: null,
        generationRequestId: null,
        generationJobId: null,
        generationStartedAt: null,
        generationCompletedAt: null,
        parent: attribution.parent,
        root: attribution.root,
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp()
    });

    const batches: FirebaseFirestore.WriteBatch[] = [];
    let batch = db.batch();
    let operationCount = 0;

    slides.forEach((slide, index) => {
        const sanitized = sanitizeSlideForRemix(slide);
        const slideId = sanitized.id || crypto.randomUUID();
        const slideRef = projectRef.collection('slides').doc(slideId);
        batch.set(slideRef, {
            ...sanitized,
            id: slideId,
            sortOrder: typeof slide.sortOrder === 'number' ? slide.sortOrder : index,
            updatedAt: FieldValue.serverTimestamp()
        });
        operationCount += 1;

        if (operationCount >= 400) {
            batches.push(batch);
            batch = db.batch();
            operationCount = 0;
        }
    });

    if (operationCount > 0) {
        batches.push(batch);
    }

    for (const currentBatch of batches) {
        await currentBatch.commit();
    }

    return projectRef.id;
};

export const claimShareLink = async (token: string, claimantId: string) => {
    const shareRef = db.collection('shares').doc(token);
    const shareSnap = await shareRef.get();
    if (!shareSnap.exists) {
        throw new Error(DECK_NOT_AVAILABLE);
    }
    const shareData = shareSnap.data() as { ownerId: string; projectId: string };

    const claimRef = shareRef.collection('claims').doc(claimantId);
    const PENDING_CLAIM_TTL_MS = 2 * 60 * 1000;

    // Claim the copy slot transactionally: concurrent requests see "pending"
    // instead of each creating a duplicate project.
    const claimState = await db.runTransaction(async (tx) => {
        const snap = await tx.get(claimRef);
        if (snap.exists) {
            const data = snap.data() as { newProjectId?: string; claimedAt?: { toMillis?: () => number } };
            if (data.newProjectId) {
                return { existingProjectId: data.newProjectId };
            }
            const claimedMs = typeof data.claimedAt?.toMillis === 'function' ? data.claimedAt.toMillis() : 0;
            if (Date.now() - claimedMs < PENDING_CLAIM_TTL_MS) {
                return { busy: true };
            }
        }
        tx.set(claimRef, {
            userId: claimantId,
            claimedAt: FieldValue.serverTimestamp(),
            status: 'pending'
        });
        return {};
    });

    if ('existingProjectId' in claimState && claimState.existingProjectId) {
        return { projectId: claimState.existingProjectId, alreadyClaimed: true };
    }
    if ('busy' in claimState && claimState.busy) {
        throw new Error('A copy of this deck is already being created. Please try again in a minute.');
    }

    const { projectData, slides } = await fetchProjectWithSlides(shareData.ownerId, shareData.projectId);

    assertPreviewable(projectData);

    const [sourceOwnerSnap] = await Promise.all([
        db.collection('users').doc(shareData.ownerId).get(),
    ]);
    const sourceOwnerData = sourceOwnerSnap.exists
        ? (sourceOwnerSnap.data() as { displayName?: string; email?: string })
        : undefined;
    const sourceAuthorName = getOwnerDisplayName(sourceOwnerData);

    // Parent is the deck being claimed; root is inherited so credit travels N hops.
    const sourceAttribution = getAttribution(projectData);
    const parent: AttributionSource = {
        shareToken: token,
        title: projectData.title,
        ...(sourceAuthorName ? { authorName: sourceAuthorName } : {}),
    };
    const root: AttributionSource = sourceAttribution.root?.shareToken
        ? sourceAttribution.root
        : parent;

    let newProjectId: string;
    try {
        newProjectId = await copyProjectToUser(projectData, slides, claimantId, { parent, root });
    } catch (error) {
        // Release the pending claim so the user can try again.
        await claimRef.delete().catch(() => undefined);
        throw error;
    }

    await Promise.all([
        claimRef.set({
            userId: claimantId,
            newProjectId,
            status: 'complete',
            completedAt: FieldValue.serverTimestamp()
        }, { merge: true }),
        shareRef.set({
            claimCount: FieldValue.increment(1),
            lastClaimedAt: FieldValue.serverTimestamp()
        }, { merge: true })
    ]);

    // Credit direct parent and original starter (no-op if unpublished / missing index).
    incrementRemixCount(token);
    if (root.shareToken !== token) {
        incrementRemixCount(root.shareToken);
    }

    return { projectId: newProjectId, alreadyClaimed: false };
};
