import * as admin from 'firebase-admin';
import { FieldValue } from 'firebase-admin/firestore';
import { getAiClient } from '../utils/geminiClient';
import { buildResearchSystemPrompt, buildResearchUserPrompt, buildSlideDeckSystemPrompt, buildSlideDeckUserPrompt } from '@shared/promptBuilders';
import { retryWithBackoff, extractFirstJsonArray } from '@shared/utils/retryLogic';
import { validateSlideStructure } from '@shared/utils/validation';
import { DEFAULT_BULLETS_PER_SLIDE, MODEL_SLIDE_GENERATION } from '@shared/constants';
import { SLIDES_SCHEMA } from '@shared/schemas';
import { Slide, ProjectData } from '@shared/types';
import { GeminiError } from '@shared/errors';
import { getErrorMessage } from '@shared/utils/errorMessage';
import { generateImagePrompts } from './imageGeneration';
import { recordUsage } from './usageEventsService';
import { safeFetch } from '../utils/safeFetch';

type ResearchResult = {
    researchContent: string;
    rawResearchContent: string;
    sources: string[];
    searchEntryPoint?: any;
    webSearchQueries?: string[];
    inputTokens: number;
    outputTokens: number;
};

type GenerationResult = {
    slides: Slide[];
    inputTokens: number;
    outputTokens: number;
    warnings: string[];
};

type SlideGenerationTracking = {
    baseRequestId: string;
    userId: string;
    projectId: string;
};

function extractGroundingData(groundingMetadata: any): {
    sources: Array<{ uri: string; title?: string }>;
    searchEntryPoint?: any;
    webSearchQueries?: string[];
} {
    const sources: Array<{ uri: string; title?: string }> = [];
    let searchEntryPoint = undefined;
    let webSearchQueries = undefined;

    if (groundingMetadata) {
        searchEntryPoint = groundingMetadata.searchEntryPoint?.renderedContent;
        webSearchQueries = groundingMetadata.webSearchQueries;

        if (groundingMetadata.groundingChunks) {
            groundingMetadata.groundingChunks.forEach((chunk: any) => {
                if (chunk.web?.uri) {
                    sources.push({
                        uri: chunk.web.uri,
                        title: chunk.web.title
                    });
                }
            });
        }
    }

    return { sources, searchEntryPoint, webSearchQueries };
}

/**
 * Resolve grounding redirect wrappers (e.g. vertexaisearch.../grounding-api-redirect/...)
 * to canonical publisher URLs by walking the redirect chain with HEAD requests.
 * Best-effort: any failure keeps the original URI. Plain HTTPS only (no billed APIs),
 * bounded by a per-source timeout, all sources resolved in parallel for minimal latency.
 */
async function resolveRedirectUrl(url: string, timeoutMs = 5000): Promise<string> {
    try {
        const { finalUrl } = await safeFetch(url, { timeoutMs, maxBytes: 1024 * 1024, discardBody: true });
        return finalUrl && finalUrl !== url ? finalUrl : url;
    } catch {
        return url;
    }
}

async function resolveGroundingUrls(
    sources: Array<{ uri: string; title?: string }>
): Promise<Array<{ uri: string; title?: string }>> {
    return Promise.all(sources.map(async (source) => {
        if (!source.uri || !/^https?:\/\//i.test(source.uri)) return source;
        const uri = await resolveRedirectUrl(source.uri);
        return uri === source.uri ? source : { ...source, uri };
    }));
}

function applyGroundingCitations(
    text: string,
    groundingSupports: Array<{ segment?: { startIndex?: number; endIndex?: number }; groundingChunkIndices?: number[] }>
): string {
    if (!text || groundingSupports.length === 0) {
        return text;
    }

    const isWordChar = (value: string) => /[A-Za-z0-9]/.test(value);
    const isBoundaryChar = (value: string) => /\s|[.,;:!?)]/.test(value);
    const isSentenceTerminator = (value: string) => /[.!?]/.test(value);

    const supports = groundingSupports
        .filter(support => typeof support.segment?.endIndex === 'number' && Array.isArray(support.groundingChunkIndices))
        .sort((a, b) => (b.segment?.endIndex || 0) - (a.segment?.endIndex || 0));

    let annotated = text;
    supports.forEach(support => {
        const endIndex = support.segment?.endIndex;
        if (endIndex === undefined) return;

        const indices = (support.groundingChunkIndices || []).filter(index => Number.isInteger(index) && index >= 0);
        if (indices.length === 0) return;

        const citationString = `${indices.map(index => `[${index + 1}]`).join(' ')} `;
        let safeEndIndex = Math.min(endIndex, annotated.length);
        if (safeEndIndex > 0 && safeEndIndex < annotated.length) {
            let scanIndex = safeEndIndex;
            while (scanIndex < annotated.length && !isSentenceTerminator(annotated[scanIndex])) {
                scanIndex += 1;
            }
            if (scanIndex < annotated.length) {
                safeEndIndex = scanIndex + 1;
            } else {
                const prevChar = annotated[safeEndIndex - 1];
                const nextChar = annotated[safeEndIndex];
                if (isWordChar(prevChar) && isWordChar(nextChar)) {
                    let boundaryIndex = safeEndIndex;
                    while (boundaryIndex < annotated.length && !isBoundaryChar(annotated[boundaryIndex])) {
                        boundaryIndex += 1;
                    }
                    if (boundaryIndex < annotated.length) {
                        safeEndIndex = boundaryIndex;
                    }
                }
            }
        }
        annotated = `${annotated.slice(0, safeEndIndex)}${citationString}${annotated.slice(safeEndIndex)}`;
    });

    return annotated;
}

async function performUnifiedResearch(
    topic: string,
    gradeLevel: string,
    subject: string,
    sourceMaterial: string,
    useWebSearch: boolean,
    trackingContext: { userId: string; projectId: string },
    additionalInstructions?: string,
    uploadedFileNames?: string[]
): Promise<ResearchResult> {
    const model = MODEL_SLIDE_GENERATION;
    const config: any = {};

    if (useWebSearch) {
        config.tools = [{ googleSearch: {} }];
    }

    const researchSystemPrompt = buildResearchSystemPrompt();
    const researchUserPrompt = buildResearchUserPrompt(
        topic,
        subject,
        gradeLevel,
        sourceMaterial,
        useWebSearch,
        additionalInstructions
    );

    const result = await retryWithBackoff(() => getAiClient().models.generateContent({
        model,
        contents: [{ role: 'user', parts: [{ text: researchUserPrompt }] }],
        config: {
            ...config,
            systemInstruction: { parts: [{ text: researchSystemPrompt }] }
        }
    }));

    const candidates = result.candidates;
    const researchContent = candidates?.[0]?.content?.parts?.[0]?.text || "";

    if (!researchContent) {
        throw new GeminiError("Empty response from research API", 'API_ERROR', true);
    }

    const inputTokens = result.usageMetadata?.promptTokenCount || 0;
    const outputTokens = result.usageMetadata?.candidatesTokenCount || 0;

    await recordUsage({
        userId: trackingContext.userId,
        projectId: trackingContext.projectId,
        operationKey: 'slide-research',
        inputTokens,
        outputTokens
    });

    const groundingMetadata = candidates?.[0]?.groundingMetadata;
    const { sources: groundingSources, searchEntryPoint, webSearchQueries } = extractGroundingData(groundingMetadata);
    const resolvedGroundingSources = await resolveGroundingUrls(groundingSources);
    const unresolved = resolvedGroundingSources.filter(s => /grounding-api-redirect/.test(s.uri)).length;
    if (unresolved > 0) {
        console.warn(`[performUnifiedResearch] ${unresolved} grounding URL(s) kept redirect wrappers (resolution failed, using originals).`);
    }
    const groundingSupports = groundingMetadata?.groundingSupports || [];

    // Diagnostic: Log when web search was enabled but model didn't use it
    if (useWebSearch && groundingSources.length === 0) {
        console.warn(
            `[performUnifiedResearch] WARNING: Web search was enabled but model returned no grounding sources. ` +
            `webSearchQueries=${webSearchQueries?.length || 0}, hasGroundingMetadata=${!!groundingMetadata}`
        );
    }

    const orderedSources = getOrderedSources(
        resolvedGroundingSources,
        uploadedFileNames,
        sourceMaterial
    ) || [];
    const annotatedResearchContent = applyGroundingCitations(researchContent, groundingSupports);

    return {
        researchContent: annotatedResearchContent,
        rawResearchContent: researchContent,
        sources: orderedSources,
        searchEntryPoint,
        webSearchQueries,
        inputTokens,
        outputTokens
    };
}

async function performSlideGeneration(
    topic: string,
    gradeLevel: string,
    subject: string,
    numSlides: number,
    researchContent: string,
    trackingContext: { userId: string; projectId: string },
    additionalInstructions?: string,
    bulletsPerSlide?: number
): Promise<GenerationResult> {
    const systemPrompt = buildSlideDeckSystemPrompt();
    const userPrompt = buildSlideDeckUserPrompt(
        topic,
        subject,
        gradeLevel,
        numSlides,
        bulletsPerSlide || DEFAULT_BULLETS_PER_SLIDE,
        researchContent,
        additionalInstructions
    );

    const model = MODEL_SLIDE_GENERATION;
    const config: any = {
        responseMimeType: "application/json",
        responseSchema: SLIDES_SCHEMA
    };

    const result = await retryWithBackoff(() => getAiClient().models.generateContent({
        model,
        contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
        config: {
            ...config,
            systemInstruction: { parts: [{ text: systemPrompt }] }
        }
    }));

    const candidates = result.candidates;
    const text = candidates?.[0]?.content?.parts?.[0]?.text;

    if (!text) {
        throw new GeminiError("Empty response from AI model", 'API_ERROR', true);
    }

    const inputTokens = result.usageMetadata?.promptTokenCount || 0;
    const outputTokens = result.usageMetadata?.candidatesTokenCount || 0;

    await recordUsage({
        userId: trackingContext.userId,
        projectId: trackingContext.projectId,
        operationKey: 'slide-generation',
        inputTokens,
        outputTokens
    });

    let slides: any[];
    try {
        slides = extractFirstJsonArray(text);
    } catch (e: unknown) {
        throw new GeminiError("Failed to parse JSON from model response", 'INVALID_REQUEST', false, { responseText: text });
    }

    const warnings: string[] = [];
    slides.forEach((slide, idx) => {
        const errors = validateSlideStructure(slide, idx);
        if (errors.length > 0) {
            warnings.push(...errors);
        }
    });

    const normalizedSlides: Slide[] = slides.map((s, i) => {
        const slideId = `slide-${Date.now()}-${i}`;

        return {
            ...s,
            id: slideId,
            sortOrder: i,
            content: Array.isArray(s.content) ? s.content : [String(s.content)],
            speakerNotes: s.speakerNotes || '',
            imagePrompts: [],
            currentPromptId: null
        };
    });

    return {
        slides: normalizedSlides,
        inputTokens,
        outputTokens,
        warnings
    };
}




/**
 * Extract file names from source material string
 */
function extractFileNamesFromSourceMaterial(sourceMaterial: string): string[] {
    if (!sourceMaterial) return [];

    // Pattern matches "File: filename" at start of line
    const filePattern = /(?:^|\n)File:\s*(.+?)(?:\n|$)/gm;
    const matches = sourceMaterial.matchAll(filePattern);
    const fileNames: string[] = [];

    for (const match of matches) {
        if (match[1]) {
            fileNames.push(match[1].trim());
        }
    }

    return fileNames;
}

/**
 * Combine and deduplicate sources
 */
function getOrderedSources(
    groundingSources: Array<{ uri: string; title?: string }>,
    uploadedFileNames?: string[],
    sourceMaterial?: string
): string[] | undefined {
    const allSources: string[] = [];

    // 1. Add grounding sources (Web) in original order
    groundingSources.forEach(s => {
        if (s.uri) {
            allSources.push(s.uri);
        }
    });

    // Use uploadedFileNames if available, otherwise fallback to extraction
    const fileNames = (uploadedFileNames && uploadedFileNames.length > 0)
        ? uploadedFileNames
        : extractFileNamesFromSourceMaterial(sourceMaterial || "");
    fileNames.forEach(f => {
        if (f && f.trim()) {
            allSources.push(`File: ${f.trim()}`);
        }
    });

    return allSources.length > 0 ? allSources : undefined;
}

async function updateProjectWithRetry(
    projectRef: admin.firestore.DocumentReference,
    data: Record<string, unknown>,
    attempts: number = 3
): Promise<void> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= attempts; attempt++) {
        try {
            await projectRef.update(data);
            return;
        } catch (error: unknown) {
            lastError = error;
            if (attempt >= attempts) {
                throw error;
            }
            const delayMs = 250 * attempt;
            await new Promise(resolve => setTimeout(resolve, delayMs));
        }
    }
    throw lastError;
}

export async function generateSlidesAndUpdateFirestore(
    projectRef: admin.firestore.DocumentReference,
    topic: string,
    gradeLevel: string,
    subject: string,
    sourceMaterial: string,
    numSlides: number,
    useWebSearch: boolean,
    tracking: SlideGenerationTracking,
    additionalInstructions?: string,
    bulletsPerSlide?: number,
    uploadedFileNames?: string[]
): Promise<void> {
    const db = admin.firestore();
    const shouldUseWebSearch = useWebSearch || (!sourceMaterial && (!uploadedFileNames || uploadedFileNames.length === 0));
    const maxGenerationRetries = 3;
    let researchResult: ResearchResult | null = null;
    let generationResult: GenerationResult | null = null;
    const baseTracking = {
        userId: tracking.userId,
        projectId: tracking.projectId
    };

    try {
        // Update: Generation started
        await projectRef.update({
            status: 'generating',
            generationProgress: 0,
            generationPhase: 'research',
            generationMessage: 'Starting your deck',
            generationStartedAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp()
        });

        await updateProjectWithRetry(projectRef, {
            generationProgress: 10,
            generationPhase: 'research',
            generationMessage: 'Researching your topic',
            updatedAt: FieldValue.serverTimestamp()
        });

        // Step 1: Unified research phase
        researchResult = await performUnifiedResearch(
            topic,
            gradeLevel,
            subject,
            sourceMaterial,
            shouldUseWebSearch,
            baseTracking,
            additionalInstructions,
            uploadedFileNames
        );

        await updateProjectWithRetry(projectRef, {
            generationProgress: 50,
            generationPhase: 'drafting',
            generationMessage: 'Drafting slide content',
            sources: researchResult.sources || [],
            researchContent: researchResult.researchContent,
            updatedAt: FieldValue.serverTimestamp()
        });

        // Step 2: Generate slides (auto-retry using saved research)
        for (let attempt = 1; attempt <= maxGenerationRetries; attempt++) {
            try {
                generationResult = await performSlideGeneration(
                    topic,
                    gradeLevel,
                    subject,
                    numSlides,
                    researchResult.rawResearchContent,
                    baseTracking,
                    additionalInstructions,
                    bulletsPerSlide
                );
                break;
            } catch (error: unknown) {
                if (attempt >= maxGenerationRetries) {
                    throw error;
                }
                const delayMs = 1000 * attempt;
                console.warn(`Generation attempt ${attempt} failed, retrying in ${delayMs}ms...`, getErrorMessage(error));
                await new Promise(resolve => setTimeout(resolve, delayMs));
            }
        }

        if (!generationResult) {
            throw new GeminiError("Generation failed after retries", 'API_ERROR', false);
        }

        // Write slides to subcollection. Deletes and writes share one batch so a
        // retry/regeneration can never leave two slide sets behind.
        const slidesCollectionRef = projectRef.collection('slides');
        const existingSlides = await slidesCollectionRef.get();

        // Guard against a superseded request overwriting a newer generation.
        const currentSnap = await projectRef.get();
        if (!currentSnap.exists || currentSnap.get('generationRequestId') !== tracking.baseRequestId) {
            console.warn(`[slideGeneration] Request ${tracking.baseRequestId} superseded; skipping slide write.`);
            return;
        }

        const WRITE_BATCH_LIMIT = 450;
        let pendingDeletes = existingSlides.docs;
        while (pendingDeletes.length + generationResult.slides.length > WRITE_BATCH_LIMIT) {
            const chunk = pendingDeletes.slice(0, WRITE_BATCH_LIMIT);
            const deleteBatch = db.batch();
            chunk.forEach(docSnap => deleteBatch.delete(docSnap.ref));
            await deleteBatch.commit();
            pendingDeletes = pendingDeletes.slice(chunk.length);
        }

        const batch = db.batch();

        pendingDeletes.forEach(docSnap => batch.delete(docSnap.ref));

        generationResult.slides.forEach((slide, index) => {
            const slideId = slide.id || `slide-${Date.now()}-${index}`;
            const slideRef = slidesCollectionRef.doc(slideId);
            // Destructure to explicitly exclude promptGenerationState and promptGenerationError
            // These fields should only be set when user triggers generation
            const { promptGenerationState, promptGenerationError, ...slideWithoutState } = slide;
            const slideData: any = {
                ...slideWithoutState,
                id: slideId,
                sortOrder: typeof slide.sortOrder === 'number' ? slide.sortOrder : index,
                imagePrompts: [],
                updatedAt: FieldValue.serverTimestamp()
            };
            batch.set(slideRef, slideData);
        });

        await batch.commit();
        await updateProjectWithRetry(projectRef, {
            generationProgress: 90,
            generationPhase: 'finalizing',
            generationMessage: 'Finalizing your slide deck',
            updatedAt: FieldValue.serverTimestamp()
        });

        // Note: Image prompt generation is now user-triggered per slide
        // No automatic generation after slide creation

        // Update: Complete (100%) - only if this request is still the current one.
        const finalSnap = await projectRef.get();
        if (!finalSnap.exists || finalSnap.get('generationRequestId') !== tracking.baseRequestId) {
            console.warn(`[slideGeneration] Request ${tracking.baseRequestId} superseded; skipping completion update.`);
            return;
        }

        let sourcesToWrite = researchResult.sources || [];
        if (sourcesToWrite.length === 0) {
            const existingSnapshot = await projectRef.get();
            const existingSources = existingSnapshot.get('sources');
            if (Array.isArray(existingSources) && existingSources.length > 0) {
                sourcesToWrite = existingSources;
            }
        }

        await updateProjectWithRetry(projectRef, {
            status: 'completed',
            generationProgress: 100,
            generationPhase: 'completed',
            generationMessage: 'Your deck is ready',
            sources: sourcesToWrite,
            researchContent: researchResult.researchContent,
            generationCompletedAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp()
        });
    } catch (error: unknown) {
        console.error("Generation error:", getErrorMessage(error));
        try {
            const snap = await projectRef.get();
            if (snap.exists && snap.get('generationRequestId') === tracking.baseRequestId) {
                await projectRef.update({
                    status: 'failed',
                    generationPhase: 'failed',
                    generationMessage: 'Generation failed',
                    generationError: getErrorMessage(error) || "Generation failed",
                    updatedAt: FieldValue.serverTimestamp()
                });
            }
        } catch (updateError: unknown) {
            console.error("CRITICAL: Failed to update project status after generation error:", getErrorMessage(updateError));
        }
        throw error;
    }
}


/**
 * Helper to generate prompts for a single slide and update Firestore
 */
export async function generateImagePromptsForSingleSlide(
    slideRef: admin.firestore.DocumentReference,
    projectData: ProjectData,
    slideData: Slide,
    trackingContext: { userId: string; projectId: string }
): Promise<void> {
    try {
        // Update state to generating
        await slideRef.update({
            promptGenerationState: 'generating',
            updatedAt: FieldValue.serverTimestamp()
        });

        // Generate single prompt
        const result = await generateImagePrompts(
            projectData.topic || '',
            projectData.subject || '',
            projectData.gradeLevel || '',
            slideData.title || '',
            slideData.content || [],
            trackingContext
        );

        // Save the prompt
        if (result.prompts.length > 0) {
            const prompt = result.prompts[0];
            await slideRef.update({
                imagePrompts: [{
                    id: prompt.id,
                    text: prompt.text,
                    inputTokens: prompt.inputTokens,
                    outputTokens: prompt.outputTokens,
                    createdAt: Date.now(),
                    isOriginal: true
                }],
                currentPromptId: prompt.id,
                promptGenerationState: 'completed',
                updatedAt: FieldValue.serverTimestamp()
            });

            console.log(`[PROMPT_GEN] Successfully generated prompt for slide ${slideRef.id}`);
        } else {
            throw new Error('No prompt generated');
        }
    } catch (error: unknown) {
        console.error(`[PROMPT_GEN] Error generating prompt for slide ${slideRef.id}:`, getErrorMessage(error));
        await slideRef.update({
            promptGenerationState: 'failed',
            promptGenerationError: getErrorMessage(error) || 'Failed to generate prompt',
            updatedAt: FieldValue.serverTimestamp()
        });
    }
}

