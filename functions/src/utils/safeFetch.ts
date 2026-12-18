import { lookup } from 'dns/promises';
import { isIP } from 'net';

const MAX_REDIRECTS = 5;

const ipv4Blocked = (ip: string): boolean => {
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) {
        return true;
    }
    const [a, b] = parts;
    if (a === 0) return true;                          // 0.0.0.0/8
    if (a === 10) return true;                         // 10.0.0.0/8
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
    if (a === 127) return true;                        // loopback
    if (a === 169 && b === 254) return true;           // link-local / metadata
    if (a === 172 && b >= 16 && b <= 31) return true;  // 172.16.0.0/12
    if (a === 192 && b === 0) return true;             // 192.0.0.0/24, 192.0.2.0/24
    if (a === 192 && b === 168) return true;           // private
    if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
    if (a === 198 && b === 51) return true;            // documentation
    if (a === 203 && b === 0) return true;             // documentation
    if (a >= 224) return true;                         // multicast + reserved
    return false;
};

/** True when an IP literal points at a private, loopback, link-local or reserved address. */
export const isBlockedAddress = (ip: string): boolean => {
    const version = isIP(ip);
    if (version === 4) return ipv4Blocked(ip);
    if (version !== 6) return true;

    const lower = ip.toLowerCase();
    if (lower === '::' || lower === '::1') return true;
    if (/^f[cd]/.test(lower)) return true;             // fc00::/7 unique local
    if (/^fe[89ab]/.test(lower)) return true;          // fe80::/10 link-local
    if (/^ff/.test(lower)) return true;                // multicast
    if (lower.startsWith('2001:db8')) return true;     // documentation

    // IPv4-mapped (::ffff:a.b.c.d) and IPv4-compatible (::a.b.c.d)
    const mapped = lower.match(/^(?:::ffff:|::)(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return ipv4Blocked(mapped[1]);

    // IPv4-mapped in hex form (::ffff:xxxx:yyyy), as normalized by the URL parser.
    const mappedHex = lower.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (mappedHex) {
        const hi = parseInt(mappedHex[1], 16);
        const lo = parseInt(mappedHex[2], 16);
        return ipv4Blocked(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
    }

    return false;
};

/** Resolves a hostname and reports whether it is unsafe to fetch from. */
export const isBlockedHost = async (hostname: string): Promise<boolean> => {
    // URL.hostname keeps IPv6 literals bracketed; strip them for isIP().
    const lowered = hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (lowered === 'localhost' || lowered.endsWith('.local')) return true;

    if (isIP(lowered)) return isBlockedAddress(lowered);

    try {
        const addresses = await lookup(lowered, { all: true });
        return addresses.some(entry => isBlockedAddress(entry.address));
    } catch {
        return true;
    }
};

export interface SafeFetchOptions {
    timeoutMs?: number;
    maxBytes?: number;
    /** Required prefix of the response Content-Type, e.g. "image/". */
    contentTypePrefix?: string;
    /** Cancel the body without downloading it (for redirect resolution). */
    discardBody?: boolean;
}

export interface SafeFetchResult {
    buffer: Buffer;
    contentType: string;
    finalUrl: string;
}

/**
 * Fetch that validates every redirect hop: http(s) only, no credentials,
 * and no private/loopback/link-local addresses (including DNS results).
 */
export const safeFetch = async (
    initialUrl: string,
    options: SafeFetchOptions = {}
): Promise<SafeFetchResult> => {
    const {
        timeoutMs = 15000,
        maxBytes = 15 * 1024 * 1024,
        contentTypePrefix,
        discardBody = false
    } = options;

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);

    try {
        let currentUrl = initialUrl;

        for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
            let parsed: URL;
            try {
                parsed = new URL(currentUrl);
            } catch {
                throw new Error('Invalid URL');
            }
            if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
                throw new Error('Unsupported protocol');
            }
            if (parsed.username || parsed.password) {
                throw new Error('Credentials in URL are not allowed');
            }
            if (await isBlockedHost(parsed.hostname)) {
                throw new Error('Blocked host');
            }

            const response = await fetch(currentUrl, { redirect: 'manual', signal: controller.signal });

            if (response.status >= 300 && response.status < 400) {
                const location = response.headers.get('location');
                await response.body?.cancel().catch(() => undefined);
                if (!location) throw new Error('Redirect without location');
                currentUrl = new URL(location, currentUrl).toString();
                continue;
            }

            if (!response.ok) {
                throw new Error(`Fetch failed: ${response.status}`);
            }

            const contentType = response.headers.get('content-type') || '';
            if (contentTypePrefix && !contentType.startsWith(contentTypePrefix)) {
                await response.body?.cancel().catch(() => undefined);
                throw new Error('Unsupported content type');
            }

            const contentLength = Number(response.headers.get('content-length') || 0);
            if (contentLength && contentLength > maxBytes) {
                await response.body?.cancel().catch(() => undefined);
                throw new Error('Response exceeds size limit');
            }

            if (discardBody) {
                await response.body?.cancel().catch(() => undefined);
                return { buffer: Buffer.alloc(0), contentType, finalUrl: currentUrl };
            }

            const arrayBuffer = await response.arrayBuffer();
            if (arrayBuffer.byteLength > maxBytes) {
                throw new Error('Response exceeds size limit');
            }
            return { buffer: Buffer.from(arrayBuffer), contentType, finalUrl: currentUrl };
        }

        throw new Error('Too many redirects');
    } finally {
        clearTimeout(timeout);
    }
};
