import React from 'react';
import { ExplorerSidebar } from "../Explorer/ExplorerSidebar"
import { MainContent } from "./MainContent"
import { useAppStore } from "@/core/services/store"
import { Navbar } from './Navbar';
import { ConnectionDialog } from '@/presentation/modules/Connection/ConnectionDialog';
import { AiAssistant } from '@/presentation/modules/Query/AiAssistant';
import { isAiEnabled } from '@/core/services/aiAccountPolicy';
import { getWorkspaceText } from '@/core/utils/workspaceText';
import { cn } from "@/lib/utils";
import { useResizablePanel } from '@/presentation/hooks/useResizablePanel';
import { useResponsiveLayoutMode } from '@/presentation/hooks/useResponsiveLayoutMode';
import { useGlobalShortcuts } from '@/presentation/hooks/useGlobalShortcuts';
import { MobileWorkspaceBar } from './MobileWorkspaceBar';
import { getLayoutText } from './layoutI18n';

export function AppShell() {
    useGlobalShortcuts();
    const isSidebarOpen = useAppStore(state => state.isSidebarOpen);
    const setSidebarOpen = useAppStore(state => state.setSidebarOpen);
    const sidebarWidth = useAppStore(state => state.sidebarWidth);
    const setSidebarWidth = useAppStore(state => state.setSidebarWidth);
    const isAiPanelOpen = useAppStore(state => state.isAiPanelOpen);
    const setAiPanelOpen = useAppStore(state => state.setAiPanelOpen);
    const isDesktopModeOnMobile = useAppStore(state => state.isDesktopModeOnMobile);
    const toggleDesktopModeOnMobile = useAppStore(state => state.toggleDesktopModeOnMobile);
    const isResultPanelOpen = useAppStore(state => state.isResultPanelOpen);
    const toggleResultPanel = useAppStore(state => state.toggleResultPanel);
    const lang = useAppStore(state => state.lang);
    const text = getLayoutText(lang);
    const isNoSql = useAppStore(state => {
        const type = state.connections.find(c => c.id === state.activeConnectionId)?.type;
        return type === 'mongodb' || type === 'mongodb+srv';
    });

    const { isActualMobile, isCompactMobileLayout, isSmallMobile, isLandscapeMobile } = useResponsiveLayoutMode();
    const sidebarRef = React.useRef<HTMLElement>(null);
    const mainRef = React.useRef<HTMLElement>(null);
    const explorerButtonRef = React.useRef<HTMLButtonElement>(null);

    const handleToggleSidebar = React.useCallback(() => {
        if (isCompactMobileLayout && !isSidebarOpen) {
            setAiPanelOpen(false);
            requestAnimationFrame(() => {
                const sidebar = sidebarRef.current;
                (sidebar?.querySelector<HTMLElement>('[role="treeitem"][tabindex="0"]') ?? sidebar)?.focus();
            });
        }
        setSidebarOpen(!isSidebarOpen);
    }, [isCompactMobileLayout, isSidebarOpen, setAiPanelOpen, setSidebarOpen]);

    const handleKeyboardOpenTable = React.useCallback(() => {
        if (!isCompactMobileLayout) return;
        setSidebarOpen(false);
        requestAnimationFrame(() => mainRef.current?.focus());
    }, [isCompactMobileLayout, setSidebarOpen]);

    const handleToggleAiPanel = React.useCallback(() => {
        if (isCompactMobileLayout && !isAiPanelOpen) {
            setSidebarOpen(false);
        }
        setAiPanelOpen(!isAiPanelOpen);
    }, [isAiPanelOpen, isCompactMobileLayout, setAiPanelOpen, setSidebarOpen]);

    // Left sidebar drag state
    const leftPanel = useResizablePanel({
        initialWidth: (sidebarWidth && sidebarWidth > 100) ? sidebarWidth : 300,
        minWidth: 250,
        maxWidth: 0.45, // 45vw
        direction: 'left',
        onWidthChange: setSidebarWidth
    });

    // Right AI panel drag state
    const rightPanel = useResizablePanel({
        initialWidth: 380,
        minWidth: 300,
        maxWidth: 0.5, // 50vw
        direction: 'right'
    });

    const placeSqlInQueryTab = React.useCallback((sql: string, runRequestedAt: number | null) => {
        const store = useAppStore.getState();
        const activeTab = store.tabs.find(t => t.id === store.activeTabId);

        if (activeTab && activeTab.type === 'query') {
            store.updateTabMetadata(activeTab.id, { sql, runRequestedAt });
            return;
        }

        store.openQueryTab();

        const nextStore = useAppStore.getState();
        const newActiveTab = nextStore.tabs.find(t => t.id === nextStore.activeTabId);
        if (!newActiveTab) return;

        nextStore.updateTabMetadata(newActiveTab.id, { sql, runRequestedAt });
    }, []);

    const handleInsertGeneratedQuery = React.useCallback((sql: string) => {
        const store = useAppStore.getState();
        const activeConnection = store.connections.find(c => c.id === store.activeConnectionId);

        if (activeConnection?.type === 'mongodb' || activeConnection?.type === 'mongodb+srv') {
            store.setNosqlMqlQuery(sql);
            if (store.nosqlViewMode === 'grid') {
                store.setNosqlViewMode('tree');
            }
            return;
        }

        placeSqlInQueryTab(sql, null);
    }, [placeSqlInQueryTab]);

    const pendingRunRef = React.useRef(false);
    const handleRunGeneratedQuery = React.useCallback(async (sql: string) => {
        if (!sql.trim() || pendingRunRef.current) return;

        const store = useAppStore.getState();
        const connection = store.connections.find(c => c.id === store.activeConnectionId);
        if (!store.isAuthenticated || !store.isAuthBootstrapped || !store.user?.id
            || !connection || connection.allowQueryExecution === false
            || connection.type === 'mongodb' || connection.type === 'mongodb+srv') return;

        const snapshot = {
            accountId: store.user.id,
            accountAiEnabled: store.user.aiEnabled === true,
            policyEnabled: isAiEnabled(),
            tabId: store.activeTabId,
            tab: store.tabs.find(t => t.id === store.activeTabId),
            connectionId: store.activeConnectionId,
            connection,
            database: store.activeDatabase,
            chatId: store.activeAiChatId,
        };

        pendingRunRef.current = true;
        try {
            const confirmed = await window.confirm(`${getWorkspaceText(store.lang).aiMessageBubble.runNow}?\n\n${sql}`);
            if (confirmed !== true) return;

            const current = useAppStore.getState();
            // A confirmation belongs to the captured actor and draft, never a newly selected context.
            if (!current.isAuthenticated || !current.isAuthBootstrapped
                || current.user?.id !== snapshot.accountId
                || (current.user.aiEnabled === true) !== snapshot.accountAiEnabled
                || isAiEnabled() !== snapshot.policyEnabled
                || current.activeTabId !== snapshot.tabId
                || current.tabs.find(t => t.id === current.activeTabId) !== snapshot.tab
                || current.activeConnectionId !== snapshot.connectionId
                || current.connections.find(c => c.id === current.activeConnectionId) !== snapshot.connection
                || current.activeDatabase !== snapshot.database
                || current.activeAiChatId !== snapshot.chatId) return;

            placeSqlInQueryTab(sql, Date.now());
        } finally {
            pendingRunRef.current = false;
        }
    }, [placeSqlInQueryTab]);

    // Sync external sidebar width changes (e.g. from store reset)
    React.useEffect(() => {
        if (!leftPanel.isDragging && sidebarWidth !== leftPanel.width && sidebarWidth >= 250) {
            leftPanel.setWidth(sidebarWidth);
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [sidebarWidth]);

    React.useEffect(() => {
        if (!isCompactMobileLayout) return;
        const targetSidebarWidth = Math.round(window.innerWidth * (isSmallMobile ? 1 : isLandscapeMobile ? 0.76 : 0.9));
        const targetAiWidth = Math.round(window.innerWidth * (isSmallMobile ? 1 : isLandscapeMobile ? 0.78 : 0.92));

        if (!leftPanel.isDragging) {
            leftPanel.setWidth(Math.max(280, targetSidebarWidth));
        }
        if (!rightPanel.isDragging) {
            rightPanel.setWidth(Math.max(300, targetAiWidth));
        }
    }, [isCompactMobileLayout, isLandscapeMobile, isSmallMobile, leftPanel, rightPanel]);

    const anyDragging = leftPanel.isDragging || rightPanel.isDragging;

    return (
        <div className="h-dvh w-full bg-background overflow-hidden flex flex-col">
            <Navbar />

            <div className="flex-1 flex overflow-hidden relative select-none">
                {/* Mobile Backdrop - Left Sidebar */}
                {isCompactMobileLayout && isSidebarOpen && (
                    <div
                        className="absolute inset-0 bg-black/50 z-40 backdrop-blur-sm transition-opacity"
                        onClick={() => setSidebarOpen(false)}
                    />
                )}

                {/* Left Sidebar */}
                <aside
                    ref={sidebarRef}
                    tabIndex={-1}
                    inert={!isSidebarOpen}
                    aria-hidden={!isSidebarOpen || undefined}
                    onKeyDown={(event) => {
                        if (!isCompactMobileLayout || event.key !== 'Escape' || event.defaultPrevented
                            || !event.currentTarget.contains(event.target as Node)) return;
                        event.preventDefault();
                        event.stopPropagation();
                        setSidebarOpen(false);
                        explorerButtonRef.current?.focus();
                    }}
                    style={{
                        width: isSidebarOpen ? `${leftPanel.width}px` : '0px',
                        zIndex: isCompactMobileLayout ? 50 : 10
                    }}
                    className={cn(
                        "h-full border-r bg-card flex-shrink-0 overflow-hidden",
                        isCompactMobileLayout ? "absolute left-0 shadow-2xl z-50" : "relative flex-shrink-0",
                        !isSidebarOpen && "border-none",
                        leftPanel.isDragging ? "" : "transition-[width,transform] duration-300 ease-in-out",
                        isCompactMobileLayout && !isSidebarOpen && "-translate-x-full"
                    )}
                >
                    <div style={{ width: `${leftPanel.width}px` }} className="h-full">
                        <ExplorerSidebar onKeyboardOpenTable={handleKeyboardOpenTable} />
                    </div>
                </aside>

                {isSidebarOpen && (
                    <div
                        onPointerDown={leftPanel.startResizing}
                        className={cn(
                            "absolute top-0 bottom-0 cursor-col-resize z-50 transition-colors group touch-none",
                            "hover:bg-blue-500/20 active:bg-blue-500/40",
                            leftPanel.isDragging && "bg-blue-500/30",
                            isCompactMobileLayout ? "w-5" : "w-3"
                        )}
                        style={{ left: `${leftPanel.width - (isCompactMobileLayout ? 10 : 6)}px` }}
                    >
                        <div className={cn(
                            "absolute top-0 bottom-0 left-1/2 -translate-x-1/2 w-0.5 bg-border transition-colors",
                            "group-hover:bg-blue-500/50 group-active:bg-blue-500",
                            leftPanel.isDragging && "bg-blue-500"
                        )} />
                    </div>
                )}

                {/* Main Content */}
                <main
                    ref={mainRef}
                    tabIndex={-1}
                    inert={isCompactMobileLayout && isSidebarOpen}
                    aria-hidden={isCompactMobileLayout && isSidebarOpen || undefined}
                    className="flex-1 h-full min-w-0 bg-background relative z-10 flex-shrink flex-grow"
                >
                    <MainContent />
                    {anyDragging && <div className="absolute inset-0 z-20" />}
                </main>

                {/* Mobile Backdrop - AI Panel */}
                {isCompactMobileLayout && isAiPanelOpen && (
                    <div
                        className="absolute inset-0 bg-black/50 z-40 backdrop-blur-sm transition-opacity"
                        onClick={() => setAiPanelOpen(false)}
                    />
                )}

                {isAiPanelOpen && (
                    <div
                        onPointerDown={rightPanel.startResizing}
                        className={cn(
                            "absolute top-0 bottom-0 cursor-col-resize z-50 transition-colors group touch-none",
                            "hover:bg-violet-500/20 active:bg-violet-500/40",
                            rightPanel.isDragging && "bg-violet-500/30",
                            isCompactMobileLayout ? "w-5" : "w-3"
                        )}
                        style={{ right: `${rightPanel.width - (isCompactMobileLayout ? 10 : 6)}px` }}
                    >
                        <div className={cn(
                            "absolute top-0 bottom-0 left-1/2 -translate-x-1/2 w-0.5 bg-border transition-colors",
                            "group-hover:bg-violet-500/50 group-active:bg-violet-500",
                            rightPanel.isDragging && "bg-violet-500"
                        )} />
                    </div>
                )}

                {/* AI Chat Panel — Global Right Sidebar */}
                <aside
                    className={cn(
                        "h-full border-l bg-card flex-shrink-0 overflow-hidden",
                        isCompactMobileLayout ? "absolute right-0 shadow-2xl z-50" : "relative flex-shrink-0",
                        !isAiPanelOpen && "border-none",
                        rightPanel.isDragging ? "" : "transition-[width,transform] duration-300 ease-in-out",
                        isCompactMobileLayout && !isAiPanelOpen && "translate-x-full"
                    )}
                    style={{
                        width: isAiPanelOpen ? `${rightPanel.width}px` : '0px'
                    }}
                >
                    <div style={{ width: `${rightPanel.width}px` }} className="h-full">
                        <AiAssistant
                            onInsertQuery={handleInsertGeneratedQuery}
                            onRunQuery={isNoSql ? handleInsertGeneratedQuery : handleRunGeneratedQuery}
                            runActionLabel={isNoSql ? getWorkspaceText(lang).aiMessageBubble.insertToEditor : undefined}
                            onClose={() => setAiPanelOpen(false)}
                        />
                    </div>
                </aside>
            </div>

            {isActualMobile && (
                <MobileWorkspaceBar
                    sidebarButtonRef={explorerButtonRef}
                    sidebarOpen={isSidebarOpen}
                    aiOpen={isAiPanelOpen}
                    desktopModeOnMobile={isDesktopModeOnMobile}
                    onToggleSidebar={handleToggleSidebar}
                    onToggleAi={handleToggleAiPanel}
                    onToggleDesktopMode={toggleDesktopModeOnMobile}
                    onToggleResults={toggleResultPanel}
                    resultsOpen={isResultPanelOpen}
                />
            )}

            <div className="h-6 border-t bg-muted/40 text-xs flex items-center px-4 text-muted-foreground shrink-0">
                {text.ready}
            </div>
            <ConnectionDialog />
        </div>
    )
}
