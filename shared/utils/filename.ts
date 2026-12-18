/**
 * Makes a string safe for use as a file name in exports and zip archives:
 * strips path separators and reserved characters, collapses whitespace.
 */
export const sanitizeFilename = (filename: string): string => {
    return filename
        .replace(/[<>:"/\\|?*]/g, '-')
        .replace(/\s+/g, '-')
        .replace(/-+/g, '-')
        .replace(/^-|-$/g, '')
        .substring(0, 120);
};
