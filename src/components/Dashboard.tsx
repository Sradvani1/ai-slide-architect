import React, { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { User, signOut } from 'firebase/auth';
import { auth, db } from '../firebaseConfig';
import { createProject, deleteProject } from '../services/projectService';
import { collection, doc, query, orderBy, onSnapshot, getDocs, getCountFromServer, limit, Timestamp, updateDoc, serverTimestamp } from 'firebase/firestore';
import { isError, isFirestoreTimestamp } from '../utils/typeGuards';
import { GRADE_LEVELS, SUBJECTS } from '@shared/constants';
import { ANALYTICS_EVENTS } from '@shared/constants';
import { logAnalyticsEvent } from '../utils/analytics';
import { PptxIcon } from './icons';
import { ConfirmDialog } from './ConfirmDialog';
import type { Slide, ProjectData } from '../types';

type PublishFilter = 'all' | 'drafts' | 'published';
type DashboardProject = ProjectData & { slideCount?: number };

const isPublishedDeck = (project: ProjectData): boolean => project.isPublished === true;

const getParentTitle = (project: ProjectData): string | undefined =>
    project.parent?.title || (project as { remixedFrom?: { sourceTitle?: string } }).remixedFrom?.sourceTitle;

interface DashboardProps {
    user: User;
}

export const Dashboard: React.FC<DashboardProps> = ({ user }) => {
    const navigate = useNavigate();
    const [projects, setProjects] = useState<DashboardProject[]>([]);
    const [isLoading, setIsLoading] = useState(true);
    const [filterGradeLevel, setFilterGradeLevel] = useState('');
    const [filterSubject, setFilterSubject] = useState('');
    const [filterSectionOpen, setFilterSectionOpen] = useState(false);
    const [publishFilter, setPublishFilter] = useState<PublishFilter>('all');
    const [actionError, setActionError] = useState<string | null>(null);
    const [openMenuId, setOpenMenuId] = useState<string | null>(null);
    const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);

    const isNewUser = sessionStorage.getItem('slidesedu_is_new_user') === '1';
    const firstName = user.displayName ? user.displayName.split(' ')[0] : 'User';
    const welcomeHeading = isNewUser
        ? `Welcome, ${firstName}`
        : `Welcome back, ${firstName}`;

    const publishedCount = useMemo(() => projects.filter(isPublishedDeck).length, [projects]);
    const draftCount = projects.length - publishedCount;

    const filteredProjects = useMemo(() => {
        return projects.filter(
            (p) =>
                (publishFilter === 'all' ||
                    (publishFilter === 'published' && isPublishedDeck(p)) ||
                    (publishFilter === 'drafts' && !isPublishedDeck(p))) &&
                (filterGradeLevel === '' || p.gradeLevel === filterGradeLevel) &&
                (filterSubject === '' || p.subject === filterSubject)
        );
    }, [projects, filterGradeLevel, filterSubject, publishFilter]);

    useEffect(() => {
        if (!user?.uid) return;

        const projectsRef = collection(db, 'users', user.uid, 'projects');
        const q = query(projectsRef, orderBy('updatedAt', 'desc'), limit(50));

        let isMounted = true;
        let fallbackUnsubscribe: (() => void) | null = null;

        const unsubscribe = onSnapshot(q, async (snapshot) => {
            const projectsData = await Promise.all(
                snapshot.docs.map(async (doc) => {
                    const projectMetadata = doc.data() as Omit<ProjectData, 'id'>;
                    const projectData: DashboardProject = {
                        id: doc.id,
                        ...projectMetadata
                    };

                    // Skip the count for generating projects — it is unreliable mid-write.
                    // Aggregation avoids reading every slide document just to count.
                    let slideCount = 0;
                    if (projectData.status !== 'generating') {
                        const countSnap = await getCountFromServer(collection(doc.ref, 'slides'));
                        slideCount = countSnap.data().count;
                    }

                    return {
                        ...projectData,
                        slideCount
                    };
                })
            );

            if (isMounted) {
                setProjects(projectsData);
                setIsLoading(false);
            }
        }, (error: unknown) => {
            const actualError = isError(error) ? error : new Error(String(error));
            const errorCode = (actualError as { code?: string }).code;
            console.error("Error listening to projects:", actualError);

            // If index error (failed-precondition), fall back to unsorted query
            if (errorCode === 'failed-precondition' && isMounted) {
                console.warn("Firestore index missing, falling back to unsorted query");
                const fallbackQuery = query(projectsRef, limit(50));
                fallbackUnsubscribe = onSnapshot(fallbackQuery, async (fallbackSnapshot) => {
                    const fallbackData = await Promise.all(fallbackSnapshot.docs.map(async (doc) => {
                        const projectMetadata = doc.data() as Omit<ProjectData, 'id'>;
                        let slideCount = 0;
                        if (projectMetadata.status !== 'generating') {
                            const countSnap = await getCountFromServer(collection(db, 'users', user.uid, 'projects', doc.id, 'slides'));
                            slideCount = countSnap.data().count;
                        }
                        return { id: doc.id, ...projectMetadata, slideCount } as DashboardProject;
                    }));

                    // Add sorting to fallback results
                    fallbackData.sort((a, b) => {
                        const timeA = a.updatedAt?.toMillis() || 0;
                        const timeB = b.updatedAt?.toMillis() || 0;
                        return timeB - timeA;
                    });
                    if (isMounted) {
                        setProjects(fallbackData);
                        setIsLoading(false);
                    }
                });
            } else if (isMounted) {
                setIsLoading(false);
            }
        });

        return () => {
            isMounted = false;
            unsubscribe();
            if (fallbackUnsubscribe) fallbackUnsubscribe();
        };
    }, [user.uid]);

    const handleSignOut = async () => {
        await signOut(auth);
    };

    const handleDeleteProject = (e: React.MouseEvent, projectId: string) => {
        e.stopPropagation(); // Prevent card click
        setPendingDeleteId(projectId);
    };

    const confirmDeleteProject = async () => {
        if (!pendingDeleteId) return;
        await deleteProject(user.uid, pendingDeleteId);
        setProjects(prev => prev.filter(p => p.id !== pendingDeleteId));
        setPendingDeleteId(null);
    };

    const handlePublish = async (e: React.MouseEvent, projectId: string) => {
        e.stopPropagation();
        setActionError(null);
        try {
            await updateDoc(doc(db, 'users', user.uid, 'projects', projectId), {
                isPublished: true,
                updatedAt: serverTimestamp(),
            });
            setProjects(prev => prev.map(p => (p.id === projectId ? { ...p, isPublished: true } : p)));
            logAnalyticsEvent(ANALYTICS_EVENTS.DECK_PUBLISHED, { project_id: projectId });
        } catch (err) {
            setActionError(err instanceof Error ? err.message : 'Failed to publish deck.');
        }
    };

    const handleUnpublish = async (e: React.MouseEvent, projectId: string) => {
        e.stopPropagation();
        setActionError(null);
        try {
            await updateDoc(doc(db, 'users', user.uid, 'projects', projectId), {
                isPublished: false,
                updatedAt: serverTimestamp(),
            });
            setProjects(prev => prev.map(p => (p.id === projectId ? { ...p, isPublished: false } : p)));
            logAnalyticsEvent(ANALYTICS_EVENTS.DECK_UNPUBLISHED, { project_id: projectId });
        } catch (err) {
            setActionError(err instanceof Error ? err.message : 'Failed to unpublish deck.');
        }
    };

    const handleDuplicate = async (e: React.MouseEvent, project: DashboardProject) => {
        e.stopPropagation();
        setActionError(null);
        if (project.status !== 'completed') {
            setActionError('Only completed decks can be duplicated.');
            return;
        }
        try {
            const slidesSnap = await getDocs(collection(db, 'users', user.uid, 'projects', project.id!, 'slides'));
            const slides = slidesSnap.docs.map(d => d.data() as Slide);
            const cleanSlides = slides.map((slide) => ({
                ...slide,
                generatedImages: (slide.generatedImages ?? []).map(({ downloadToken: _downloadToken, ...img }) => img),
            }));
            const newId = await createProject(user.uid, {
                title: `${project.title || 'Untitled Deck'} (variant)`,
                topic: project.topic,
                gradeLevel: project.gradeLevel,
                subject: project.subject,
                additionalInstructions: project.additionalInstructions,
                slides: cleanSlides,
                sources: project.sources,
                researchContent: project.researchContent,
                status: 'completed',
                isPublished: false,
            });
            navigate(`/project/${newId}`);
        } catch (err) {
            setActionError(err instanceof Error ? err.message : 'Failed to duplicate deck.');
        }
    };

    const formatDate = (timestamp: Timestamp | Date | null | undefined): string => {
        if (!timestamp) return '';
        // Handle Firestore Timestamp or Date object
        const date = isFirestoreTimestamp(timestamp) ? timestamp.toDate() : new Date(timestamp as any);
        return new Intl.DateTimeFormat('en-US', {
            month: 'short',
            day: 'numeric',
            year: 'numeric',
            hour: 'numeric',
            minute: '2-digit',
            hour12: true
        }).format(date);
    };

    return (
        <div className="min-h-screen flex flex-col relative overflow-hidden">
            {/* Background - Clean Light Mode is handled by body bg-slate-50 in index.css */}

            {/* Navbar - Minimalist Light */}
            <header className="relative z-10 w-full px-6 py-4 flex justify-between items-center bg-transparent border-b border-[rgba(0,0,0,0.06)]">
                <div className="flex items-center space-x-3">
                    <div className="w-8 h-8 rounded-lg bg-gradient-to-br from-primary to-accent flex items-center justify-center opacity-90 shadow-sm">
                        <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor" className="w-5 h-5 text-white">
                            <path strokeLinecap="round" strokeLinejoin="round" d="M3.75 3v11.25A2.25 2.25 0 0 0 6 16.5h2.25M3.75 3h-1.5m1.5 0h16.5m0 0h1.5m-1.5 0v11.25A2.25 2.25 0 0 1 18 16.5h-2.25m-7.5 0h7.5m-7.5 0-1 3m8.5-3 1 3m0 0 .5 1.5m-.5-1.5h-9.5m0 0-.5 1.5M9 11.25v1.5M12 9v3.75m3-6v6" />
                        </svg>
                    </div>
                    <span className="font-semibold text-[22px] tracking-tight text-primary-text">SlidesEdu</span>
                </div>

                <div className="flex items-center gap-3">
                    <Link
                        to="/explore"
                        className="hidden sm:inline-flex items-center gap-2 px-4 py-2 rounded-lg border border-primary/25 text-sm font-semibold text-primary hover:bg-primary/5 transition-colors min-h-[44px]"
                    >
                        <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-4 h-4" aria-hidden="true">
                            <path strokeLinecap="round" strokeLinejoin="round" d="M12 21a9.004 9.004 0 0 0 8.716-6.747M12 21a9.004 9.004 0 0 1-8.716-6.747M12 21c2.485 0 4.5-4.03 4.5-9S14.485 3 12 3m0 18c-2.485 0-4.5-4.03-4.5-9S9.515 3 12 3m0 0a8.997 8.997 0 0 1 7.843 4.582M12 3a8.997 8.997 0 0 0-7.843 4.582m15.686 0A11.953 11.953 0 0 1 12 10.5c-2.998 0-5.74-1.1-7.843-2.918m15.686 0A8.959 8.959 0 0 1 21 12c0 .778-.099 1.533-.284 2.253m0 0A17.919 17.919 0 0 1 12 16.5a17.92 17.92 0 0 1-8.716-2.247m0 0A8.966 8.966 0 0 1 3 12c0-1.064.208-2.082.584-3m0 0A11.953 11.953 0 0 1 12 4.5" />
                        </svg>
                        Explore
                    </Link>
                    <button
                        type="button"
                        onClick={handleSignOut}
                        className="group flex items-center space-x-2 cursor-pointer px-2 py-1.5 sm:px-[8px] sm:py-[6px] rounded-[20px] bg-[#F5F5F5] border border-[#D1D5D8] transition-colors transition-shadow hover:bg-white hover:border-primary hover:shadow-[0_1px_3px_rgba(33,128,234,0.1)]"
                        title="Click to Sign Out"
                        aria-label="Sign out"
                    >
                        <div className="w-[30px] h-[30px] rounded-full bg-primary flex items-center justify-center text-xs font-bold text-white shadow-sm">
                            {user.displayName ? user.displayName.charAt(0).toUpperCase() : "U"}
                        </div>
                        <span className="hidden sm:block text-sm font-medium text-secondary-text group-hover:text-primary-text transition-colors">
                            {user.displayName || user.email?.split('@')[0]}
                        </span>
                        <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-4 h-4 text-[#627C81] group-hover:text-error transition-colors ml-1" aria-hidden="true">
                            <path strokeLinecap="round" strokeLinejoin="round" d="M15.75 9V5.25A2.25 2.25 0 0 0 13.5 3h-6a2.25 2.25 0 0 0-2.25 2.25v13.5A2.25 2.25 0 0 0 7.5 21h6a2.25 2.25 0 0 0 2.25-2.25V15m3 0 3-3m0 0-3-3m3 3H9" />
                        </svg>
                    </button>
                </div>
            </header>

            {/* Content */}
            <main id="main-content" className="relative z-10 flex-1 container mx-auto p-8 max-w-7xl animate-fade-in">

                <div className="flex flex-col md:flex-row justify-between items-start md:items-end mb-8 gap-6">
                    <div>
                        <h1 className="text-3xl font-bold text-primary-text tracking-tight">{welcomeHeading}</h1>
                        <p className="text-secondary-text mt-2 max-w-xl">
                            Your studio is private — publish your best decks to Explore.
                        </p>
                    </div>
                    <div className="flex flex-col sm:flex-row gap-3 w-full md:w-auto">
                        <button
                            onClick={() => navigate('/new')}
                            className="btn-primary flex items-center justify-center space-x-2 px-5 py-2.5 shadow-md shadow-primary/10 hover:shadow-lg hover:shadow-primary/20 transition-all text-sm font-semibold min-h-[44px]"
                        >
                            <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor" className="w-4 h-4">
                                <path strokeLinecap="round" strokeLinejoin="round" d="M12 4.5v15m7.5-7.5h-15" />
                            </svg>
                            <span>New Deck</span>
                        </button>
                    </div>
                </div>

                {!isLoading && projects.length > 0 && (
                    <div className="mb-6">
                        <div
                            className="inline-flex flex-wrap items-center gap-1 p-1 rounded-lg bg-neutral-bg border border-border-light"
                            role="group"
                            aria-label="Filter by publish status"
                        >
                            {([
                                { id: 'all' as const, label: 'All', count: projects.length },
                                { id: 'drafts' as const, label: 'Drafts', count: draftCount },
                                { id: 'published' as const, label: 'Published', count: publishedCount },
                            ]).map(({ id, label, count }) => (
                                <button
                                    key={id}
                                    type="button"
                                    onClick={() => setPublishFilter(id)}
                                    aria-pressed={publishFilter === id}
                                    className={`px-4 py-2 rounded-md text-sm font-semibold transition-colors min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 ${
                                        publishFilter === id
                                            ? 'bg-white text-primary shadow-sm border border-primary/15'
                                            : 'text-secondary-text hover:text-primary-text'
                                    }`}
                                >
                                    {label}
                                    <span className="ml-1.5 text-xs font-bold opacity-70">({count})</span>
                                </button>
                            ))}
                        </div>
                    </div>
                )}

                {!isLoading && projects.length > 0 && (
                    <div className="mb-6">
                        <div className="flex flex-wrap items-center gap-3">
                            <button
                                type="button"
                                onClick={() => setFilterSectionOpen((open) => !open)}
                                aria-expanded={filterSectionOpen}
                                aria-controls="dashboard-filter-panel"
                                aria-label={filterSectionOpen ? 'Hide filter options' : 'Show filter options by grade and subject'}
                                className="inline-flex items-center gap-2 px-3 py-2 rounded-md border border-border-light bg-neutral-bg hover:bg-white hover:border-primary/30 text-sm font-semibold text-primary-text transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 min-h-[44px]"
                            >
                                <span>Filter</span>
                                {(filterGradeLevel !== '' || filterSubject !== '') && (
                                    <span
                                        className="inline-flex items-center justify-center min-w-[20px] h-5 px-1.5 rounded-full bg-primary/15 text-primary text-xs font-bold"
                                        aria-label={`${filterGradeLevel !== '' && filterSubject !== '' ? '2' : '1'} filter${filterGradeLevel !== '' && filterSubject !== '' ? 's' : ''} active`}
                                    >
                                        {[filterGradeLevel, filterSubject].filter(Boolean).length}
                                    </span>
                                )}
                                <svg
                                    xmlns="http://www.w3.org/2000/svg"
                                    fill="none"
                                    viewBox="0 0 24 24"
                                    strokeWidth={2}
                                    stroke="currentColor"
                                    className={`w-4 h-4 text-secondary-text transition-transform ${filterSectionOpen ? 'rotate-180' : ''}`}
                                    aria-hidden
                                >
                                    <path strokeLinecap="round" strokeLinejoin="round" d="m19.5 8.25-7.5 7.5-7.5-7.5" />
                                </svg>
                            </button>
                            {filteredProjects.length === 0 && (filterGradeLevel !== '' || filterSubject !== '') && (
                                <button
                                    type="button"
                                    onClick={() => {
                                        setFilterGradeLevel('');
                                        setFilterSubject('');
                                    }}
                                    aria-label="Clear grade and subject filters"
                                    className="text-sm font-medium text-primary hover:text-primary/80 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 rounded-md px-2 py-1.5 min-h-[44px]"
                                >
                                    Clear filters
                                </button>
                            )}
                        </div>
                        <div
                            id="dashboard-filter-panel"
                            role="region"
                            aria-label="Filter by grade and subject"
                            className={`transition-[height,opacity] duration-200 ease-out ${filterSectionOpen ? 'opacity-100 overflow-visible' : 'opacity-0 h-0 overflow-hidden'}`}
                        >
                            {filterSectionOpen && (
                                <div className="flex flex-wrap items-center gap-4 pt-4">
                                    <div className="min-w-[120px]">
                                        <select
                                            value={filterGradeLevel}
                                            onChange={(e) => {
                                                setFilterGradeLevel(e.target.value);
                                                (e.target as HTMLSelectElement).blur();
                                            }}
                                            className="input-field appearance-none w-full min-w-0"
                                            aria-label="Filter by grade level"
                                        >
                                            <option value="">All grades</option>
                                            {GRADE_LEVELS.map((grade) => (
                                                <option key={grade} value={grade}>{grade}</option>
                                            ))}
                                        </select>
                                    </div>
                                    <div className="min-w-[180px]">
                                        <select
                                            value={filterSubject}
                                            onChange={(e) => {
                                                setFilterSubject(e.target.value);
                                                (e.target as HTMLSelectElement).blur();
                                            }}
                                            className="input-field appearance-none w-full min-w-0"
                                            aria-label="Filter by subject"
                                        >
                                            <option value="">All subjects</option>
                                            {SUBJECTS.map((subj) => (
                                                <option key={subj} value={subj}>{subj}</option>
                                            ))}
                                        </select>
                                    </div>
                                </div>
                            )}
                        </div>
                    </div>
                )}

                {isLoading ? (
                    <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
                        {[1, 2, 3].map((_, i) => (
                            <div key={i} className="h-48 rounded-xl bg-neutral-bg animate-pulse"></div>
                        ))}
                    </div>
                ) : projects.length === 0 ? (
                    <div className="flex flex-col items-center justify-center py-20 bg-surface rounded-2xl border border-slate-200 shadow-sm">
                        <div className="w-16 h-16 bg-slate-100 rounded-full flex items-center justify-center mb-4 text-slate-400">
                            <PptxIcon className="w-8 h-8" />
                        </div>
                        <h3 className="text-xl font-bold text-primary-text mb-2">No projects yet</h3>
                        <p className="text-secondary-text mb-6">
                            {isNewUser
                                ? 'Start your first deck — it stays private until you publish your best to Explore.'
                                : 'Create a deck — it stays private until you publish your best to Explore.'}
                        </p>
                        <div className="flex flex-col sm:flex-row gap-3">
                            <Link
                                to="/explore"
                                className="inline-flex items-center justify-center px-5 py-2.5 rounded-lg border border-primary/30 text-sm font-semibold text-primary hover:bg-primary/5 transition-colors min-h-[44px]"
                            >
                                Explore Decks
                            </Link>
                            <button
                                onClick={() => navigate('/new')}
                                className="btn-primary px-5 py-2.5 text-sm font-semibold min-h-[44px]"
                            >
                                Create a Deck
                            </button>
                        </div>
                    </div>
                ) : filteredProjects.length === 0 ? (
                    <div className="flex flex-col items-center justify-center py-20 bg-surface rounded-2xl border border-slate-200 shadow-sm">
                        <h3 className="text-xl font-bold text-primary-text mb-2">
                            {publishFilter === 'published'
                                ? 'Nothing published yet'
                                : publishFilter === 'drafts'
                                    ? 'No drafts match these filters'
                                    : 'No decks match these filters'}
                        </h3>
                        <p className="text-secondary-text mb-6 text-center max-w-md">
                            {publishFilter === 'published'
                                ? 'Publish your best deck to share it in Explore.'
                                : 'Try changing the filters above, or create a variant to experiment privately.'}
                        </p>
                        <div className="flex flex-col sm:flex-row gap-3">
                            {(publishFilter !== 'all' || filterGradeLevel !== '' || filterSubject !== '') && (
                                <button
                                    type="button"
                                    onClick={() => {
                                        setPublishFilter('all');
                                        setFilterGradeLevel('');
                                        setFilterSubject('');
                                    }}
                                    aria-label="Clear all filters"
                                    className="text-primary hover:text-primary/80 font-semibold flex items-center justify-center min-h-[44px] px-3 rounded-md focus:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2"
                                >
                                    Clear filters
                                </button>
                            )}
                            <Link
                                to="/explore"
                                className="btn-primary px-5 py-2 text-sm font-semibold min-h-[44px] inline-flex items-center justify-center"
                            >
                                Explore Decks
                            </Link>
                        </div>
                    </div>
                ) : (
                    <>
                    {actionError && (
                        <p className="mb-4 text-sm text-red-600" role="alert">{actionError}</p>
                    )}
                    <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
                        {/* Create New Card (Inline Option) */}
                        <Link
                            to="/new"
                            className="group cursor-pointer rounded-xl border-2 border-dashed border-slate-300 hover:border-primary/50 bg-background hover:bg-surface transition-colors flex flex-col items-center justify-center p-6 min-h-[140px]"
                        >
                            <div className="w-10 h-10 rounded-full bg-neutral-bg group-hover:bg-primary group-hover:text-white text-slate-400 flex items-center justify-center mb-3 transition-colors">
                                <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor" className="w-5 h-5" aria-hidden="true">
                                    <path strokeLinecap="round" strokeLinejoin="round" d="M12 4.5v15m7.5-7.5h-15" />
                                </svg>
                            </div>
                            <span className="font-semibold text-secondary-text group-hover:text-primary transition-colors text-sm">New Project</span>
                        </Link>

                        {filteredProjects.map((project) => {
                            const isGenerating = project.status === 'generating';
                            const published = isPublishedDeck(project);
                            const parentTitle = getParentTitle(project);
                            return (
                            <div
                                key={project.id}
                                aria-busy={isGenerating}
                                aria-disabled={isGenerating}
                                className={`
                                    group/card rounded-xl p-5
                                    border border-[rgba(0,0,0,0.06)]
                                    shadow-[0_1px_3px_rgba(0,0,0,0.08)]
                                    bg-surface
                                    relative flex flex-col min-h-[140px]
                                    ${isGenerating
                                        ? 'cursor-default opacity-60'
                                        : 'hover:shadow-[0_4px_12px_rgba(0,0,0,0.12)] hover:-translate-y-0.5 transition-transform transition-shadow duration-150 ease-out'
                                    }
                                `}
                            >
                                {project.status === 'failed' ? (
                                    <div className="mb-3 inline-flex items-center gap-2 self-start bg-red-50 text-red-600 px-2 py-1 rounded-md text-[10px] font-bold uppercase tracking-wider border border-red-200">
                                        Failed
                                        <button
                                            onClick={(e) => {
                                                e.stopPropagation();
                                                navigate(`/project/${project.id}`);
                                            }}
                                            className="ml-1 px-1.5 py-0.5 bg-red-600 text-white rounded hover:bg-red-700 transition-colors"
                                        >
                                            Retry
                                        </button>
                                    </div>
                                ) : !isGenerating ? (
                                    <div className="mb-3 flex items-center justify-between gap-2">
                                        <span
                                            className={`inline-flex items-center gap-1.5 text-[11px] font-semibold ${
                                                published ? 'text-emerald-700' : 'text-secondary-text'
                                            }`}
                                        >
                                            <span
                                                className={`h-1.5 w-1.5 rounded-full ${published ? 'bg-emerald-500' : 'bg-slate-300'}`}
                                                aria-hidden="true"
                                            />
                                            {published ? 'Live in Explore' : 'Draft'}
                                        </span>
                                        <div className="relative">
                                            <button
                                                type="button"
                                                onClick={(e) => {
                                                    e.stopPropagation();
                                                    setOpenMenuId(openMenuId === project.id ? null : project.id!);
                                                }}
                                                aria-label="More actions"
                                                aria-expanded={openMenuId === project.id}
                                                className="flex h-8 w-8 items-center justify-center rounded-lg text-secondary-text hover:bg-slate-100 hover:text-primary-text transition-colors"
                                            >
                                                <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor" className="w-4 h-4" aria-hidden="true">
                                                    <path strokeLinecap="round" strokeLinejoin="round" d="M12 6.75a.75.75 0 1 0 0-1.5.75.75 0 0 0 0 1.5ZM12 12.75a.75.75 0 1 0 0-1.5.75.75 0 0 0 0 1.5ZM12 18.75a.75.75 0 1 0 0-1.5.75.75 0 0 0 0 1.5Z" />
                                                </svg>
                                            </button>
                                            {openMenuId === project.id && (
                                                <>
                                                    <button
                                                        type="button"
                                                        aria-label="Close menu"
                                                        onClick={(e) => {
                                                            e.stopPropagation();
                                                            setOpenMenuId(null);
                                                        }}
                                                        className="fixed inset-0 z-10 cursor-default bg-transparent"
                                                    />
                                                    <div
                                                        role="menu"
                                                        className="absolute right-0 z-20 mt-1 w-44 overflow-hidden rounded-xl border border-[rgba(0,0,0,0.06)] bg-white py-1 shadow-lg"
                                                        onClick={(e) => e.stopPropagation()}
                                                    >
                                                        {published ? (
                                                            <button
                                                                type="button"
                                                                role="menuitem"
                                                                onClick={(e) => {
                                                                    setOpenMenuId(null);
                                                                    handleUnpublish(e, project.id!);
                                                                }}
                                                                className="block w-full px-4 py-2 text-left text-[13px] font-medium text-secondary-text hover:bg-slate-50 hover:text-primary-text"
                                                            >
                                                                Unpublish
                                                            </button>
                                                        ) : (
                                                            project.status === 'completed' && (
                                                                <button
                                                                    type="button"
                                                                    role="menuitem"
                                                                    onClick={(e) => {
                                                                        setOpenMenuId(null);
                                                                        handlePublish(e, project.id!);
                                                                    }}
                                                                    className="block w-full px-4 py-2 text-left text-[13px] font-medium text-secondary-text hover:bg-slate-50 hover:text-primary-text"
                                                                >
                                                                    Publish to Explore
                                                                </button>
                                                            )
                                                        )}
                                                        <button
                                                            type="button"
                                                            role="menuitem"
                                                            disabled={project.status !== 'completed'}
                                                            onClick={(e) => {
                                                                setOpenMenuId(null);
                                                                handleDuplicate(e, project);
                                                            }}
                                                            className="block w-full px-4 py-2 text-left text-[13px] font-medium text-secondary-text hover:bg-slate-50 hover:text-primary-text disabled:opacity-50"
                                                        >
                                                            Make a variant
                                                        </button>
                                                        {published && project.shareToken && (
                                                            <Link
                                                                to={`/share/${project.shareToken}`}
                                                                role="menuitem"
                                                                onClick={() => setOpenMenuId(null)}
                                                                className="block w-full px-4 py-2 text-left text-[13px] font-medium text-secondary-text hover:bg-slate-50 hover:text-primary-text"
                                                            >
                                                                Copy public link
                                                            </Link>
                                                        )}
                                                        <button
                                                            type="button"
                                                            role="menuitem"
                                                            onClick={(e) => {
                                                                setOpenMenuId(null);
                                                                handleDeleteProject(e, project.id!);
                                                            }}
                                                            className="block w-full px-4 py-2 text-left text-[13px] font-medium text-red-600 hover:bg-red-50"
                                                        >
                                                            Delete
                                                        </button>
                                                    </div>
                                                </>
                                            )}
                                        </div>
                                    </div>
                                ) : null}

                                {isGenerating ? (
                                    <div className="w-full h-full text-left">
                                        <div className="flex items-center gap-2 mb-2">
                                            <svg className="animate-spin h-4 w-4 text-primary" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
                                                <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                                                <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                                            </svg>
                                            <span className="text-sm text-secondary-text font-medium">Generating…</span>
                                        </div>
                                        <h3 className="font-semibold text-[20px] text-primary-text leading-tight line-clamp-2 pr-6 mb-3">
                                            {project.title || "Untitled Project"}
                                        </h3>
                                        <div className="flex items-center gap-2">
                                            {project.subject && (
                                                <span className="bg-[#E8F4F8] text-[#2180EA] px-2 py-1 rounded-[12px] text-[11px] uppercase tracking-[0.5px] font-bold">
                                                    {project.subject}
                                                </span>
                                            )}
                                            <span className="bg-[#F5F5F5] text-[#627C81] px-2 py-1 rounded-[12px] text-[11px] uppercase tracking-[0.5px] font-bold">
                                                {project.gradeLevel || 'N/A'}
                                            </span>
                                        </div>
                                    </div>
                                ) : (
                                    <>
                                        <Link
                                            to={`/project/${project.id}`}
                                            className="w-full flex-1 text-left block"
                                        >
                                            {/* Row 1: Title (Primary Focus) */}
                                            <h3 className="mb-2 min-h-[3.25rem] text-[17px] font-semibold leading-snug text-primary-text line-clamp-2 transition-colors group-hover/card:text-primary">
                                                {project.title || "Untitled Project"}
                                            </h3>
                                            {parentTitle && (
                                                <p className="text-xs text-secondary-text/80 mb-3 line-clamp-1">
                                                    Based on {parentTitle}
                                                </p>
                                            )}

                                            {/* Row 2: Badge Row (Categorical Metadata) */}
                                            <div className="flex items-center gap-2 mb-4">
                                                {project.subject && (
                                                    <span className="bg-[#E8F4F8] text-[#2180EA] px-2 py-1 rounded-[12px] text-[11px] uppercase tracking-[0.5px] font-bold">
                                                        {project.subject}
                                                    </span>
                                                )}
                                                <span className="bg-[#F5F5F5] text-[#627C81] px-2 py-1 rounded-[12px] text-[11px] uppercase tracking-[0.5px] font-bold">
                                                    {project.gradeLevel || 'N/A'}
                                                </span>
                                            </div>

                                            {/* Row 3: Metadata Row (Temporal/Quantitative) */}
                                            <div className="mt-auto flex items-center text-[13px] text-[#627C81]">
                                                <span className="flex items-center">
                                                    <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-3.5 h-3.5 mr-1.5" aria-hidden="true">
                                                        <path strokeLinecap="round" strokeLinejoin="round" d="M19.5 14.25v-2.625a3.375 3.375 0 0 0-3.375-3.375h-1.5A1.125 1.125 0 0 1 13.5 7.125v-1.5a3.375 3.375 0 0 0-3.375-3.375H8.25m2.25 0H5.625c-.621 0-1.125.504-1.125 1.125v17.25c0 .621.504 1.125 1.125 1.125h12.75c.621 0 1.125-.504 1.125-1.125V11.25a9 9 0 0 0-9-9Z" />
                                                    </svg>
                                                    {project.slideCount && project.slideCount > 1 ? project.slideCount - 1 : 0}
                                                </span>
                                                <span className="mx-2">•</span>
                                                <span>{formatDate(project.updatedAt)}</span>
                                            </div>
                                        </Link>
                                        {!isGenerating && project.status !== 'failed' && (
                                            <div className="mt-4 border-t border-[rgba(0,0,0,0.06)] pt-4">
                                                {published ? (
                                                    project.shareToken ? (
                                                        <Link
                                                            to={`/share/${project.shareToken}`}
                                                            onClick={(e) => e.stopPropagation()}
                                                            className="flex min-h-[40px] items-center justify-center rounded-lg border border-primary/30 px-3 py-2 text-[13px] font-semibold text-primary transition-colors hover:bg-primary/5"
                                                        >
                                                            View public
                                                        </Link>
                                                    ) : (
                                                        <button
                                                            type="button"
                                                            onClick={(e) => handleUnpublish(e, project.id!)}
                                                            className="flex min-h-[40px] w-full items-center justify-center rounded-lg border border-border-light px-3 py-2 text-[13px] font-semibold text-secondary-text transition-colors hover:border-primary/30 hover:text-primary-text"
                                                        >
                                                            Unpublish
                                                        </button>
                                                    )
                                                ) : (
                                                    <button
                                                        type="button"
                                                        onClick={(e) => handlePublish(e, project.id!)}
                                                        disabled={project.status !== 'completed'}
                                                        className="flex min-h-[40px] w-full items-center justify-center rounded-lg bg-primary px-3 py-2 text-[13px] font-semibold text-white transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
                                                    >
                                                        Publish to Explore
                                                    </button>
                                                )}
                                            </div>
                                        )}
                                    </>
                                )}
                            </div>
                        );
                        })}
                    </div>
                    </>
                )}
            </main>

            <ConfirmDialog
                open={pendingDeleteId !== null}
                onClose={() => setPendingDeleteId(null)}
                title="Delete this deck?"
                message="This permanently deletes the deck and its slides. This cannot be undone."
                confirmLabel="Delete"
                cancelLabel="Cancel"
                destructive
                onConfirm={confirmDeleteProject}
            />
        </div>
    );
};
