import React, { useState } from 'react';
import { useDatabaseHierarchy } from '@/presentation/hooks/useDatabase';
import { SchemaTree } from '../Explorer/SchemaTree';
import { useAppStore } from '@/core/services/store';
import { Button } from '@/presentation/components/ui/button';
import { Plus, Search, RefreshCw, Filter, Leaf, Database, ChevronDown } from 'lucide-react';
import { connectionService } from '@/core/services/ConnectionService';
import { useQueryClient } from '@tanstack/react-query';
import { cn } from '@/lib/utils';
import { ConnectionSelector } from '../Explorer/ConnectionSelector';
import { Input } from '@/presentation/components/ui/input';
import { SidebarContextMenu } from '../Explorer/SidebarContextMenu';
import { CreateDatabaseDialog } from '@/presentation/components/Dialogs/CreateDatabaseDialog';
import { DeleteDatabaseDialog } from '@/presentation/components/Dialogs/DeleteDatabaseDialog';
import { handleTreeAction as importedHandleTreeAction } from '../Explorer/treeActions';
import { toast } from 'sonner';
import { getWorkspaceText } from '@/core/utils/workspaceText';
import { SearchService, type SearchResult } from '@/core/services/SearchService';

export const NoSqlSidebar: React.FC = () => {
    const lang = useAppStore(state => state.lang);
    const workspaceText = getWorkspaceText(lang);
    const text = workspaceText.noSqlSidebar;
    const refreshLoadingLabel = workspaceText.explorerSidebar.refreshingHierarchy;
    const refreshedLabel = workspaceText.explorerSidebar.refreshed;
    const pageStates = useAppStore(state => state.pageStates);
    const setPageState = useAppStore(state => state.setPageState);
    const nosqlActiveConnectionId = useAppStore(state => state.nosqlActiveConnectionId);
    const activeConnection = useAppStore(state => state.connections.find(c => c.id === nosqlActiveConnectionId));
    const isNoSql = activeConnection?.type === 'mongodb' || activeConnection?.type === 'mongodb+srv';
    const pageId = React.useMemo(
        () => `nosql-sidebar-${nosqlActiveConnectionId || 'default'}`,
        [nosqlActiveConnectionId],
    );
    const savedSearchTerm = React.useMemo(() => {
        const savedState = pageStates[pageId];
        return savedState && typeof savedState.searchTerm === 'string'
            ? savedState.searchTerm
            : '';
    }, [pageId, pageStates]);

    const [searchTerm, setSearchTerm] = useState(savedSearchTerm);
    const [isCreateDatabaseDialogOpen, setCreateDatabaseDialogOpen] = useState(false);
    const [isDeleteDatabaseDialogOpen, setDeleteDatabaseDialogOpen] = useState(false);
    const [databaseToDelete, setDatabaseToDelete] = useState<string | null>(null);
    const [searchResults, setSearchResults] = useState<SearchResult[]>([]);
    const [isSearching, setIsSearching] = useState(false);
    const queryClient = useQueryClient();
    const setNosqlDatabase = useAppStore(state => state.setNosqlDatabase);
    const setNosqlCollection = useAppStore(state => state.setNosqlCollection);

    React.useEffect(() => {
        setSearchTerm(savedSearchTerm);
    }, [savedSearchTerm]);

    React.useEffect(() => {
        const timer = setTimeout(() => {
            setPageState(pageId, { searchTerm });
        }, 250);

        return () => clearTimeout(timer);
    }, [pageId, searchTerm, setPageState]);

    React.useEffect(() => {
        const query = searchTerm.trim();
        if (query.length < 2 || !isNoSql || !nosqlActiveConnectionId) {
            setSearchResults([]);
            setIsSearching(false);
            return;
        }

        let cancelled = false;
        setIsSearching(true);
        const timer = setTimeout(() => {
            void SearchService.search(query)
                .then((results) => {
                    if (!cancelled) {
                        setSearchResults(results.filter(
                            (result) => result.connectionId === nosqlActiveConnectionId && result.type === 'collection',
                        ));
                    }
                })
                .catch(() => {
                    if (!cancelled) setSearchResults([]);
                })
                .finally(() => {
                    if (!cancelled) setIsSearching(false);
                });
        }, 250);

        return () => {
            cancelled = true;
            clearTimeout(timer);
        };
    }, [isNoSql, nosqlActiveConnectionId, searchTerm]);

    const runRefresh = React.useEffectEvent(async () => {
        const t = toast.loading(refreshLoadingLabel);
        await queryClient.resetQueries({ queryKey: ['hierarchy'] });
        toast.success(refreshedLabel, { id: t });
    });

    const nosqlActiveDatabase = useAppStore(state => state.nosqlActiveDatabase);
    const nosqlEffectiveDatabase = activeConnection?.database || nosqlActiveDatabase;

    React.useEffect(() => {
        if (!isNoSql) return;
        const handleTreeAction = (e: CustomEvent<{ action: string, nodeId: string, nodeType: string }>) => {
            const { action, nodeId, nodeType } = e.detail;
            importedHandleTreeAction(action, nodeId, nodeType, {
                setDatabaseToDelete,
                setDeleteDatabaseDialogOpen,
                handleRefresh: () => void runRefresh(),
                overrideConnectionId: nosqlActiveConnectionId
            });
        };

        window.addEventListener('tree-node-action', handleTreeAction as EventListener);
        return () => window.removeEventListener('tree-node-action', handleTreeAction as EventListener);
    }, [isNoSql, nosqlActiveConnectionId]);

    React.useEffect(() => {
        if (isNoSql && activeConnection) {
            connectionService.setActiveConnection(activeConnection).catch(console.error);
        }
    }, [activeConnection, isNoSql]);

    const { data: rootNodes, isLoading } = useDatabaseHierarchy(null, nosqlActiveConnectionId, isNoSql);

    const filteredNodes = React.useMemo(() => {
        if (!rootNodes) return [];
        if (!searchTerm) return rootNodes;
        return rootNodes.filter(node =>
            node.name.toLowerCase().includes(searchTerm.toLowerCase())
        );
    }, [rootNodes, searchTerm]);

    const triggerRefresh = () => {
        void runRefresh();
    };

    return (
        <div className="h-full flex flex-col border-r bg-card/50 backdrop-blur-md overflow-hidden ring-1 ring-white/5">
            <div className="flex flex-col gap-3 p-4 bg-gradient-to-b from-green-500/10 to-transparent border-b">
                <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                        <div className="w-6 h-6 rounded bg-green-500/20 flex items-center justify-center">
                            <Leaf className="w-3.5 h-3.5 text-green-500" />
                        </div>
                        <h2 className="font-bold text-[11px] uppercase tracking-[0.2em] text-green-700 dark:text-green-400">
                            NoSQL
                        </h2>
                    </div>
                    <div className="flex items-center gap-1">
                        <Button
                            variant="ghost"
                            size="icon"
                            aria-label={workspaceText.explorerSidebar.refresh}
                            className="h-7 w-7 rounded-lg hover:bg-green-500/20 hover:text-green-600"
                            disabled={!isNoSql}
                            onClick={triggerRefresh}
                        >
                            <RefreshCw className="h-3.5 h-3.5" />
                        </Button>
                        <Button
                            variant="ghost"
                            size="icon"
                            aria-label={workspaceText.explorerSidebar.createDatabase}
                            className="h-7 w-7 rounded-lg hover:bg-green-500/20 hover:text-green-600"
                            disabled={!isNoSql}
                            onClick={() => setCreateDatabaseDialogOpen(true)}
                        >
                            <Plus className="h-3.5 w-3.5" />
                        </Button>
                    </div>
                </div>

                <div className="space-y-3">
                    <ConnectionSelector filter="nosql" />

                    <div className="relative group">
                        <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground/70 transition-colors group-focus-within:text-green-500" />
                        <Input
                            placeholder={text.searchPlaceholder}
                            className="h-9 text-xs pl-9 pr-8 bg-muted/40 border-none ring-1 ring-border/50 focus:ring-green-500/50 transition-all rounded-xl placeholder:text-muted-foreground/50"
                            disabled={!isNoSql}
                            value={searchTerm}
                            onChange={(e) => setSearchTerm(e.target.value)}
                        />
                    </div>
                </div>
            </div>

            <div className="flex-1 overflow-auto custom-scrollbar pt-2">
                {!isNoSql && activeConnection && (
                    <div className="flex flex-col items-center justify-center h-full p-6 text-center text-muted-foreground opacity-60">
                        <Leaf className="w-12 h-12 mb-4 text-muted-foreground/30" />
                        <p className="text-sm font-medium">
                            {lang === 'vi'
                                ? 'Không gian NoSQL hiện hỗ trợ kết nối MongoDB.'
                                : 'The NoSQL workspace currently supports MongoDB connections.'}
                        </p>
                        <p className="text-xs mt-2">
                            {text.currentSelection(activeConnection.type.toUpperCase())}
                        </p>
                    </div>
                )}

                {isNoSql && isLoading && (
                    <div className="flex flex-col items-center justify-center h-20 gap-3 opacity-40">
                        <div className="w-5 h-5 rounded-full border-2 border-green-500/20 border-t-green-500 animate-spin" />
                        <span className="text-[10px] uppercase tracking-widest font-black text-green-600">
                            {text.scanningBson}
                        </span>
                    </div>
                )}

                {isNoSql && !isLoading && (
                    <div className="px-2">
                        {searchTerm.trim().length >= 2 ? (
                            <div className="space-y-1 py-1">
                                {isSearching && (
                                    <div className="py-6 text-center text-xs text-muted-foreground">
                                        {lang === 'vi' ? 'Đang tìm collection...' : 'Searching collections...'}
                                    </div>
                                )}
                                {!isSearching && searchResults.length === 0 && (
                                    <div className="py-8 text-center text-xs text-muted-foreground">
                                        {text.noCollectionsFound}
                                    </div>
                                )}
                                {searchResults.map((result) => (
                                    <button
                                        key={result.id}
                                        type="button"
                                        className="flex w-full items-center gap-2 rounded-md px-3 py-2 text-left text-sm hover:bg-accent"
                                        onClick={() => {
                                            setNosqlDatabase(result.database || null);
                                            setNosqlCollection(result.name);
                                            setSearchTerm('');
                                        }}
                                    >
                                        <Database className="h-4 w-4 shrink-0 text-emerald-500" />
                                        <span className="min-w-0 flex-1 truncate">{result.name}</span>
                                        <span className="max-w-24 truncate text-[10px] text-muted-foreground">
                                            {result.database}
                                        </span>
                                    </button>
                                ))}
                            </div>
                        ) : (
                        <SidebarContextMenu
                            type="connection"
                            connectionId={nosqlActiveConnectionId}
                            onAction={(action) => {
                                if (action === 'refresh') triggerRefresh();
                                if (action === 'createDatabase') setCreateDatabaseDialogOpen(true);
                            }}
                        >
                            <div className={cn(
                                "flex items-center py-2 px-3 rounded-xl mb-1 cursor-pointer select-none text-sm font-bold transition-all duration-300 min-w-0",
                                "bg-green-500/10 border border-green-500/20 text-green-700 dark:text-green-400 shadow-sm shadow-green-500/5",
                                "hover:bg-green-500/20 hover:border-green-500/30"
                            )}>
                                <span className="mr-2 w-4 h-4 flex items-center justify-center">
                                    <ChevronDown className="w-3.5 h-3.5" />
                                </span>
                                <Database className="w-4 h-4 mr-2.5 drop-shadow-[0_0_8px_rgba(34,197,94,0.3)]" />
                                <span className="truncate flex-1">{activeConnection?.name}</span>
                                <div className="px-1.5 py-0.5 rounded-full bg-green-500/20 text-[9px] font-black uppercase tracking-tighter">
                                    {activeConnection?.type}
                                </div>
                            </div>

                            <div className="space-y-0.5 animate-in fade-in slide-in-from-left-2 duration-500">
                                {filteredNodes.length === 0 && !isLoading && (
                                    <div className="flex flex-col items-center justify-center py-10 opacity-30 gap-2">
                                        <Filter className="h-8 w-8" />
                                        <p className="text-[10px] font-bold uppercase tracking-widest text-center px-4">
                                            {text.noCollectionsFound}
                                        </p>
                                    </div>
                                )}
                                {filteredNodes.length > 0 && (
                                    <SchemaTree
                                        key={nosqlActiveConnectionId}
                                        label={lang === 'vi' ? 'Cây cơ sở dữ liệu NoSQL' : 'NoSQL database tree'}
                                        nodes={filteredNodes}
                                        connectionId={nosqlActiveConnectionId}
                                    />
                                )}
                            </div>
                        </SidebarContextMenu>
                        )}
                    </div>
                )}
            </div>

            <div className="p-3 border-t bg-muted/20 flex items-center justify-between text-[9px] font-bold uppercase tracking-widest">
                <div className="flex items-center gap-1.5 text-muted-foreground">
                    <div className={cn('w-1.5 h-1.5 rounded-full', isNoSql ? 'bg-emerald-500' : 'bg-muted-foreground/30')} />
                    <span>{isNoSql ? text.connected : workspaceText.noSqlQuery.noActiveConnection}</span>
                </div>
                {isNoSql && nosqlEffectiveDatabase && (
                    <div className="flex items-center gap-1 text-green-500/80">
                        <Database className="w-2.5 h-2.5" />
                        <span className="truncate max-w-[100px]">{nosqlEffectiveDatabase}</span>
                    </div>
                )}
            </div>

            <CreateDatabaseDialog
                isOpen={isCreateDatabaseDialogOpen}
                onClose={() => setCreateDatabaseDialogOpen(false)}
                connectionId={nosqlActiveConnectionId}
                onSuccess={triggerRefresh}
            />
            <DeleteDatabaseDialog
                isOpen={isDeleteDatabaseDialogOpen}
                onClose={() => setDeleteDatabaseDialogOpen(false)}
                connectionId={nosqlActiveConnectionId}
                databaseName={databaseToDelete}
                onSuccess={triggerRefresh}
            />
        </div>
    );
};
