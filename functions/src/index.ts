import 'module-alias/register';
import * as functions from 'firebase-functions';
import { onDocumentCreated, onDocumentUpdated, onDocumentDeleted } from 'firebase-functions/v2/firestore';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { defineSecret } from 'firebase-functions/params';
import * as express from 'express';
import * as cors from 'cors';
import * as admin from 'firebase-admin';
import { FieldValue } from 'firebase-admin/firestore';
import * as crypto from 'crypto';
import JSZip = require('jszip');

// Initialize Firebase Admin (must be before middleware)
admin.initializeApp();

// Define the secret for admin user ID
const adminUserIdSecret = defineSecret('ADMIN_USER_ID');
const braveApiKeySecret = defineSecret('BRAVE_API_KEY');

import { verifyAuth, AuthenticatedRequest } from './middleware/auth';
import { rateLimitMiddleware } from './middleware/rateLimiter';
import { createIpRateLimiter } from './middleware/ipRateLimit';
import { generateSlidesAndUpdateFirestore, generateImagePromptsForSingleSlide } from './services/slideGeneration';
import { generateImage, generateImageSearchTerms } from './services/imageGeneration';
import { searchBraveImages } from './services/imageSearch';
import { extractTextFromImage } from './services/imageTextExtraction';
import { createDownloadTokens, resolveDownloadToken } from './services/downloadTokenService';
import { createShareLink, claimShareLink, getSharePreview, DECK_NOT_AVAILABLE } from './services/shareService';
import { upsertPublicDeck, deletePublicDeck, listPublicDecks, incrementViewCount } from './services/publicDeckService';
import { generateSitemapXml } from './services/sitemapService';
import { submitGalleryReport } from './services/galleryReportService';
import { buildCrawlerHtml, buildCrawlerNotFoundHtml, resolveOgImage } from './utils/sharePageMeta';
import { Slide, ProjectData, isGalleryListable } from '@shared/types';
import { DEFAULT_NUM_SLIDES, DEFAULT_BULLETS_PER_SLIDE, IMAGE_GENERATION_ENABLED } from '@shared/constants';
import { sanitizeFilename } from '@shared/utils/filename';
import { initializeModelPricing } from './utils/initializePricing';
import { safeFetch } from './utils/safeFetch';
import { GeminiError, ImageGenError } from '@shared/errors';
import { getErrorMessage } from '@shared/utils/errorMessage';
import { apiKey } from './utils/geminiClient';

const app = express();
app.disable('x-powered-by');
// Trust first proxy so req.ip is derived from X-Forwarded-For in Firebase/Cloud Functions.
app.set('trust proxy', 1);

// CORS: in production allow only known frontend origins; in emulator allow all.
// Add Vercel preview or other origins to the array if needed.
const ALLOWED_ORIGINS: (string | RegExp)[] = [
    /^http:\/\/localhost(:\d+)?$/,       // localhost, any port
    /^http:\/\/127\.0\.0\.1(:\d+)?$/,   // IPv4 loopback
    /^http:\/\/\[::1\](:\d+)?$/,        // IPv6 loopback
    'https://ai-slide-architect.vercel.app',
    'https://slidesedu.org',
    'https://www.slidesedu.org',
    'https://ai-slide-architect-9de88.web.app',
    'https://ai-slide-architect-9de88.firebaseapp.com',
];
const corsOrigin = process.env.FUNCTIONS_EMULATOR ? true : ALLOWED_ORIGINS;
app.use(cors({ origin: corsOrigin }));

// Per-route body limits: big payloads only where they are expected.
const jsonSmall = express.json({ limit: '100kb' });
const jsonSource = express.json({ limit: '8mb' });
const jsonImage = express.json({ limit: '15mb' });
app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
    res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
    res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; base-uri 'none'");
    next();
});

const MAX_DOWNLOAD_IMAGES = 50;
const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
const MAX_IMAGE_BASE64_BYTES = 10 * 1024 * 1024; // 10MB decoded size
const MAX_ZIP_BYTES = 50 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 15000;
const DOWNLOAD_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;

const extensionFromMime = (mimeType: string | null) => {
    if (!mimeType) return 'bin';
    if (mimeType.includes('jpeg')) return 'jpg';
    if (mimeType.includes('png')) return 'png';
    if (mimeType.includes('webp')) return 'webp';
    if (mimeType.includes('gif')) return 'gif';
    return 'bin';
};

const extensionFromUrl = (url: string) => {
    try {
        const pathname = new URL(url).pathname;
        const match = pathname.match(/\.([a-zA-Z0-9]+)$/);
        return match?.[1]?.toLowerCase() || undefined;
    } catch {
        return undefined;
    }
};

const fetchImageBuffer = async (url: string) => {
    const { buffer, contentType } = await safeFetch(url, {
        timeoutMs: DOWNLOAD_TIMEOUT_MS,
        maxBytes: MAX_IMAGE_BYTES,
        contentTypePrefix: 'image/'
    });
    return { buffer, contentType };
};

const isValidShareToken = (token: string) => {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(token);
};

const sharePreviewRateLimit = createIpRateLimiter({
    windowMs: 60 * 1000,
    maxRequests: 60,
    keyPrefix: 'share_preview',
    failOpen: true
});

const galleryRateLimit = createIpRateLimiter({
    windowMs: 60 * 1000,
    maxRequests: 60,
    keyPrefix: 'gallery',
    failOpen: true
});

const galleryReportRateLimit = createIpRateLimiter({
    windowMs: 60 * 60 * 1000,
    maxRequests: 5,
    keyPrefix: 'gallery_report',
    failOpen: true
});

// Routes
// 1. Generate Slides
app.post('/generate-slides', jsonSource, verifyAuth, rateLimitMiddleware, async (req: AuthenticatedRequest, res: express.Response) => {
    try {
        const {
            projectId,
            topic,
            gradeLevel,
            subject,
            sourceMaterial,
            useWebSearch,
            additionalInstructions,
            uploadedFileNames,
            requestId
        } = req.body;

        const numSlides = Math.round(Math.min(10, Math.max(2, Number(req.body.numSlides) || DEFAULT_NUM_SLIDES)));
        const bulletsPerSlide = Math.round(Math.min(6, Math.max(3, Number(req.body.bulletsPerSlide) || DEFAULT_BULLETS_PER_SLIDE)));

        // Basic validation
        if (!topic || !gradeLevel || !subject) {
            res.status(400).json({ error: "Missing required fields: topic, gradeLevel, subject" });
            return;
        }

        if (!projectId) {
            res.status(400).json({ error: "Missing required field: projectId" });
            return;
        }

        if (typeof sourceMaterial === 'string' && Buffer.byteLength(sourceMaterial, 'utf8') > 3 * 1024 * 1024) {
            res.status(400).json({ error: "Source material is too large. Please split it into smaller files." });
            return;
        }

        // Normalize client input before it is persisted into a job document.
        const safeSourceMaterial = typeof sourceMaterial === 'string' ? sourceMaterial : '';
        const safeUploadedFileNames = Array.isArray(uploadedFileNames)
            ? uploadedFileNames.filter((name): name is string => typeof name === 'string').slice(0, 50)
            : [];
        const safeAdditionalInstructions = typeof additionalInstructions === 'string'
            ? additionalInstructions
            : undefined;

        if (!req.user) {
            res.status(401).json({ error: "Unauthorized" });
            return;
        }
        const userId = req.user.uid;
        const db = admin.firestore();
        const projectRef = db.collection('users').doc(userId).collection('projects').doc(projectId);

        // Verify project exists
        const projectDoc = await projectRef.get();
        if (!projectDoc.exists) {
            res.status(404).json({ error: "Project not found" });
            return;
        }

        const baseRequestId = typeof requestId === 'string' && requestId.trim()
            ? requestId
            : crypto.randomUUID();

        // Persist the request id (stale-run guard) and enqueue durable work.
        // The HTTP instance may be reclaimed after the response, so generation
        // runs from a Firestore trigger, not from this handler.
        const jobRef = db.collection('generationJobs').doc();
        const enqueueBatch = db.batch();
        enqueueBatch.update(projectRef, {
            generationRequestId: baseRequestId,
            generationJobId: jobRef.id,
            updatedAt: FieldValue.serverTimestamp()
        });
        enqueueBatch.set(jobRef, {
            projectId,
            userId,
            requestId: baseRequestId,
            topic,
            gradeLevel,
            subject,
            sourceMaterial: safeSourceMaterial,
            numSlides,
            useWebSearch: useWebSearch || false,
            bulletsPerSlide,
            additionalInstructions: safeAdditionalInstructions ?? null,
            uploadedFileNames: safeUploadedFileNames,
            status: 'queued',
            attempt: 0,
            leaseUntil: 0,
            createdAt: FieldValue.serverTimestamp()
        });
        await enqueueBatch.commit();

        // Return 202 Accepted immediately
        res.status(202).json({
            message: "Generation started",
            projectId
        });
        return;

    } catch (error: unknown) {
        console.error("Generate Slides Error:", getErrorMessage(error));
        if (error instanceof GeminiError) {
            res.status(error.code === 'RATE_LIMIT' ? 429 : 500).json({
                error: error.message,
                code: error.code,
                isRetryable: error.isRetryable
            });
        } else {
            res.status(500).json({ error: "Internal Server Error" });
        }
    }
});

// 2. Generate Image
app.post('/generate-image', jsonSmall, verifyAuth, rateLimitMiddleware, async (req: AuthenticatedRequest, res: express.Response) => {
    if (!IMAGE_GENERATION_ENABLED) {
        res.status(403).json({
            error: 'AI image generation is currently disabled. Use image search instead.',
            code: 'FEATURE_DISABLED',
        });
        return;
    }
    try {
        const { imagePrompt, options, projectId } = req.body;

        if (!imagePrompt || typeof imagePrompt !== 'string') {
            res.status(400).json({ error: "Missing required field: imagePrompt (string)" });
            return;
        }
        if (!projectId) {
            res.status(400).json({ error: "Missing required field: projectId" });
            return;
        }
        if (!req.user) {
            res.status(401).json({ error: "Unauthorized" });
            return;
        }
        const userId = req.user.uid;
        const db = admin.firestore();
        const projectRef = db.collection('users').doc(userId).collection('projects').doc(projectId);
        const projectDoc = await projectRef.get();
        if (!projectDoc.exists) {
            res.status(404).json({ error: "Project not found or unauthorized" });
            return;
        }

        const result = await generateImage(imagePrompt, {
            userId,
            projectId
        }, options || {});
        res.json(result);

    } catch (error: unknown) {
        console.error("Generate Image Error:", getErrorMessage(error));
        if (error instanceof ImageGenError) {
            const status = error.code === 'NO_IMAGE_DATA' ? 500 : 400; // Map generic bad request
            res.status(status).json({ error: error.message, code: error.code });
        } else {
            res.status(500).json({ error: "Image generation failed" });
        }
    }
});




// 4. Extract Text from Image
app.post('/extract-text', jsonImage, verifyAuth, rateLimitMiddleware, async (req: AuthenticatedRequest, res: express.Response) => {
    try {
        const { imageBase64, mimeType, projectId } = req.body;

        if (!imageBase64) {
            res.status(400).json({ error: "Missing image data" });
            return;
        }
        if (typeof imageBase64 !== 'string') {
            res.status(400).json({ error: "Invalid image data" });
            return;
        }
        const base64Length = imageBase64.replace(/\s/g, '').length;
        const decodedBytes = Math.ceil((base64Length * 3) / 4);
        if (decodedBytes > MAX_IMAGE_BASE64_BYTES) {
            res.status(400).json({ error: "Image data exceeds size limit" });
            return;
        }

        if (!mimeType) {
            res.status(400).json({ error: "Missing required field: mimeType" });
            return;
        }
        if (!projectId) {
            res.status(400).json({ error: "Missing required field: projectId" });
            return;
        }
        if (!req.user) {
            res.status(401).json({ error: "Unauthorized" });
            return;
        }
        const userId = req.user.uid;
        const db = admin.firestore();
        const projectRef = db.collection('users').doc(userId).collection('projects').doc(projectId);
        const projectDoc = await projectRef.get();
        if (!projectDoc.exists) {
            res.status(404).json({ error: "Project not found or unauthorized" });
            return;
        }

        const result = await extractTextFromImage(imageBase64, mimeType, {
            userId,
            projectId
        });
        res.json(result);

    } catch (error: unknown) {
        console.error("Extract Text Error:", getErrorMessage(error));
        res.status(500).json({ error: "Text extraction failed" });
    }
});

/**
 * 6. (Admin Only) Initialize Pricing
 * In a real app, this would be highly protected.
 */
app.post('/admin/initialize-pricing', jsonSmall, verifyAuth, async (req: AuthenticatedRequest, res: express.Response) => {
    try {
        // Admin check - secret is accessed via defineSecret().value()
        const ADMIN_USER_ID = adminUserIdSecret.value();
        if (!ADMIN_USER_ID || req.user?.uid !== ADMIN_USER_ID) {
            res.status(403).json({ error: "Forbidden: Admin access required" });
            return;
        }

        await initializeModelPricing();

        res.json({ success: true, message: "Model pricing initialized" });
    } catch (error: unknown) {
        console.error("Initialize Pricing Error:", getErrorMessage(error));
        res.status(500).json({ error: "Failed to initialize pricing" });
    }
});

/**
 * 8. Generate or regenerate image prompt for a specific slide.
 * Handles both initial generation and retry scenarios.
 */
app.post('/generate-prompt', jsonSmall, verifyAuth, rateLimitMiddleware, async (req: AuthenticatedRequest, res: express.Response) => {
    if (!IMAGE_GENERATION_ENABLED) {
        res.status(403).json({
            error: 'AI image generation is currently disabled. Use image search instead.',
            code: 'FEATURE_DISABLED',
        });
        return;
    }
    try {
        const { projectId, slideId, regenerate = false, requestId } = req.body;

        if (!projectId || !slideId) {
            res.status(400).json({ error: "Missing required fields: projectId, slideId" });
            return;
        }

        if (!req.user) {
            res.status(401).json({ error: "Unauthorized" });
            return;
        }

        const userId = req.user.uid;
        const db = admin.firestore();
        const projectRef = db.collection('users').doc(userId).collection('projects').doc(projectId);

        // Verify project exists and belongs to user
        const projectDoc = await projectRef.get();
        if (!projectDoc.exists) {
            res.status(404).json({ error: "Project not found or unauthorized" });
            return;
        }

        const slideRef = projectRef.collection('slides').doc(slideId);
        const slideDoc = await slideRef.get();

        if (!slideDoc.exists) {
            res.status(404).json({ error: "Slide not found" });
            return;
        }

        const slideData = slideDoc.data() as Slide;
        const projectData = projectDoc.data() as ProjectData;
        const baseRequestId = typeof requestId === 'string' && requestId.trim()
            ? requestId
            : (!regenerate && slideData.promptRequestId ? slideData.promptRequestId : crypto.randomUUID());

        // Check if prompt already exists
        const hasPrompt = (slideData.imagePrompts || []).length > 0;
        if (hasPrompt && !regenerate) {
            res.status(400).json({
                error: "Slide already has a prompt. Set regenerate=true to create a new one."
            });
            return;
        }

        // Check if already generating (prevent duplicate requests)
        if (slideData.promptGenerationState === 'generating') {
            // Self-healing: If it's been stuck for >5 minutes, allow retry
            const updatedAt = slideData.updatedAt;
            const updatedAtMs = updatedAt?.toMillis?.() || updatedAt || 0;
            const elapsed = Date.now() - updatedAtMs;
            const timeoutMs = 5 * 60 * 1000; // 5 minutes

            if (elapsed < timeoutMs) {
                res.status(409).json({
                    error: "Prompt generation already in progress for this slide."
                });
                return;
            }
            // Stuck for too long, allow retry (will overwrite state)
            console.log(`[PROMPT_GEN] Overwriting stuck generation state for slide ${slideId} (elapsed: ${Math.round(elapsed / 1000)}s)`);
        }

        // Atomically claim by setting to 'generating'
        await slideRef.update({
            promptGenerationState: 'generating',
            promptGenerationError: FieldValue.delete(),
            promptRequestId: baseRequestId,
            updatedAt: FieldValue.serverTimestamp()
        });

        // Process in background (fire and forget)
        generateImagePromptsForSingleSlide(slideRef, projectData, slideData, {
            userId,
            projectId
        }).catch((error: unknown) => {
            console.error(`[PROMPT_GEN] Error processing prompt for slide ${slideId}:`, getErrorMessage(error));
        });

        res.json({
            success: true,
            message: `Prompt generation started for slide ${slideId}.`
        });
    } catch (error: unknown) {
        console.error("Generate Prompt Error:", getErrorMessage(error));
        res.status(500).json({ error: "Failed to initiate prompt generation" });
    }
});

/**
 * 9. Search images for a specific slide (one-time).
 */
app.post('/search-images', jsonSmall, verifyAuth, rateLimitMiddleware, async (req: AuthenticatedRequest, res: express.Response) => {
    try {
        const { projectId, slideId } = req.body;

        if (!projectId || !slideId) {
            res.status(400).json({ error: "Missing required fields: projectId, slideId" });
            return;
        }

        if (!req.user) {
            res.status(401).json({ error: "Unauthorized" });
            return;
        }

        const userId = req.user.uid;
        const db = admin.firestore();
        const projectRef = db.collection('users').doc(userId).collection('projects').doc(projectId);

        const projectDoc = await projectRef.get();
        if (!projectDoc.exists) {
            res.status(404).json({ error: "Project not found or unauthorized" });
            return;
        }

        const slideRef = projectRef.collection('slides').doc(slideId);
        const slideDoc = await slideRef.get();

        if (!slideDoc.exists) {
            res.status(404).json({ error: "Slide not found" });
            return;
        }

        const slideData = slideDoc.data() as Slide;
        const projectData = projectDoc.data() as ProjectData;

        const existingSearchImages = (slideData.generatedImages || []).filter(img => img.source === 'search');
        if (existingSearchImages.length > 0) {
            res.status(400).json({ error: "Search already completed for this slide." });
            return;
        }

        // Claim the slide so concurrent requests don't both run the search.
        const claimed = await db.runTransaction(async (tx) => {
            const snap = await tx.get(slideRef);
            if (!snap.exists) return false;
            const data = snap.data() as Slide;
            if ((data.generatedImages || []).some(img => img.source === 'search')) return false;
            if (data.searchState === 'generating') {
                // Self-heal after a crashed worker: allow retry if the claim is stale.
                const updatedAt = data.updatedAt;
                const updatedMs = typeof updatedAt?.toMillis === 'function' ? updatedAt.toMillis() : 0;
                if (Date.now() - updatedMs < 5 * 60 * 1000) return false;
            }
            tx.update(slideRef, { searchState: 'generating' });
            return true;
        });
        if (!claimed) {
            res.status(409).json({ error: "Image search already in progress or completed for this slide." });
            return;
        }

        try {
            const searchTermsResult = await generateImageSearchTerms(
                projectData.topic,
                projectData.subject,
                projectData.gradeLevel,
                slideData.title,
                slideData.content || [],
                { userId, projectId }
            );
            const effectiveTerms = searchTermsResult.terms.length > 0
                ? searchTermsResult.terms
                : [slideData.title].filter(Boolean);

            const apiKey = braveApiKeySecret.value();
            if (!apiKey) {
                throw new Error("Image search is not configured.");
            }

            const searchResults = await searchBraveImages(effectiveTerms, apiKey, 50);
            let tokenMap = new Map<string, string>();
            try {
                tokenMap = await createDownloadTokens(
                    searchResults.map(result => ({ url: result.url, ownerId: userId, projectId })),
                    DOWNLOAD_TOKEN_TTL_MS
                );
            } catch (error: unknown) {
                console.error("Download token creation failed:", getErrorMessage(error));
            }
            const searchResultsWithTokens = searchResults.map(result => ({
                ...result,
                downloadToken: tokenMap.get(result.url)
            }));

            // Merge against the latest slide state to avoid clobbering concurrent edits.
            await db.runTransaction(async (tx) => {
                const fresh = await tx.get(slideRef);
                const freshImages = fresh.exists ? ((fresh.data() as Slide).generatedImages || []) : [];
                tx.update(slideRef, {
                    generatedImages: [...freshImages, ...searchResultsWithTokens],
                    searchState: 'completed',
                    updatedAt: FieldValue.serverTimestamp()
                });
            });

            res.json({
                searchTerms: effectiveTerms,
                results: searchResultsWithTokens
            });
        } catch (error: unknown) {
            await slideRef.update({ searchState: FieldValue.delete() }).catch(() => undefined);
            throw error;
        }
    } catch (error: unknown) {
        console.error("Search Images Error:", getErrorMessage(error));
        res.status(500).json({ error: "Image search failed" });
    }
});

/**
 * 9b. Download selected images as a zip (server-side).
 */
app.post('/download-images-zip', jsonSmall, verifyAuth, rateLimitMiddleware, async (req: AuthenticatedRequest, res: express.Response) => {
    try {
        const { projectId, images, filename } = req.body;
        if (!projectId) {
            res.status(400).json({ error: "Missing required field: projectId" });
            return;
        }
        if (!req.user) {
            res.status(401).json({ error: "Unauthorized" });
            return;
        }

        const requestedImages = Array.isArray(images) ? images : [];
        if (requestedImages.length === 0) {
            res.status(400).json({ error: "No images provided." });
            return;
        }

        const userId = req.user.uid;
        const db = admin.firestore();
        const projectRef = db.collection('users').doc(userId).collection('projects').doc(projectId);
        const projectDoc = await projectRef.get();
        if (!projectDoc.exists) {
            res.status(404).json({ error: "Project not found or unauthorized" });
            return;
        }

        const slidesSnapshot = await projectRef.collection('slides').get();
        const allowedUrls = new Set<string>();
        slidesSnapshot.forEach((doc) => {
            const slideData = doc.data() as Slide;
            (slideData.generatedImages || []).forEach((image) => {
                if (typeof image.url === 'string') {
                    allowedUrls.add(image.url);
                }
            });
        });

        const imageList = requestedImages.slice(0, MAX_DOWNLOAD_IMAGES);
        const zip = new JSZip();
        const failures: string[] = [];
        let successCount = 0;
        let totalBytes = 0;
        const concurrency = 5;
        let sizeLock: Promise<void> = Promise.resolve();
        const withSizeLock = async <T,>(fn: () => Promise<T> | T): Promise<T> => {
            const prev = sizeLock;
            let release!: () => void;
            sizeLock = new Promise<void>((resolve) => {
                release = resolve;
            });
            await prev;
            try {
                return await fn();
            } finally {
                release();
            }
        };

        const downloadOne = async (image: { url?: string; name?: string; downloadToken?: string }, index: number) => {
            const rawUrl = typeof image?.url === 'string' ? image.url : '';
            let url = rawUrl;
            let resolvedFromToken = false;
            if (typeof image.downloadToken === 'string' && image.downloadToken.trim()) {
                const resolved = await resolveDownloadToken(image.downloadToken, userId, projectId);
                if (resolved) {
                    url = resolved;
                    resolvedFromToken = true;
                }
            }
            if (!url) {
                failures.push(`image-${index + 1}: missing url`);
                return;
            }
            if (!allowedUrls.has(url) && !resolvedFromToken) {
                failures.push(`image-${index + 1}: url not allowed`);
                return;
            }
            let parsed: URL;
            try {
                parsed = new URL(url);
            } catch {
                failures.push(`image-${index + 1}: invalid url`);
                return;
            }
            if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
                failures.push(`image-${index + 1}: unsupported protocol`);
                return;
            }
            try {
                const result = await fetchImageBuffer(url);
                await withSizeLock(() => {
                    if (totalBytes + result.buffer.length > MAX_ZIP_BYTES) {
                        failures.push(`image-${index + 1}: zip size limit exceeded`);
                        return;
                    }
                    const urlExtension = extensionFromUrl(url);
                    const mimeExtension = extensionFromMime(result.contentType);
                    const extension = urlExtension || mimeExtension || 'bin';
                    const baseName = sanitizeFilename(image.name || `image-${index + 1}`);
                    zip.file(`${baseName}.${extension}`, result.buffer);
                    successCount += 1;
                    totalBytes += result.buffer.length;
                });
            } catch (error: unknown) {
                const message = getErrorMessage(error) || 'download failed';
                failures.push(`image-${index + 1}: ${message}`);
            }
        };

        const pool = new Set<Promise<void>>();
        for (let index = 0; index < imageList.length; index += 1) {
            const promise = downloadOne(imageList[index], index).finally(() => pool.delete(promise));
            pool.add(promise);
            if (pool.size >= concurrency) {
                await Promise.race(pool);
            }
        }
        await Promise.all(pool);

        if (successCount === 0) {
            res.status(400).json({ error: "No images could be downloaded." });
            return;
        }

        if (failures.length > 0) {
            zip.file('download-failures.txt', failures.join('\n'));
        }

        const safeName = sanitizeFilename(String(filename || 'images')).replace(/\.zip$/i, '') || 'images';
        const headerSafeName = safeName.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
        const zipBuffer = await zip.generateAsync({ type: 'nodebuffer' });
        res.setHeader('Content-Type', 'application/zip');
        res.setHeader('Content-Disposition', `attachment; filename="${headerSafeName}.zip"`);
        res.setHeader('Cache-Control', 'no-store');
        res.status(200).send(zipBuffer);
    } catch (error: unknown) {
        console.error("Download Images Zip Error:", getErrorMessage(error));
        res.status(500).json({ error: "Failed to download images." });
    }
});

/**
 * 10. Claim a share link and create a copy for the current user.
 */
app.post('/share/claim', jsonSmall, verifyAuth, rateLimitMiddleware, async (req: AuthenticatedRequest, res: express.Response) => {
    try {
        const { token } = req.body;
        if (!token) {
            res.status(400).json({ error: 'Missing required field: token' });
            return;
        }
        if (!isValidShareToken(token)) {
            res.status(400).json({ error: 'Invalid share token' });
            return;
        }
        if (!req.user) {
            res.status(401).json({ error: 'Unauthorized' });
            return;
        }

        const result = await claimShareLink(token, req.user.uid);
        res.json(result);
    } catch (error: unknown) {
        console.error('Claim Share Link Error:', getErrorMessage(error));
        const message = getErrorMessage(error) || 'Failed to claim share link';
        const status = message === DECK_NOT_AVAILABLE || message.includes('not found')
            ? 404
            : message.includes('already being created')
                ? 409
                : 500;
        res.status(status).json({ error: message === DECK_NOT_AVAILABLE ? DECK_NOT_AVAILABLE : message });
    }
});

/**
 * 11. Public gallery listing (no auth required).
 * Rate limited by IP to prevent scraping.
 */
app.get('/gallery', galleryRateLimit, async (req: express.Request, res: express.Response) => {
    try {
        const gradeLevel = typeof req.query.gradeLevel === 'string' && req.query.gradeLevel.trim()
            ? req.query.gradeLevel.trim()
            : undefined;
        const subject = typeof req.query.subject === 'string' && req.query.subject.trim()
            ? req.query.subject.trim()
            : undefined;
        const sortParam = typeof req.query.sort === 'string' ? req.query.sort : 'recent';
        if (sortParam !== 'recent' && sortParam !== 'popular') {
            res.status(400).json({ error: 'Invalid sort' });
            return;
        }

        const rawLimit = typeof req.query.limit === 'string' ? Number(req.query.limit) : 24;
        if (!Number.isFinite(rawLimit)) {
            res.status(400).json({ error: 'Invalid limit' });
            return;
        }
        const limit = Math.min(50, Math.max(1, Math.round(rawLimit)));

        const cursor = typeof req.query.cursor === 'string' && req.query.cursor.trim()
            ? req.query.cursor.trim()
            : undefined;

        const result = await listPublicDecks({
            gradeLevel,
            subject,
            sort: sortParam,
            limit,
            cursor,
        });
        res.json(result);
    } catch (error: unknown) {
        const message = getErrorMessage(error) || 'Failed to load gallery';
        console.error('Gallery Error:', message);
        if (
            message.includes('Invalid gradeLevel') ||
            message.includes('Invalid subject') ||
            message.includes('Invalid sort') ||
            message.includes('Invalid limit') ||
            message.includes('Invalid cursor') ||
            message.includes('Cursor sort')
        ) {
            res.status(400).json({ error: message });
            return;
        }
        res.status(500).json({ error: 'Failed to load gallery' });
    }
});

/**
 * 12. Fetch share preview data (no auth required).
 * Rate limited by IP to prevent abuse (token probing / DoS).
 */
app.get('/share/preview', sharePreviewRateLimit, async (req: express.Request, res: express.Response) => {
    try {
        const token = typeof req.query.token === 'string' ? req.query.token : '';
        if (!token) {
            res.status(400).json({ error: 'Missing required query param: token' });
            return;
        }
        if (!isValidShareToken(token)) {
            res.status(400).json({ error: 'Invalid share token' });
            return;
        }

        const result = await getSharePreview(token);
        await incrementViewCount(token);
        res.json(result);
    } catch (error: unknown) {
        console.error('Share Preview Error:', getErrorMessage(error));
        const message = getErrorMessage(error) || 'Failed to load share preview';
        const status = message === DECK_NOT_AVAILABLE || message.includes('not found') ? 404 : 500;
        res.status(status).json({ error: message === DECK_NOT_AVAILABLE ? DECK_NOT_AVAILABLE : message });
    }
});

/**
 * 13. Dynamic sitemap for SEO (no auth required).
 */
app.get('/sitemap.xml', galleryRateLimit, async (_req: express.Request, res: express.Response) => {
    try {
        const xml = await generateSitemapXml();
        res.set('Content-Type', 'application/xml; charset=utf-8');
        res.set('Cache-Control', 'public, max-age=3600');
        res.status(200).send(xml);
    } catch (error: unknown) {
        console.error('Sitemap Error:', getErrorMessage(error));
        res.status(500).send('Failed to generate sitemap');
    }
});

/**
 * 14. Crawler-friendly share page HTML with OG + JSON-LD (no auth required).
 */
app.get('/share/crawler', sharePreviewRateLimit, async (req: express.Request, res: express.Response) => {
    try {
        const token = typeof req.query.token === 'string' ? req.query.token : '';
        if (!token) {
            res.status(400).send('Missing required query param: token');
            return;
        }
        if (!isValidShareToken(token)) {
            res.status(400).send('Invalid share token');
            return;
        }

        const preview = await getSharePreview(token);
        const canonical = `https://www.slidesedu.org/share/${token}`;
        const ogImage = resolveOgImage(preview.thumbnailUrl);
        const html = buildCrawlerHtml(preview, canonical, ogImage);

        res.set('Content-Type', 'text/html; charset=utf-8');
        res.status(200).send(html);
    } catch (error: unknown) {
        console.error('Share Crawler Error:', getErrorMessage(error));
        const message = getErrorMessage(error) || 'Failed to load share preview';
        const status = message === DECK_NOT_AVAILABLE || message.includes('not found') ? 404 : 500;
        if (status === 404) {
            res.set('Content-Type', 'text/html; charset=utf-8');
            res.status(404).send(buildCrawlerNotFoundHtml());
            return;
        }
        res.status(status).send(message);
    }
});

/**
 * 15. Report a public deck (no auth required).
 */
app.post('/gallery/report', jsonSmall, galleryReportRateLimit, async (req: express.Request, res: express.Response) => {
    try {
        const { token, reason, details } = req.body as {
            token?: string;
            reason?: string;
            details?: string;
        };

        if (!token || typeof token !== 'string') {
            res.status(400).json({ error: 'Missing required field: token' });
            return;
        }
        if (!isValidShareToken(token)) {
            res.status(400).json({ error: 'Invalid share token' });
            return;
        }
        if (!reason || typeof reason !== 'string') {
            res.status(400).json({ error: 'Missing required field: reason' });
            return;
        }

        const ip = typeof req.ip === 'string' && req.ip.length > 0
            ? req.ip
            : (typeof req.headers['x-forwarded-for'] === 'string'
                ? req.headers['x-forwarded-for'].split(',')[0]?.trim()
                : 'unknown') || 'unknown';
        const ipHash = crypto.createHash('sha256').update(ip).digest('hex');
        const userAgent = typeof req.headers['user-agent'] === 'string'
            ? req.headers['user-agent']
            : '';

        await submitGalleryReport(token, reason, typeof details === 'string' ? details : undefined, ipHash, userAgent);
        res.status(201).json({ ok: true });
    } catch (error: unknown) {
        const message = getErrorMessage(error) || 'Failed to submit report';
        console.error('Gallery Report Error:', message);
        if (message === 'Invalid reason' || message === 'Details too long') {
            res.status(400).json({ error: message });
            return;
        }
        if (message === 'Deck not found') {
            res.status(404).json({ error: message });
            return;
        }
        res.status(500).json({ error: 'Failed to submit report' });
    }
});

/**
 * 16. Create a persistent share link when a project is created.
 */
export const onProjectCreate = onDocumentCreated('users/{userId}/projects/{projectId}', async (event) => {
    const { userId, projectId } = event.params;
    const projectData = event.data?.data() as (ProjectData & { shareToken?: string }) | undefined;
    if (!projectData || projectData.shareToken) return;

    try {
        await createShareLink(userId, projectId);
    } catch (error: unknown) {
        console.error('Share link creation on project create failed:', getErrorMessage(error));
    }
});

/**
 * 13. Sync publicDecks index when project status/publish state changes.
 * Only explicitly published decks are listed; drafts stay private.
 */
export const onProjectUpdate = onDocumentUpdated('users/{userId}/projects/{projectId}', async (event) => {
    const after = event.data?.after.data() as ProjectData | undefined;
    if (!after) return;

    const { userId, projectId } = event.params;
    const shareToken = after.shareToken;
    if (!shareToken) return;

    const projectRef = admin.firestore().collection('users').doc(userId).collection('projects').doc(projectId);

    try {
        if (isGalleryListable(after)) {
            await upsertPublicDeck(shareToken, userId, projectId, after);
            if (!after.publishedAt) {
                await projectRef.update({ publishedAt: FieldValue.serverTimestamp() });
            }
        } else {
            await deletePublicDeck(shareToken);
        }
    } catch (error: unknown) {
        console.error('publicDecks sync on project update failed:', getErrorMessage(error));
    }
});

/**
 * 14. Remove publicDecks index and leftover subcollections when a project is deleted.
 */
export const onProjectDeleted = onDocumentDeleted('users/{userId}/projects/{projectId}', async (event) => {
    const { userId, projectId } = event.params;
    const before = event.data?.data() as ProjectData | undefined;
    const db = admin.firestore();

    if (before?.shareToken) {
        try {
            await deletePublicDeck(before.shareToken);
        } catch (error: unknown) {
            console.error('publicDecks delete on project delete failed:', getErrorMessage(error));
        }
    }

    try {
        // The project doc is already gone; this removes its slides subcollection.
        await db.recursiveDelete(db.collection('users').doc(userId).collection('projects').doc(projectId));
    } catch (error: unknown) {
        console.error('Project subcollection cleanup failed:', getErrorMessage(error));
    }
});

interface GenerationJob {
    projectId: string;
    userId: string;
    requestId: string;
    topic: string;
    gradeLevel: string;
    subject: string;
    sourceMaterial: string;
    numSlides: number;
    useWebSearch: boolean;
    bulletsPerSlide: number;
    additionalInstructions?: string | null;
    uploadedFileNames?: string[];
    status: 'queued' | 'running' | 'completed' | 'failed';
    attempt?: number;
    leaseUntil?: number;
}

const GENERATION_LEASE_MS = 10 * 60 * 1000;
const MAX_GENERATION_ATTEMPTS = 3;

// Payload fields are cleared when a job reaches a terminal state so job
// documents don't retain user source material indefinitely.
const clearJobPayload = {
    sourceMaterial: FieldValue.delete(),
    uploadedFileNames: FieldValue.delete(),
    additionalInstructions: FieldValue.delete()
};

/**
 * 15. Durable generation runner.
 *
 * /generate-slides enqueues a job document and returns 202; this trigger does
 * the actual work so it survives the HTTP instance being reclaimed. Delivery is
 * at-least-once: the request-id guard plus the atomic slide swap in
 * generateSlidesAndUpdateFirestore make re-runs converge to one deck.
 */
export const runGenerationJob = onDocumentCreated(
    { document: 'generationJobs/{jobId}', retry: true, secrets: [apiKey], timeoutSeconds: 540 },
    async (event) => {
        const jobRef = event.data?.ref;
        if (!jobRef) return;
        const db = admin.firestore();
        const now = Date.now();

        // Claim the job with a lease so concurrent deliveries don't double-run.
        const job = await db.runTransaction(async (tx) => {
            const snap = await tx.get(jobRef);
            if (!snap.exists) return null;
            const data = snap.data() as GenerationJob;
            if (data.status === 'completed') return null;
            if ((data.leaseUntil ?? 0) > now) return null;
            if ((data.attempt ?? 0) >= MAX_GENERATION_ATTEMPTS) return null;
            tx.update(jobRef, {
                status: 'running',
                attempt: FieldValue.increment(1),
                leaseUntil: now + GENERATION_LEASE_MS
            });
            return data;
        });

        if (!job) return;

        const projectRef = db.collection('users').doc(job.userId).collection('projects').doc(job.projectId);
        try {
            await generateSlidesAndUpdateFirestore(
                projectRef,
                job.topic,
                job.gradeLevel,
                job.subject,
                job.sourceMaterial || "",
                job.numSlides,
                job.useWebSearch,
                { baseRequestId: job.requestId, userId: job.userId, projectId: job.projectId },
                job.additionalInstructions ?? undefined,
                job.bulletsPerSlide,
                job.uploadedFileNames
            );
            await jobRef.update({ status: 'completed', leaseUntil: 0, finishedAt: FieldValue.serverTimestamp(), ...clearJobPayload });
        } catch (error: unknown) {
            const attemptsUsed = (job.attempt ?? 0) + 1;
            const isTerminalFailure = attemptsUsed >= MAX_GENERATION_ATTEMPTS;
            console.error(`[runGenerationJob] Job ${jobRef.id} failed (attempt ${attemptsUsed}):`, getErrorMessage(error));
            await jobRef.update({
                status: 'failed',
                leaseUntil: 0,
                error: getErrorMessage(error) || 'Generation failed',
                ...(isTerminalFailure ? clearJobPayload : {})
            }).catch((updateError: unknown) => {
                console.error('[runGenerationJob] Failed to update job status:', getErrorMessage(updateError));
            });
            if (!isTerminalFailure) {
                throw error; // retry delivery re-claims the job
            }
        }
    }
);

/**
 * 16. Watchdog: fail projects stuck in 'generating' (crashed worker) so the UI
 * can offer Retry instead of spinning forever.
 */
export const generationWatchdog = onSchedule({ schedule: 'every 10 minutes', timeoutSeconds: 300 }, async () => {
    const db = admin.firestore();
    const cutoff = Date.now() - 15 * 60 * 1000;
    const usersSnap = await db.collection('users').get();

    for (const userDoc of usersSnap.docs) {
        const stuck = await userDoc.ref.collection('projects').where('status', '==', 'generating').get();
        for (const projectDoc of stuck.docs) {
            const startedAt = projectDoc.get('generationStartedAt') ?? projectDoc.get('updatedAt');
            const startedMs = typeof startedAt?.toMillis === 'function' ? startedAt.toMillis() : 0;
            if (!startedMs || startedMs > cutoff) continue;

            // Don't fail a generation whose worker still holds an active lease.
            const jobId = projectDoc.get('generationJobId');
            if (typeof jobId === 'string' && jobId) {
                const jobSnap = await db.collection('generationJobs').doc(jobId).get();
                const leaseUntil = jobSnap.get('leaseUntil');
                if (typeof leaseUntil === 'number' && leaseUntil > Date.now()) continue;
            }

            await projectDoc.ref.update({
                status: 'failed',
                generationPhase: 'failed',
                generationMessage: 'Generation timed out',
                generationError: 'Generation timed out. Please retry.',
                updatedAt: FieldValue.serverTimestamp()
            }).catch((error: unknown) => {
                console.error('[generationWatchdog] Failed to mark project failed:', getErrorMessage(error));
            });
        }
    }
});




// Export the API
export const api = functions.https.onRequest(
    {
        timeoutSeconds: 300,
        memory: '1GiB',
        secrets: [adminUserIdSecret, apiKey, braveApiKeySecret]
    },
    app
);
