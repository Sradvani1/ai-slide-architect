import * as admin from 'firebase-admin';
import { Response, NextFunction } from 'express';
import { AuthenticatedRequest } from './auth';

const WINDOW_MS = 60 * 1000;
const MAX_REQUESTS = 10;

/**
 * Per-user sliding window counter, updated transactionally so concurrent
 * requests cannot exceed the limit.
 */
export async function checkRateLimit(userId: string): Promise<boolean> {
    const db = admin.firestore();
    const rateLimitRef = db.collection('rateLimits').doc(userId);
    const now = Date.now();

    return db.runTransaction(async (tx) => {
        const doc = await tx.get(rateLimitRef);
        if (!doc.exists) {
            tx.set(rateLimitRef, { count: 1, windowStart: now });
            return true;
        }

        const data = doc.data() as { count?: number; windowStart?: number };
        const windowStart = typeof data.windowStart === 'number' ? data.windowStart : 0;
        const count = typeof data.count === 'number' ? data.count : 0;

        if (now - windowStart > WINDOW_MS) {
            tx.set(rateLimitRef, { count: 1, windowStart: now });
            return true;
        }

        if (count >= MAX_REQUESTS) {
            return false;
        }

        tx.update(rateLimitRef, { count: count + 1 });
        return true;
    });
}

export async function rateLimitMiddleware(
    req: AuthenticatedRequest,
    res: Response,
    next: NextFunction
): Promise<void> {
    if (!req.user) {
        // Auth middleware should have rejected this; let the route decide.
        return next();
    }

    try {
        const allowed = await checkRateLimit(req.user.uid);
        if (!allowed) {
            res.status(429).json({ error: 'Rate limit exceeded' });
            return;
        }
        next();
    } catch (error) {
        console.error('Rate limit check failed:', error);
        // Fail closed for security - block on error
        res.status(503).json({ error: 'Service temporarily unavailable' });
        return;
    }
}
