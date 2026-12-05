import 'module-alias/register';
import * as functions from 'firebase-functions';
import { onDocumentCreated, onDocumentUpdated, onDocumentDeleted } from 'firebase-functions/v2/firestore';
import { defineSecret } from 'firebase-functions/params';
import * as express from 'express';
import * as cors from 'cors';
import * as admin from 'firebase-admin';
import { FieldValue } from 'firebase-admin/firestore';
import * as crypto from 'crypto';
import JSZip = require('jszip');
import { lookup } from 'dns/promises';
import { isIP } from 'net';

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
import { upsertPublicDeck, deletePublicDeck, listPublicDecks } from './services/publicDeckService';
import { generateSitemapXml } from './services/sitemapService';
import { submitGalleryReport } from './services/galleryReportService';
import { buildCrawlerHtml, buildCrawlerNotFoundHtml, resolveOgImage } from './utils/sharePageMeta';
import { Slide, ProjectData, isGalleryListable } from '@shared/types';
import { DEFAULT_NUM_SLIDES, DEFAULT_BULLETS_PER_SLIDE, IMAGE_GENERATION_ENABLED } from '@shared/constants';
import { initializeModelPricing } from './utils/initializePricing';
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
app.use(express.json({ limit: '500kb' }));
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

const sanitizeFilename = (filename: string): string => {
    return filename
        .replace(/[<>:"/\\|?*]/g, '-')
        .replace(/\s+/g, '-')
        .replace(/-+/g, '-')
        .replace(/^-|-$/g, '')
        .substring(0, 120);
};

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

const isPrivateIp = (ip: string) => {
    if (ip === '::1') return true;
    if (ip.startsWith('127.')) return true;
    if (ip.startsWith('10.')) return true;
    if (ip.startsWith('192.168.')) return true;
    if (ip.startsWith('169.254.')) return true;
    if (ip.startsWith('172.')) {
        const second = Number(ip.split('.')[1]);
        if (second >= 16 && second <= 31) return true;
    }
    if (ip.startsWith('fc') || ip.startsWith('fd')) return true;
    if (ip.startsWith('fe80')) return true;
    return false;
};

const isBlockedHost = async (hostname: string) => {
    const lowered = hostname.toLowerCase();
    if (lowered === 'localhost' || lowered.endsWith('.local')) return true;
    if (isIP(hostname)) {
        return isPrivateIp(hostname);
    }
    try {
        const addresses = await lookup(hostname, { all: true });
        return addresses.some((entry) => isPrivateIp(entry.address));
    } catch {
        return true;
    }
};

const fetchImageBuffer = async (url: string) => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
    try {
        const response = await fetch(url, { signal: controller.signal, redirect: 'follow' });
        if (!response.ok) {
            throw new Error(`Image fetch failed: ${response.status}`);
        }
        const contentType = response.headers.get('content-type');
        if (!contentType || !contentType.startsWith('image/')) {
            throw new Error('Unsupported content type');
        }
        const contentLength = response.headers.get('content-length');
        if (contentLength && Number(contentLength) > MAX_IMAGE_BYTES) {
            throw new Error('Image exceeds size limit');
        }
        const arrayBuffer = await response.arrayBuffer();
        if (arrayBuffer.byteLength > MAX_IMAGE_BYTES) {
            throw new Error('Image exceeds size limit');
        }
        return {
            buffer: Buffer.from(arrayBuffer),
            contentType
        };
    } finally {
        clearTimeout(timeout);
    }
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
app.post('/generate-slides', verifyAuth, rateLimitMiddleware, async (req: AuthenticatedRequest, res: express.Response) => {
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
        await projectRef.update({
            generationRequestId: baseRequestId,
            updatedAt: FieldValue.serverTimestamp()
        });

        // Return 202 Accepted immediately
        res.status(202).json({
            message: "Generation started",
            projectId
        });

        // Start background generation
        generateSlidesAndUpdateFirestore(
            projectRef,
            topic,
            gradeLevel,
            subject,
            sourceMaterial || "",
            numSlides,
            useWebSearch || false,
            {
                baseRequestId,
                userId,
                projectId
            },
            additionalInstructions,
            bulletsPerSlide,
            uploadedFileNames
        ).catch((error: unknown) => {
            console.error("Background generation error:", error);
            // Update project with error status as a fallback
            projectRef.update({
                status: 'failed',
                generationError: getErrorMessage(error) || "Background generation failed",
                updatedAt: FieldValue.serverTimestamp()
            }).catch((updateError: unknown) => {
                console.error("Failed to update error status in background catch:", getErrorMessage(updateError));
            });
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
app.post('/generate-image', verifyAuth, rateLimitMiddleware, async (req: AuthenticatedRequest, res: express.Response) => {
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
app.post('/extract-text', verifyAuth, rateLimitMiddleware, async (req: AuthenticatedRequest, res: express.Response) => {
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
app.post('/admin/initialize-pricing', verifyAuth, async (req: AuthenticatedRequest, res: express.Response) => {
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
app.post('/generate-prompt', verifyAuth, async (req: AuthenticatedRequest, res: express.Response) => {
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
app.post('/search-images', verifyAuth, rateLimitMiddleware, async (req: AuthenticatedRequest, res: express.Response) => {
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
            res.status(500).json({ error: "Image search is not configured." });
            return;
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

        const mergedImages = [...(slideData.generatedImages || []), ...searchResultsWithTokens];

        await slideRef.update({
            generatedImages: mergedImages,
            updatedAt: FieldValue.serverTimestamp()
        });

        res.json({
            searchTerms: effectiveTerms,
            results: searchResultsWithTokens
        });
    } catch (error: unknown) {
        console.error("Search Images Error:", getErrorMessage(error));
        res.status(500).json({ error: getErrorMessage(error) || "Image search failed" });
    }
});

/**
 * 9b. Download selected images as a zip (server-side).
 */
app.post('/download-images-zip', verifyAuth, rateLimitMiddleware, async (req: AuthenticatedRequest, res: express.Response) => {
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
        const hostCache = new Map<string, boolean>();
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
            const cacheKey = parsed.hostname.toLowerCase();
            let blocked = hostCache.get(cacheKey);
            if (blocked === undefined) {
                blocked = await isBlockedHost(parsed.hostname);
                hostCache.set(cacheKey, blocked);
            }
            if (blocked) {
                failures.push(`image-${index + 1}: blocked host`);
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
app.post('/share/claim', verifyAuth, async (req: AuthenticatedRequest, res: express.Response) => {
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
        const status = message === DECK_NOT_AVAILABLE || message.includes('not found') ? 404 : 500;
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
app.post('/gallery/report', galleryReportRateLimit, async (req: express.Request, res: express.Response) => {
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
 * 14. Remove publicDecks index when a project is deleted.
 */
export const onProjectDeleted = onDocumentDeleted('users/{userId}/projects/{projectId}', async (event) => {
    const before = event.data?.data() as ProjectData | undefined;
    if (!before?.shareToken) return;

    try {
        await deletePublicDeck(before.shareToken);
    } catch (error: unknown) {
        console.error('publicDecks delete on project delete failed:', getErrorMessage(error));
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
