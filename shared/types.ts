/**
 * Metadata for a generated image asset stored in Firebase Storage.
 */
export interface GeneratedImage {
    id: string;
    url: string;
    storagePath?: string;
    createdAt: number;
    downloadToken?: string;
    aspectRatio?: '16:9' | '1:1';
    inputTokens?: number;
    outputTokens?: number;
    promptId?: string; // Maps image to specific prompt
    source?: 'generated' | 'search';
    thumbnailUrl?: string;
    sourcePageUrl?: string;
    provider?: 'google_cse' | 'brave';
}

/**
 * Represents a single image prompt idea.
 */
export interface ImagePrompt {
    id: string;
    text: string;
    createdAt: number;
    isOriginal?: boolean; // True for prompts generated during initial slide creation
    inputTokens?: number;
    outputTokens?: number;
}

/**
 * Represents a single slide within a presentation deck.
 */
export interface Slide {
    id: string;
    sortOrder: number;
    title: string;
    content: string[];

    imagePrompts?: ImagePrompt[];     // Array of prompts with history
    currentPromptId?: string;         // ID of currently selected/active prompt
    generatedImages?: GeneratedImage[]; // History of images for this slide
    backgroundImage?: string;          // Current active image URL
    speakerNotes: string;
    layout?: 'Title Slide' | 'Content' | string;
    aspectRatio?: '16:9' | '1:1';
    updatedAt?: any;                   // Firestore Timestamp

    // Simplified state tracking
    promptGenerationState?: 'generating' | 'completed' | 'failed';
    promptGenerationError?: string;
    promptRequestId?: string;
    searchState?: 'generating' | 'completed';
}

/**
 * Represents pricing for a specific AI model.
 */
export interface ModelPricing {
    id: string;                    // Model identifier (e.g., "gemini-1.5-flash")
    modelName: string;             // Display name
    modelType: 'text' | 'image';   // Operation type
    inputPricePer1MTokens: number; // Price per 1M input tokens (in USD)
    outputPricePer1MTokens: number;// Price per 1M output tokens (in USD)
    effectiveDate: number;         // Timestamp when pricing became effective
    isActive: boolean;             // Whether this pricing is currently active
    createdAt: number;
    updatedAt: number;
}

/**
 * Metadata for a user-uploaded file (PDF/Docx/image).
 */
export interface ProjectFile {
    id: string;
    name: string;
    storagePath: string;
    downloadUrl: string;
    mimeType: string;
    size: number;
    extractedContent?: string;
}

/** Minimal attribution pointer for remix lineage (server-written only). */
export interface AttributionSource {
    shareToken: string;
    title: string;
    authorName?: string;
}

/** Source deck when this project was created via remix (POST /share/claim). Server-written only.
 * @deprecated Use parent/root instead. Kept for reading legacy docs. */
export interface RemixSource {
    shareToken: string;
    sourceTitle: string;
    remixedAt?: any;
}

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
    parentToken?: string;
    parentTitle?: string;
    rootToken?: string;
    rootTitle?: string;
    rootAuthorName?: string;
    publishedAt: any;   // Firestore Timestamp — set on first upsert
    updatedAt: any;     // Firestore Timestamp
    viewCount: number;
    remixCount: number;
}

/** Public gallery card — omits ownerId/projectId from API responses. */
export interface GalleryDeckItem {
    token: string;
    title: string;
    topic: string;
    gradeLevel: string;
    subject: string;
    slideCount: number;
    thumbnailUrl?: string;
    ownerDisplayName: string;
    parentToken?: string;
    parentTitle?: string;
    rootToken?: string;
    rootTitle?: string;
    rootAuthorName?: string;
    publishedAt: number;
    viewCount: number;
    remixCount: number;
}

export interface GalleryResponse {
    items: GalleryDeckItem[];
    nextCursor: string | null;
}

export type GallerySort = 'recent' | 'popular';

export type GalleryReportReason = 'inappropriate' | 'copyright' | 'inaccurate' | 'other';

export interface GalleryReportRequest {
    token: string;
    reason: GalleryReportReason;
    details?: string;
}

/** Public share preview API response (GET /share/preview). */
export interface SharePreviewResponse {
    ownerName: string;
    project: {
        title: string;
        topic: string;
        gradeLevel: string;
        subject: string;
    };
    slides: Slide[];
    thumbnailUrl?: string;
    viewCount: number;
    remixCount: number;
    isPublished?: boolean;
    parent?: AttributionSource;
    root?: AttributionSource;
}

/** Completed decks are shareable/remixable at /share/{token} (link works even when private). */
export function isPubliclyListable(
    project: Pick<ProjectData, 'status'>
): boolean {
    return project.status === 'completed';
}

/** Only explicitly published decks appear in Explore. Remixes may list once published. */
export function isGalleryListable(
    project: Pick<ProjectData, 'status' | 'isPublished'>
): boolean {
    return isPubliclyListable(project) && project.isPublished === true;
}

/** Minimal attribution for a project, bridging legacy remixedFrom docs. */
export function getAttribution(
    project: Pick<ProjectData, 'parent' | 'root' | 'remixedFrom'>
): { parent?: AttributionSource; root?: AttributionSource } {
    if (project.parent?.shareToken || project.root?.shareToken) {
        return {
            ...(project.parent?.shareToken ? { parent: project.parent } : {}),
            ...(project.root?.shareToken ? { root: project.root } : {}),
        };
    }
    if (project.remixedFrom?.shareToken) {
        const legacy: AttributionSource = {
            shareToken: project.remixedFrom.shareToken,
            title: project.remixedFrom.sourceTitle,
        };
        return { parent: legacy, root: legacy };
    }
    return {};
}

/**
 * Root data structure for a project document in Firestore.
 */
export interface ProjectData {
    id?: string;
    userId: string;
    title: string;
    topic: string;
    gradeLevel: string;
    subject: string;
    additionalInstructions?: string;
    slides?: Slide[]; // Usually loaded from subcollection, but kept for type completeness
    files?: ProjectFile[];

    // Token Aggregation (per project)
    textInputTokens?: number;      // Generated slides + prompt regeneration
    textOutputTokens?: number;
    imageInputTokens?: number;     // Image generation only
    imageOutputTokens?: number;

    // Cost Tracking
    totalCost?: number;            // Total USD cost

    createdAt?: any;               // Firestore Timestamp
    updatedAt?: any;               // Firestore Timestamp
    sources?: string[];
    researchContent?: string;
    status?: 'generating' | 'completed' | 'failed';
    generationProgress?: number;
    generationPhase?: 'research' | 'drafting' | 'persisting' | 'finalizing' | 'completed' | 'failed';
    generationMessage?: string;
    generationError?: string;
    generationStartedAt?: any;     // Firestore Timestamp
    generationCompletedAt?: any;   // Firestore Timestamp
    generationRequestId?: string;
    shareToken?: string;
    shareCreatedAt?: any;          // Firestore Timestamp
    publishedAt?: any;             // Firestore Timestamp — set by trigger on first Explore publish
    isPublished?: boolean;         // explicit opt-in to Explore; drafts default false
    parent?: AttributionSource;    // direct remix source, server-written only
    root?: AttributionSource;      // original starter, server-written only
    /** @deprecated Read-only fallback for pre-migration docs. */
    remixedFrom?: RemixSource;     // set by server on remix claim only (legacy)
}
