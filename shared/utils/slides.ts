import type { Slide } from '../types';

/**
 * Thumbnail for a deck: the first search-sourced image in slide order.
 * Shared by the gallery index, share preview, and backfill script.
 */
export const deriveThumbnailUrl = (slides: Slide[]): string | undefined => {
    const sorted = [...slides].sort((a, b) => a.sortOrder - b.sortOrder);
    for (const slide of sorted) {
        const searchImage = (slide.generatedImages || []).find(img => img.source === 'search');
        if (searchImage) {
            return searchImage.thumbnailUrl || searchImage.url;
        }
    }
    return undefined;
};
