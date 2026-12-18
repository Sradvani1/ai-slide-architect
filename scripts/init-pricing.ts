import { initializeApp } from 'firebase-admin/app';
import { initializeModelPricing } from '../functions/src/utils/initializePricing.ts';

const PROJECT_ID = process.env.GCLOUD_PROJECT ?? 'ai-slide-architect-9de88';

initializeApp({ projectId: PROJECT_ID });

initializeModelPricing()
    .then(() => process.exit(0))
    .catch((err: unknown) => {
        console.error('Error:', err instanceof Error ? err.message : err);
        console.error('\nMake sure you have GOOGLE_APPLICATION_CREDENTIALS set or run:');
        console.error('gcloud auth application-default login');
        process.exit(1);
    });
