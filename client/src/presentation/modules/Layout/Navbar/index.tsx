import React, { useLayoutEffect, useRef, useState } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import { Menu, X, Database, Leaf, Users, Workflow } from 'lucide-react';
import { motion } from 'framer-motion';
import { cn } from '@/lib/utils';
import { Button } from '@/presentation/components/ui/button';
import { useAppStore } from '@/core/services/store';
import { useResponsiveLayoutMode } from '@/presentation/hooks/useResponsiveLayoutMode';
import { ProfileDialog } from '../ProfileDialog/index';
import { NavBrand } from './components/NavBrand';
import { NavMainActions } from './components/NavMainActions';
import { NavMenus } from './components/NavMenus';
import { NavUserSection } from './components/NavUserSection';
import { AuthService } from '@/core/services/AuthService';

import './workspace-rail.css';
import { getWorkspaceText } from '@/core/utils/workspaceText';

export const Navbar: React.FC = () => {
    const {
        isSidebarOpen, setSidebarOpen, openQueryTab, openInsightsTab,
        activeConnectionId, user, isAiPanelOpen, toggleAiPanel, lang,
        isDesktopModeOnMobile, toggleDesktopModeOnMobile,
    } = useAppStore();

    const navigate = useNavigate();
    const location = useLocation();
    const profileTriggerRef = useRef<HTMLButtonElement>(null);
    const headerRef = useRef<HTMLElement>(null);
    const brandRef = useRef<HTMLDivElement>(null);
    const userSectionRef = useRef<HTMLDivElement>(null);
    const [rail, setRail] = useState<{ center: number; width: number } | null>(null);
    const [isProfileOpen, setIsProfileOpen] = useState(false);
    const [activeProfileTab, setActiveProfileTab] = useState('profile');

    const { isActualMobile, isSmallMobile, isCompactMobileLayout } = useResponsiveLayoutMode();
    const useCompactChrome = isCompactMobileLayout;
    const isSqlRoute = location.pathname.startsWith('/sql-explorer');
    const isNoSqlRoute = location.pathname.startsWith('/nosql');
    const isPipelinesRoute = location.pathname === '/pipelines';

    const text = getWorkspaceText(lang);

    useLayoutEffect(() => {
        const header = headerRef.current;
        const brand = brandRef.current;
        const userSection = userSectionRef.current;
        if (!header || !brand || !userSection) return;

        const updateRail = () => {
            const headerBox = header.getBoundingClientRect();
            const rootFontSize = parseFloat(getComputedStyle(document.documentElement).fontSize);
            const center = headerBox.width / 2 - 5.75 * rootFontSize;
            const leftRoom = center - (brand.getBoundingClientRect().right - headerBox.left) - 8;
            const rightRoom = userSection.getBoundingClientRect().left - headerBox.left - center - 8;
            const width = 2 * Math.max(0, Math.min(leftRoom, rightRoom));
            setRail(previous => previous?.center === center && previous.width === width
                ? previous
                : { center, width });
        };

        updateRail();
        const observer = new ResizeObserver(updateRail);
        [header, brand, userSection].forEach(element => observer.observe(element));
        return () => observer.disconnect();
    }, [lang, useCompactChrome]);

    const handleLogout = async () => {
        await AuthService.logoutAndRedirect('/login');
    };

    return (
        <header ref={headerRef} data-testid="workspace-header" data-workspace-wrap={rail !== null && rail.width < 680} className="workspace-header relative h-14 border-b flex items-center px-4 bg-background/95 backdrop-blur-md select-none shrink-0 sticky top-0 z-[60] w-full max-[1300px]:h-auto max-[1300px]:min-h-14 max-[1300px]:grid max-[1300px]:grid-cols-[auto_1fr] max-[1300px]:gap-y-2 max-[1300px]:py-2 max-[360px]:px-2">
            <ProfileDialog
                isOpen={isProfileOpen}
                onClose={() => setIsProfileOpen(false)}
                initialTab={activeProfileTab}
                returnFocusRef={profileTriggerRef}
            />

            <div ref={brandRef} className="workspace-header-brand absolute left-4 top-1/2 z-10 flex -translate-y-1/2 items-center gap-4 min-w-0 max-[1300px]:relative max-[1300px]:left-0 max-[1300px]:top-auto max-[1300px]:translate-y-0">
                <div className="flex items-center gap-2 shrink-0">
                    {useCompactChrome && !isPipelinesRoute && (
                        <Button variant="ghost" size="icon" className="h-9 w-9" aria-label={isSidebarOpen ? text.navMenus.hideSidebar : text.navMenus.showSidebar} onClick={() => setSidebarOpen(!isSidebarOpen)}>
                            {isSidebarOpen ? <X className="w-5 h-5 text-primary" /> : <Menu className="w-5 h-5" />}
                        </Button>
                    )}
                    <NavBrand isSmallMobile={isSmallMobile && useCompactChrome} onNavigate={navigate} />
                </div>
            </div>

            <div
                className={cn('workspace-rail', useCompactChrome && 'workspace-rail--compact')}
                style={rail ? { '--workspace-center': rail.center + 'px', '--workspace-width': rail.width + 'px' } as React.CSSProperties : undefined}
            >
                {!useCompactChrome && !isPipelinesRoute && (
                    <div className="workspace-rail-start">
                        <NavMainActions
                            activeConnectionId={activeConnectionId}
                            openInsightsTab={openInsightsTab}
                            onNavigate={navigate}
                            lang={lang}
                            isNoSql={isNoSqlRoute}
                        />
                    </div>
                )}

                <div
                    data-testid="workspace-mode-switcher"
                    className="workspace-rail-picker relative isolate flex flex-none items-center gap-0.5 rounded-xl border border-border/40 bg-muted/40 p-0.5 shadow-inner md:gap-1 md:p-1"
                >
                    {(isSqlRoute || isNoSqlRoute) && (
                        <motion.span
                            aria-hidden="true"
                            className={cn('absolute h-[calc(100%-4px)] rounded-lg shadow-sm md:h-[calc(100%-8px)]', isSqlRoute ? 'bg-gradient-to-r from-blue-600 to-indigo-600' : 'bg-gradient-to-r from-emerald-600 to-green-600')}
                            initial={false}
                            animate={{ x: isSqlRoute ? 0 : (useCompactChrome ? 42 : 82), width: useCompactChrome ? 40 : 78 }}
                            transition={{ type: 'spring', stiffness: 500, damping: 35 }}
                        />
                    )}
                    <button
                        type="button"
                        aria-label="SQL"
                        aria-pressed={isSqlRoute}
                        onClick={() => navigate('/sql-explorer')}
                        className={cn('relative flex items-center justify-center gap-1.5 rounded-lg text-xs font-bold focus-visible:outline-2 focus-visible:outline-ring', useCompactChrome ? 'h-8 w-10' : 'w-[78px] py-1.5', isSqlRoute ? 'text-white' : 'text-muted-foreground hover:text-foreground')}
                    >
                        <Database className="size-3.5" aria-hidden="true" />{!useCompactChrome && 'SQL'}
                    </button>
                    <button
                        type="button"
                        aria-label="NoSQL"
                        aria-pressed={isNoSqlRoute}
                        onClick={() => navigate('/nosql-explorer')}
                        className={cn('relative flex items-center justify-center gap-1.5 rounded-lg text-xs font-bold focus-visible:outline-2 focus-visible:outline-ring', useCompactChrome ? 'h-8 w-10' : 'w-[78px] py-1.5', isNoSqlRoute ? 'text-white' : 'text-muted-foreground hover:text-foreground')}
                    >
                        <Leaf className="size-3.5" aria-hidden="true" />{!useCompactChrome && 'NoSQL'}
                    </button>
                </div>

                <div className="workspace-rail-end">
                    <Button
                        aria-label="Pipelines"
                        aria-current={isPipelinesRoute ? 'page' : undefined}
                        title="Pipelines"
                        variant={isPipelinesRoute ? 'secondary' : 'ghost'}
                        size={useCompactChrome ? 'icon' : 'sm'}
                        className={cn('workspace-pipelines-link shrink-0 gap-1.5', useCompactChrome && 'size-11', isPipelinesRoute ? 'text-primary' : 'text-muted-foreground hover:text-foreground')}
                        onClick={() => navigate('/pipelines')}
                    >
                        <Workflow className="size-4" aria-hidden="true" />
                        {!useCompactChrome && <span>Pipelines</span>}
                    </Button>
                    {!useCompactChrome && !isPipelinesRoute && (
                        <div className="workspace-rail-menus flex shrink-0 items-center border-l border-border/30 pl-2">
                            <NavMenus
                                lang={lang}
                                openQueryTab={openQueryTab}
                                isSidebarOpen={isSidebarOpen}
                                setSidebarOpen={setSidebarOpen}
                                isNoSql={isNoSqlRoute}
                            />
                        </div>
                    )}
                </div>
            </div>

            <div ref={userSectionRef} className="workspace-header-user absolute right-4 top-1/2 z-30 flex -translate-y-1/2 items-center justify-end gap-3 min-w-0 max-[1300px]:relative max-[1300px]:right-0 max-[1300px]:top-auto max-[1300px]:col-start-2 max-[1300px]:row-start-1 max-[1300px]:translate-y-0">
                <div className="flex items-center gap-2 min-w-0">
                    {!useCompactChrome && <div className="h-4 w-px bg-border mx-1" />}
                    <Button
                        variant="ghost"
                        size={useCompactChrome ? "icon" : "sm"}
                        className={cn(
                            "h-8 text-muted-foreground hover:text-foreground transition-colors",
                            useCompactChrome ? "w-8" : "px-3 gap-1.5"
                        )}
                        onClick={() => navigate('/teams')}
                        aria-label={text.navbar.teams}
                        title={text.navbar.teams}
                    >
                        {!useCompactChrome && <span className="font-semibold">{text.navbar.teams}</span>}
                        <Users className={cn("w-4 h-4", useCompactChrome && "text-primary")} />
                    </Button>

                    <NavUserSection
                        profileTriggerRef={profileTriggerRef}
                        user={user} logout={handleLogout} isAiPanelOpen={isAiPanelOpen}
                        toggleAiPanel={toggleAiPanel} isMobile={isActualMobile}
                        isSmallMobile={isSmallMobile && useCompactChrome} isDesktopModeOnMobile={isDesktopModeOnMobile}
                        toggleDesktopModeOnMobile={toggleDesktopModeOnMobile} lang={lang}
                        setActiveProfileTab={setActiveProfileTab} setIsProfileOpen={setIsProfileOpen}
                        navigate={navigate}
                    />
                </div>
            </div>
        </header>
    );
};
