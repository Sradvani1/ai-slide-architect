import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

// ESM dirname equivalent
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const ROOT_DIR = path.resolve(__dirname, '../src');

// Patterns for legacy slide-data shapes. Keep these specific: broad substrings
// like "imagePrompt" also match the current `imagePrompts`/`imagePromptText`.
const FORBIDDEN_PATTERNS = [
    { pattern: /\bslide\.imagePrompt\b/, label: 'slide.imagePrompt (legacy field)' },
    { pattern: /\bslide\.prompts\b/, label: 'slide.prompts (legacy field)' },
    { pattern: /interface ImagePrompt \{/, label: 'local ImagePrompt interface (use @shared/types)' },
    { pattern: /Legacy format/, label: 'Legacy format marker' },
];

// Files to skip completely
const IGNORE_FILES = [
    '.DS_Store'
];

let foundLegacy = false;

function scanDirectory(dir: string) {
    const files = fs.readdirSync(dir);

    for (const file of files) {
        const fullPath = path.join(dir, file);
        const stat = fs.statSync(fullPath);

        if (stat.isDirectory()) {
            scanDirectory(fullPath);
        } else {
            if (IGNORE_FILES.includes(file) || !file.match(/\.(ts|tsx)$/)) continue;

            const content = fs.readFileSync(fullPath, 'utf-8');

            FORBIDDEN_PATTERNS.forEach(({ pattern, label }) => {
                if (pattern.test(content)) {
                    console.error(`[FAIL] Found forbidden pattern "${label}" in ${fullPath}`);
                    foundLegacy = true;
                }
            });
        }
    }
}

console.log("🔒 Scanning for legacy code artifacts...");
scanDirectory(ROOT_DIR);

if (foundLegacy) {
    console.error("\n❌ Legacy code detected! The build is strictly zero-backward-compatible.");
    process.exit(1);
} else {
    console.log("✅ No legacy code found. Pipeline clean.");
    process.exit(0);
}
