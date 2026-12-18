import React, { useState, useCallback, useEffect } from 'react';
import { doc, onSnapshot, serverTimestamp, getDoc, updateDoc, deleteField, collection, query, orderBy } from 'firebase/firestore';
import { db } from '../firebaseConfig'; // Added db
import { Link, useNavigate, useParams } from 'react-router-dom';
import { User } from 'firebase/auth';
import { InputForm } from './InputForm';
import { SlideDeck } from './SlideDeck';
import { generateSlidesFromDocument, extractTextFromImage } from '../services/geminiService';
import { buildShareUrl } from '../services/shareService';
import { createProject, updateProject, updateSlide, getProject, uploadFileToStorage } from '../services/projectService';
import { DEFAULT_NUM_SLIDES, DEFAULT_BULLETS_PER_SLIDE } from '../constants';
import { ANALYTICS_EVENTS } from '@shared/constants';
import { logAnalyticsEvent, logDeckPublishedOnce } from '../utils/analytics';
import type { Slide, ProjectFile, ProjectData } from '../types';
import type { AttributionSource } from '@shared/types';

interface EditorProps {
    user: User;
}

const toMillis = (value: any): number | undefined => {
    if (!value) return undefined;
    if (typeof value.toMillis === 'function') return value.toMillis();
    if (typeof value === 'number') return value;
    const parsed = new Date(value as any).getTime();
    return Number.isNaN(parsed) ? undefined : parsed;
};

const readFileAsBase64 = (file: File): Promise<string> => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
        const result = reader.result as string;
        resolve(result.split(',')[1] || '');
    };
    reader.onerror = () => reject(reader.error ?? new Error(`Failed to read ${file.name}`));
    reader.readAsDataURL(file);
});

type UploadedFileEntry = {
    file?: File;
    name: string;
    content: string;
    size: number;
    downloadUrl?: string;
    storagePath?: string;
    mimeType?: string;
    inputTokens?: number;
    outputTokens?: number;
    pendingOcr?: boolean;
};

/** Uploads not-yet-persisted files and returns the full ProjectFile list. */
const persistProjectFiles = async (
    userId: string,
    projectId: string,
    files: UploadedFileEntry[]
): Promise<ProjectFile[]> => {
    const projectFiles: ProjectFile[] = [];
    for (const fileData of files) {
        if (fileData.storagePath && fileData.downloadUrl) {
            projectFiles.push({
                id: crypto.randomUUID(),
                name: fileData.name,
                storagePath: fileData.storagePath,
                downloadUrl: fileData.downloadUrl,
                mimeType: fileData.mimeType || 'application/octet-stream',
                size: fileData.size,
                extractedContent: fileData.content
            });
        } else if (fileData.file) {
            const projectFile = await uploadFileToStorage(userId, projectId, fileData.file);
            projectFile.extractedContent = fileData.content;
            projectFiles.push(projectFile);
        }
    }
    return projectFiles;
};



export const Editor: React.FC<EditorProps> = ({ user }) => {
    const { projectId } = useParams<{ projectId: string }>();
    const navigate = useNavigate();

    const [topic, setTopic] = useState('');
    const [projectTitle, setProjectTitle] = useState('');
    const [projectTopic, setProjectTopic] = useState('');
    const [gradeLevel, setGradeLevel] = useState('');
    const [subject, setSubject] = useState('');
    const [uploadedFiles, setUploadedFiles] = useState<UploadedFileEntry[]>([]);
    const [numSlides, setNumSlides] = useState<number>(DEFAULT_NUM_SLIDES);
    const [useWebSearch, setUseWebSearch] = useState<boolean>(true);
    const [bulletsPerSlide, setBulletsPerSlide] = useState<number>(DEFAULT_BULLETS_PER_SLIDE);
    const [additionalInstructions, setAdditionalInstructions] = useState<string>('');
    const [slides, setSlides] = useState<Slide[] | null>(null);
    const [sources, setSources] = useState<string[]>([]);
    const [researchContent, setResearchContent] = useState<string>('');
    const [currentProjectId, setCurrentProjectId] = useState<string | null>(projectId || null);
    const [isLoading, setIsLoading] = useState<boolean>(!!projectId);
    const [isSidebarOpen, setIsSidebarOpen] = useState<boolean>(true);
    const [error, setError] = useState<string | null>(null);
    const [generationProgress, setGenerationProgress] = useState<number | undefined>(undefined);
    const [generationPhase, setGenerationPhase] = useState<ProjectData['generationPhase']>(undefined);
    const [generationMessage, setGenerationMessage] = useState<string | undefined>(undefined);
    const [generationStartedAtMs, setGenerationStartedAtMs] = useState<number | undefined>(undefined);
    const [isRetrying, setIsRetrying] = useState<boolean>(false);
    const [shareUrl, setShareUrl] = useState<string | null>(null);
    const [shareCopied, setShareCopied] = useState(false);
    const [projectStatus, setProjectStatus] = useState<ProjectData['status']>(undefined);
    const [shareToken, setShareToken] = useState<string | null>(null);
    const [showSharePanel, setShowSharePanel] = useState(false);
    const [parentAttribution, setParentAttribution] = useState<AttributionSource | undefined>(undefined);
    const [rootAttribution, setRootAttribution] = useState<AttributionSource | undefined>(undefined);
    const [isPublished, setIsPublished] = useState(false);
    const [isPublishUpdating, setIsPublishUpdating] = useState(false);
    const [justRemixed, setJustRemixed] = useState(false);
    const [isGenerationStuck, setIsGenerationStuck] = useState(false);

    useEffect(() => {
        if (sessionStorage.getItem('slidesedu_just_remixed') === '1') {
            sessionStorage.removeItem('slidesedu_just_remixed');
            setJustRemixed(true);
        }
    }, []);

    const prevStatusRef = React.useRef<ProjectData['status'] | undefined>(undefined);
    const prevStatusInitializedRef = React.useRef(false);
    const slidesCountRef = React.useRef(0);

    // Close sidebar automatically when slides are generated on mobile
    useEffect(() => {
        if (slides && window.innerWidth < 768) {
            setIsSidebarOpen(false);
        }
    }, [slides]);

    // Initialize state if loading an existing project
    useEffect(() => {
        const loadProject = async () => {
            if (projectId) {
                setIsLoading(true);
                setError(null); // Reset error when loading a different project
                const project = await getProject(user.uid, projectId);
                if (project) {
                    setTopic(project.title);
                    setProjectTitle(project.title || '');
                    setProjectTopic(project.topic || '');
                    setGradeLevel(project.gradeLevel);
                    setSubject(project.subject);
                    setAdditionalInstructions(project.additionalInstructions || '');
                    setSlides(project.slides || null);
                    setSources(project.sources || []);
                    setResearchContent(project.researchContent || '');
                    setCurrentProjectId(project.id!);
                    setProjectStatus(project.status);
                    setShareToken(project.shareToken || null);
                    const legacyParent = (project as { remixedFrom?: { shareToken: string; sourceTitle: string } }).remixedFrom;
                    setParentAttribution(
                        project.parent ??
                        (legacyParent ? { shareToken: legacyParent.shareToken, title: legacyParent.sourceTitle } : undefined)
                    );
                    setRootAttribution(project.root);
                    setIsPublished(project.isPublished === true);
                    setGenerationStartedAtMs(toMillis(project.generationStartedAt));

                    // Load files if they exist
                    if (project.files && project.files.length > 0) {
                        setUploadedFiles(project.files.map(f => ({
                            name: f.name,
                            content: f.extractedContent || '', // Use stored content if available
                            size: f.size,
                            downloadUrl: f.downloadUrl,
                            storagePath: f.storagePath,
                            mimeType: f.mimeType
                        })));
                    }
                    // Only set isLoading(false) if project is NOT generating
                    // The Firestore listener will handle status updates for generating projects
                    if (project.status !== 'generating') {
                        setIsLoading(false);
                    }
                    // If status is 'generating', keep isLoading=true and let the listener handle it
                } else {
                    setError("Project not found.");
                    setIsLoading(false);
                }
            } else {
                // Reset for new project
                setTopic('');
                setProjectTitle('');
                setProjectTopic('');
                setGradeLevel('');
                setSubject('');
                setAdditionalInstructions('');
                setSlides(null);
                setCurrentProjectId(null);
                setUploadedFiles([]);
                setResearchContent('');
                setError(null);
                setProjectStatus(undefined);
                setShareUrl(null);
                setShareCopied(false);
                setShareToken(null);
                setShowSharePanel(false);
                setParentAttribution(undefined);
                setRootAttribution(undefined);
                setIsPublished(false);
                setIsLoading(false);
            }
        };

        loadProject();
    }, [projectId, user.uid]);

    // Firestore listener for real-time updates when a project is generating
    useEffect(() => {
        if (!projectId || !user) return;

        let isMounted = true;
        const projectRef = doc(db, 'users', user.uid, 'projects', projectId);
        const unsubscribe = onSnapshot(projectRef, (snapshot) => {
            if (!snapshot.exists()) {
                if (isMounted) {
                    setError("Project was deleted");
                    setIsLoading(false);
                    navigate('/');
                }
                return;
            }

            if (!isMounted) return;

            const projectData = snapshot.data() as ProjectData;
            const prevStatus = prevStatusRef.current;
            const nextStatus = projectData.status;

            if (!prevStatusInitializedRef.current) {
                prevStatusRef.current = nextStatus;
                prevStatusInitializedRef.current = true;
            } else if (prevStatus === 'generating' && nextStatus === 'completed') {
                logAnalyticsEvent(ANALYTICS_EVENTS.GENERATION_COMPLETED, {
                    project_id: projectId,
                    grade_level: projectData.gradeLevel,
                    subject: projectData.subject,
                    slide_count: slidesCountRef.current,
                });
            }
            prevStatusRef.current = nextStatus;

            setProjectTitle(projectData.title || '');
            setProjectTopic(projectData.topic || '');
            setResearchContent(projectData.researchContent || '');
            setProjectStatus(projectData.status);
            setShareToken(projectData.shareToken || null);
            const liveLegacyParent = (projectData as { remixedFrom?: { shareToken: string; sourceTitle: string } }).remixedFrom;
            setParentAttribution(
                projectData.parent ??
                (liveLegacyParent ? { shareToken: liveLegacyParent.shareToken, title: liveLegacyParent.sourceTitle } : undefined)
            );
            setRootAttribution(projectData.root);
            setIsPublished(projectData.isPublished === true);

            // Handle timeout detection (10 mins)
            if (projectData.status === 'generating' && projectData.generationStartedAt) {
                const startTime = toMillis(projectData.generationStartedAt);
                const elapsed = startTime ? Date.now() - startTime : 0;
                if (elapsed > 10 * 60 * 1000) {
                    console.warn("Generation taking longer than expected for project:", projectId);
                }
            }

            // Update loading state and slides based on status
            if (projectData.status === 'generating') {
                setIsLoading(true);
                setGenerationProgress(projectData.generationProgress);
                setGenerationPhase(projectData.generationPhase);
                setGenerationMessage(projectData.generationMessage);
                const startMs = toMillis(projectData.generationStartedAt);
                setGenerationStartedAtMs(startMs);
                setIsGenerationStuck(Boolean(startMs && Date.now() - startMs > 10 * 60 * 1000));
            } else if (projectData.status === 'completed') {
                setIsLoading(false);
                setIsGenerationStuck(false);
                setGenerationProgress(100);
                setGenerationPhase(projectData.generationPhase || 'completed');
                setGenerationMessage(projectData.generationMessage || 'Presentation ready');
                setGenerationStartedAtMs(undefined);
                if (projectData.sources) {
                    setSources(projectData.sources);
                }
            } else if (projectData.status === 'failed') {
                setIsLoading(false);
                setIsGenerationStuck(false);
                setError(projectData.generationError || "Generation failed. Please try again.");
                setGenerationPhase('failed');
                setGenerationMessage(projectData.generationMessage || "Generation failed");
                setGenerationStartedAtMs(undefined);
            }
        }, (error: unknown) => {
            console.error("Firestore listener error:", error);
        });

        return () => {
            isMounted = false;
            prevStatusInitializedRef.current = false;
            prevStatusRef.current = undefined;
            unsubscribe();
        };
    }, [projectId, user, navigate, currentProjectId]);

    // Firestore listener for real-time updates to slides subcollection
    useEffect(() => {
        if (!projectId || !user) {
            slidesCountRef.current = 0;
            return;
        }

        const slidesRef = collection(db, 'users', user.uid, 'projects', projectId, 'slides');
        const q = query(slidesRef, orderBy('sortOrder', 'asc'));

        const unsubscribe = onSnapshot(q, (snapshot) => {
            const updatedSlides = snapshot.docs.map(doc => doc.data() as Slide);
            slidesCountRef.current = updatedSlides.length;
            setSlides(updatedSlides);
        }, (error: unknown) => {
            console.error("Slides listener error:", error);
        });

        return () => unsubscribe();
    }, [projectId, user]);

    // Ensure Web Search is forced ON if no files are uploaded
    useEffect(() => {
        if (uploadedFiles.length === 0) {
            setUseWebSearch(true);
        }
    }, [uploadedFiles.length]);

    const handleFilesSelected = (files: UploadedFileEntry[]) => {
        setUploadedFiles((prev) => [...prev, ...files]);
    };

    const handleRemoveFile = (index: number) => {
        setUploadedFiles((prev) => prev.filter((_, i) => i !== index));
    };

    const handleGenerateSlides = useCallback(async () => {
        if (!topic || !gradeLevel || !subject) {
            setError("Please provide a topic, grade level, and subject for your presentation.");
            return;
        }
        setIsLoading(true);
        setError(null);
        setSlides(null);
        setGenerationProgress(0);
        setGenerationPhase('research');
        setGenerationMessage('Researching content');

        try {
            const prebuiltSourceMaterial = uploadedFiles
                .filter(f => f.content && f.content.trim().length > 0)
                .map(f => `File: ${f.name}\n---\n${f.content}\n---`)
                .join('\n\n');

            // Existing deck: regenerate in place (the atomic slide swap in the
            // backend replaces the old slides) instead of silently creating a new project.
            if (user && currentProjectId) {
                // Persist any files added since the project was loaded.
                const projectFiles = await persistProjectFiles(user.uid, currentProjectId, uploadedFiles);
                await updateProject(user.uid, currentProjectId, {
                    title: topic,
                    topic,
                    gradeLevel,
                    subject,
                    additionalInstructions,
                    ...(projectFiles.length > 0 ? { files: projectFiles } : {}),
                    status: 'generating',
                    generationProgress: 0,
                    generationPhase: 'research',
                    generationMessage: 'Researching content',
                    generationStartedAt: serverTimestamp(),
                    generationError: ''
                });
                navigate('/', { replace: true });
                try {
                    await generateSlidesFromDocument(
                        topic,
                        gradeLevel,
                        subject,
                        prebuiltSourceMaterial,
                        numSlides,
                        useWebSearch,
                        bulletsPerSlide,
                        additionalInstructions,
                        currentProjectId,
                        uploadedFiles.map(f => f.name)
                    );
                } catch (genError) {
                    console.error("Generation start error:", genError);
                    await updateProject(user.uid, currentProjectId, {
                        status: 'failed',
                        generationError: "Failed to start generation. Please try again."
                    });
                    setError("Failed to start generation. Please try again.");
                    setIsLoading(false);
                }
                return;
            }

            if (user) {
                // 1. Create project IMMEDIATELY with generating status
                const createdProjectId = await createProject(user.uid, {
                    title: topic,
                    topic,
                    gradeLevel,
                    subject,
                    additionalInstructions,
                    slides: [], // Empty initially
                    sources: [],
                    status: 'generating',
                    generationProgress: 0,
                    generationPhase: 'research',
                    generationMessage: 'Researching content',
                    // generationStartedAt removed, backend sets it
                });

                setCurrentProjectId(createdProjectId);
                setProjectStatus('generating');

                logAnalyticsEvent(ANALYTICS_EVENTS.PROJECT_CREATED, {
                    project_id: createdProjectId,
                    grade_level: gradeLevel,
                    subject,
                });
                sessionStorage.removeItem('slidesedu_is_new_user');

                // 2. Run deferred OCR for images added before a project existed.
                const effectiveFiles = await Promise.all(uploadedFiles.map(async (f) => {
                    if (!f.pendingOcr || !f.file) return f;
                    try {
                        const base64 = await readFileAsBase64(f.file);
                        const extracted = await extractTextFromImage(createdProjectId, base64, f.file.type || 'image/jpeg');
                        return {
                            ...f,
                            content: extracted.text,
                            pendingOcr: false,
                            inputTokens: extracted.inputTokens,
                            outputTokens: extracted.outputTokens
                        };
                    } catch (ocrError) {
                        console.error(`Deferred OCR failed for ${f.name}:`, ocrError);
                        return { ...f, pendingOcr: false };
                    }
                }));
                if (effectiveFiles.some((f, i) => f !== uploadedFiles[i])) {
                    setUploadedFiles(effectiveFiles);
                }

                const sourceMaterial = effectiveFiles
                    .filter(f => f.content && f.content.trim().length > 0)
                    .map(f => `File: ${f.name}\n---\n${f.content}\n---`)
                    .join('\n\n');
                const uploadedFileNames = effectiveFiles.map(f => f.name);

                // 3. Upload files (if any)
                const uploadedProjectFiles = await persistProjectFiles(user.uid, createdProjectId, effectiveFiles);

                if (uploadedProjectFiles.length > 0) {
                    await updateProject(user.uid, createdProjectId, { files: uploadedProjectFiles });
                }

                // 4. Navigate to dashboard immediately (Firestore listener on dashboard picks up status changes)
                navigate('/', { replace: true });

                // 5. Start generation (fire and forget - updates Firestore directly)
                try {
                    await generateSlidesFromDocument(
                        topic,
                        gradeLevel,
                        subject,
                        sourceMaterial,
                        numSlides,
                        useWebSearch,
                        bulletsPerSlide,
                        additionalInstructions,
                        createdProjectId,
                        uploadedFileNames
                    );
                } catch (genError) {
                    console.error("Generation start error:", genError);
                    // If project was created but generation failed to start
                    await updateProject(user.uid, createdProjectId, {
                        status: 'failed',
                        generationError: "Failed to start generation. Please try again."
                    });
                    setError("Failed to start generation. Please try again.");
                    setIsLoading(false);
                }
            }
        } catch (e) {
            console.error(e);
            setError("Failed to start generation. Please try again.");
            setIsLoading(false);
        }
    }, [topic, gradeLevel, subject, uploadedFiles, numSlides, useWebSearch, bulletsPerSlide, additionalInstructions, user, navigate, currentProjectId]);

    const handleRetry = async (force = false) => {
        if (!projectId || !user || isRetrying) return;

        try {
            setIsRetrying(true);
            setError(null);
            setIsLoading(true);
            setGenerationProgress(0);

            // 1. Get current project data to get parameters
            const projectRef = doc(db, 'users', user.uid, 'projects', projectId);
            const projectDoc = await getDoc(projectRef);

            if (!projectDoc.exists()) {
                setError("Project not found");
                setIsLoading(false);
                return;
            }

            const projectData = projectDoc.data() as ProjectData;

            // Validation: Ensure project is in failed state (or forced retry from stuck state)
            if (projectData.status !== 'failed' && !force) {
                setError("Project is not in a failed state");
                setIsLoading(false);
                return;
            }

            // 2. Reset status to generating
            await updateDoc(projectRef, {
                status: 'generating',
                generationProgress: 0,
                generationPhase: 'research',
                generationMessage: 'Researching content',
                generationStartedAt: serverTimestamp(),
                generationError: deleteField(),
                updatedAt: serverTimestamp()
            });

            // 3. Reconstruct source material from project files (filter empty content)
            const projectFiles = projectData.files || [];
            const sourceMaterial = projectFiles.length > 0
                ? projectFiles
                    .filter((f: ProjectFile) => f.extractedContent && f.extractedContent.trim().length > 0)
                    .map((f: ProjectFile) => `File: ${f.name}\n---\n${f.extractedContent}\n---`)
                    .join('\n\n')
                : "";

            const uploadedFileNames = projectFiles.map((f: ProjectFile) => f.name);

            // 4. Trigger generation
            await generateSlidesFromDocument(
                projectData.topic,
                projectData.gradeLevel,
                projectData.subject,
                sourceMaterial,
                numSlides,
                useWebSearch,
                bulletsPerSlide,
                projectData.additionalInstructions || "",
                projectId,
                uploadedFileNames
            ).catch(async (err) => {
                console.error("Retry generation call failed:", err);
                await updateDoc(projectRef, {
                    status: 'failed',
                    generationError: err.message || "Failed to start generation",
                    updatedAt: serverTimestamp()
                });
            });

        } catch (err: unknown) {
            console.error("Error retrying generation:", err);
            const message = err instanceof Error ? err.message : "Failed to retry generation";
            setError(message);
            setIsLoading(false);
        } finally {
            setIsRetrying(false);
        }
    };

    useEffect(() => {
        if (!shareToken) {
            setShareUrl(null);
            setShareCopied(false);
            return;
        }
        setShareUrl(buildShareUrl(shareToken));
    }, [shareToken]);

    const handleShareLink = useCallback(() => {
        if (!shareToken) return;
        setShowSharePanel(true);
    }, [shareToken]);

    const handleCopyShareLink = useCallback(async () => {
        if (!shareUrl) return;
        try {
            await navigator.clipboard.writeText(shareUrl);
            setShareCopied(true);
        } catch (clipboardError) {
            console.warn('Clipboard write blocked, falling back to manual copy.', clipboardError);
            window.prompt('Copy this share link:', shareUrl);
            setShareCopied(false);
        }
    }, [shareUrl]);

    const handlePublishToggle = useCallback(async () => {
        if (!user || !currentProjectId || isPublishUpdating || projectStatus !== 'completed') return;
        setIsPublishUpdating(true);
        setError(null);
        const next = !isPublished;
        try {
            const projectRef = doc(db, 'users', user.uid, 'projects', currentProjectId);
            await updateDoc(projectRef, { isPublished: next, updatedAt: serverTimestamp() });
            setIsPublished(next);
            if (next) {
                logDeckPublishedOnce(currentProjectId, { grade_level: gradeLevel, subject });
            } else {
                logAnalyticsEvent(ANALYTICS_EVENTS.DECK_UNPUBLISHED, { project_id: currentProjectId });
            }
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Failed to update publish status.');
        } finally {
            setIsPublishUpdating(false);
        }
    }, [user, currentProjectId, isPublishUpdating, isPublished, projectStatus]);

    const handleUpdateSlide = (index: number, patch: Partial<Slide>) => {
        setSlides(prevSlides => {
            if (!prevSlides) return prevSlides;
            const newSlides = [...prevSlides]; // Shallow copy array
            const oldSlide = newSlides[index];
            if (!oldSlide) return prevSlides; // Safety check

            // Merge patch into local state
            newSlides[index] = { ...oldSlide, ...patch };

            // Immediate Atomic Update (Debounce can be handled by UI if needed, but Firestore handles rapid writes well on different docs)
            if (user && currentProjectId && oldSlide.id) {
                // Fire and forget (or track pending state if robust)
                // We pass ONLY the patch to the service
                updateSlide(user.uid, currentProjectId, oldSlide.id, patch).catch(console.error);
            }

            return newSlides;
        });
    };

    return (
        <div className="flex flex-1 overflow-hidden relative z-10 h-full bg-background">
            {/* Mobile Header / Toggle */}
            <div className="fixed top-4 left-4 z-[60] md:hidden flex items-center gap-2">
                <button
                    onClick={() => setIsSidebarOpen(true)}
                    aria-label="Open settings"
                    className="flex items-center justify-center p-2.5 bg-primary text-white rounded-xl shadow-lg shadow-primary/20 border border-white/20 active:scale-95 transition-all"
                    title="Open Settings"
                >
                    <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor" className="w-5 h-5">
                        <path strokeLinecap="round" strokeLinejoin="round" d="M10.5 6h9.75M10.5 6a1.5 1.5 0 1 1-3 0m3 0a1.5 1.5 0 1 0-3 0M3.75 6H7.5m3 12h9.75m-9.75 0a1.5 1.5 0 1 1-3 0m3 0a1.5 1.5 0 1 0-3 0m-3.75 0H7.5m9-6h3.75m-3.75 0a1.5 1.5 0 1 1-3 0m3 0a1.5 1.5 0 1 0-3 0m-9.75 0h9.75" />
                    </svg>
                    {(!slides || slides.length === 0) && <span className="ml-2 text-sm font-bold">Configure</span>}
                </button>
            </div>



            {/* Mobile Backdrop */}
            {isSidebarOpen && (
                <div
                    className="fixed inset-0 bg-slate-900/40 backdrop-blur-sm z-[70] md:hidden animate-fade-in"
                    onClick={() => setIsSidebarOpen(false)}
                    onKeyDown={(event) => {
                        if (event.key === 'Enter' || event.key === ' ') {
                            event.preventDefault();
                            setIsSidebarOpen(false);
                        }
                    }}
                    role="button"
                    tabIndex={0}
                    aria-label="Close settings panel"
                />
            )}

            {/* Sidebar Container */}
            <aside
                className={`
                    fixed inset-y-0 left-0 z-[80] w-[85%] max-w-[400px] bg-white shadow-2xl transform transition-transform duration-300 ease-out flex flex-col h-full
                    md:relative md:translate-x-0 md:w-[400px] md:shadow-none md:border-r md:border-border-light md:z-20
                    ${isSidebarOpen ? 'translate-x-0' : '-translate-x-full'}
                `}
            >
                <div className="p-6 border-b border-border-light flex justify-between items-center bg-white sticky top-0 z-10">
                    <div className="flex items-center gap-4">
                        <button
                            onClick={() => navigate('/')}
                            className="flex items-center space-x-2 text-secondary-text hover:text-primary transition-colors group"
                        >
                            <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor" className="w-5 h-5 group-hover:-translate-x-1 transition-transform">
                                <path strokeLinecap="round" strokeLinejoin="round" d="M10.5 19.5L3 12m0 0l7.5-7.5M3 12h18" />
                            </svg>
                            <span className="font-bold text-sm">Dashboard</span>
                        </button>
                        <Link
                            to="/explore"
                            className="flex items-center space-x-1.5 text-secondary-text hover:text-primary transition-colors text-sm font-semibold"
                        >
                            <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-4 h-4" aria-hidden="true">
                                <path strokeLinecap="round" strokeLinejoin="round" d="M12 21a9.004 9.004 0 0 0 8.716-6.747M12 21a9.004 9.004 0 0 1-8.716-6.747M12 21c2.485 0 4.5-4.03 4.5-9S14.485 3 12 3m0 18c-2.485 0-4.5-4.03-4.5-9S9.515 3 12 3m0 0a8.997 8.997 0 0 1 7.843 4.582M12 3a8.997 8.997 0 0 0-7.843 4.582m15.686 0A11.953 11.953 0 0 1 12 10.5c-2.998 0-5.74-1.1-7.843-2.918m15.686 0A8.959 8.959 0 0 1 21 12c0 .778-.099 1.533-.284 2.253m0 0A17.919 17.919 0 0 1 12 16.5a17.92 17.92 0 0 1-8.716-2.247m0 0A8.966 8.966 0 0 1 3 12c0-1.064.208-2.082.584-3m0 0A11.953 11.953 0 0 1 12 4.5" />
                            </svg>
                            <span>Explore</span>
                        </Link>
                    </div>

                    <button
                        onClick={() => setIsSidebarOpen(false)}
                        aria-label="Close settings"
                        className="md:hidden p-2 text-secondary-text hover:bg-slate-100 rounded-lg transition-colors"
                    >
                        <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={2.5} stroke="currentColor" className="w-5 h-5">
                            <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                        </svg>
                    </button>
                </div>

                <div className="flex-1 overflow-y-auto p-6 scrollbar-thin scrollbar-thumb-slate-300 scrollbar-track-transparent">
                    <InputForm
                        topic={topic}
                        setTopic={setTopic}
                        gradeLevel={gradeLevel}
                        setGradeLevel={setGradeLevel}
                        subject={subject}
                        setSubject={setSubject}
                        projectId={currentProjectId}
                        onFilesSelected={handleFilesSelected}
                        uploadedFiles={uploadedFiles}
                        onRemoveFile={handleRemoveFile}
                        numSlides={numSlides}
                        setNumSlides={setNumSlides}
                        useWebSearch={useWebSearch}
                        setUseWebSearch={setUseWebSearch}
                        onSubmit={handleGenerateSlides}
                        isLoading={isLoading}
                        bulletsPerSlide={bulletsPerSlide}
                        setBulletsPerSlide={setBulletsPerSlide}
                        additionalInstructions={additionalInstructions}
                        setAdditionalInstructions={setAdditionalInstructions}
                        showQuickStart={!projectId}
                    />
                </div>
            </aside>

            {/* Main Content */}
            <main id="main-content" className="flex-1 overflow-y-auto w-full relative scrollbar-thin scrollbar-thumb-slate-300 scrollbar-track-transparent h-full">
                <div className="container mx-auto px-4 py-8 md:p-8 max-w-7xl pt-20 md:pt-8">
                    {currentProjectId && projectStatus === 'completed' && (
                        <div className="mb-4 flex flex-wrap items-center gap-2">
                            <span
                                className={`px-2 py-1 rounded-md text-[10px] font-bold uppercase tracking-wider border ${
                                    isPublished
                                        ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                                        : 'bg-slate-100 text-slate-600 border-slate-200'
                                }`}
                            >
                                {isPublished ? 'Live in Explore' : 'Draft — anyone with the link can view'}
                            </span>
                            <button
                                type="button"
                                onClick={() => void handlePublishToggle()}
                                disabled={isPublishUpdating}
                                className="px-3 py-1.5 rounded-lg bg-primary text-white text-xs font-semibold hover:bg-primary/90 transition-colors disabled:opacity-50 disabled:cursor-not-allowed min-h-[36px]"
                            >
                                {isPublishUpdating ? 'Saving…' : isPublished ? 'Unpublish' : 'Publish to Explore'}
                            </button>
                        </div>
                    )}
                    {justRemixed && (
                        <p className="mb-4 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-[13px] text-emerald-800">
                            Saved to your Studio as a private draft — customize it, then publish your version.
                        </p>
                    )}
                    {(parentAttribution?.shareToken || rootAttribution?.shareToken) && (
                        <p className="mb-6 text-[13px] text-secondary-text">
                            {parentAttribution?.shareToken ? (
                                <>
                                    Based on{' '}
                                    <Link
                                        to={`/share/${parentAttribution.shareToken}`}
                                        className="font-semibold text-primary hover:underline"
                                    >
                                        {parentAttribution.title}
                                    </Link>
                                </>
                            ) : null}
                            {parentAttribution?.shareToken && rootAttribution?.shareToken && rootAttribution.shareToken !== parentAttribution.shareToken ? ' • ' : null}
                            {rootAttribution?.shareToken && (!parentAttribution?.shareToken || rootAttribution.shareToken !== parentAttribution.shareToken) ? (
                                <>
                                    Started by{' '}
                                    {rootAttribution.title}
                                </>
                            ) : null}
                        </p>
                    )}
                    {isLoading && isGenerationStuck && (
                        <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800" role="status">
                            <span>Generation is taking longer than expected. You can retry now or wait for it to finish.</span>
                            <button
                                type="button"
                                onClick={() => void handleRetry(true)}
                                disabled={isRetrying}
                                className="rounded-lg border border-amber-300 bg-white px-3 py-1.5 text-xs font-semibold text-amber-800 transition-colors hover:bg-amber-100 disabled:cursor-not-allowed disabled:opacity-60"
                            >
                                {isRetrying ? 'Retrying…' : 'Retry generation'}
                            </button>
                        </div>
                    )}
                    <SlideDeck
                        slides={slides}
                        sources={sources}
                        researchContent={researchContent}
                        projectTitle={projectTitle || topic}
                        projectTopic={projectTopic || topic}
                        projectGradeLevel={gradeLevel}
                        projectSubject={subject}
                        isLoading={isLoading}
                        error={error}
                        onUpdateSlide={handleUpdateSlide}
                        userId={user.uid}
                        projectId={currentProjectId}
                        generationProgress={generationProgress}
                        generationPhase={generationPhase}
                        generationMessage={generationMessage}
                        generationStartedAtMs={generationStartedAtMs}
                        onRetry={() => { void handleRetry(); }}
                        onShare={handleShareLink}
                        shareUrl={showSharePanel ? shareUrl : null}
                        shareCopied={shareCopied}
                        onCopyShare={handleCopyShareLink}
                        shareDisabled={projectStatus === 'generating' || !shareToken}
                    />
                </div>
            </main>
        </div>
    );
};
