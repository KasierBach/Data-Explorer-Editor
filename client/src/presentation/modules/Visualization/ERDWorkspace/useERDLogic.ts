import { useState, useEffect, useCallback, useMemo, useRef, type RefObject } from 'react';
import {
    useNodesState,
    useEdgesState,
    addEdge,
    ConnectionLineType,
    type Connection,
    type EdgeChange,
    type Node,
    type Edge,
} from '@xyflow/react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { canImportExportConnection } from '@/core/utils/connectionTransferPolicy';
import { useAppStore } from '@/core/services/store';
import { connectionService } from '@/core/services/ConnectionService';
import { queryService } from '@/core/services/QueryService';
import { ErdWorkspaceService, type SaveErdWorkspacePayload } from '@/core/services/ErdWorkspaceService';
import { ApiError } from '@/core/services/api.service';
import { MetadataService } from '@/core/services/MetadataService';
import { SearchService, type SearchResult } from '@/core/services/SearchService';
import { getWorkspaceText } from '@/core/utils/workspaceText';
import type { ErdWorkspaceEntity, JsonValue, TableColumn, TableMetadata, TreeNode } from '@/core/domain/entities';
import type { DatabaseRelationship } from '@/core/domain/database-adapter.interface';
import type { ForeignKeyData } from '../ForeignKeyDialog';
import {
    buildWorkspaceLayoutSnapshot,
    normalizeWorkspaceLayout,
    type BackgroundVariant,
    type DetailLevel,
    type EdgeRouting,
} from './workspace-layout';
import { applyAutoLayout } from './erd-auto-layout';

type ErdHierarchyNode = TreeNode & {
    schema?: string;
};

type ErdWorkspaceMetadata = Record<string, JsonValue | undefined>;

function getErrorMessage(error: unknown) {
    return error instanceof Error ? error.message : undefined;
}

function getStringMetadataValue(metadata: ErdWorkspaceMetadata, key: string) {
    const value = metadata[key];
    return typeof value === 'string' ? value : null;
}

function getNodeSchema(node: ErdHierarchyNode) {
    const schemaFromMetadata = node.metadata?.schema;
    if (typeof schemaFromMetadata === 'string') return schemaFromMetadata;
    return node.schema;
}

export const useERDLogic = (
    tabId: string,
    connectionId: string,
    workspaceRootRef: RefObject<HTMLDivElement | null>,
    databaseProp?: string,
) => {
    const {
        connections,
        tabs,
        updateTabMetadata,
        pageStates,
        setPageState,
        lang,
        setActiveDatabase,
        setNosqlDatabase,
    } = useAppStore();
    const text = getWorkspaceText(lang).erd;
    const activeConnection = connections.find((connection) => connection.id === connectionId);
    const exportAllowed = canImportExportConnection(activeConnection);
    const queryClient = useQueryClient();

    const isStandalone = tabId.startsWith('erd-page-');
    const tab = tabs.find((entry) => entry.id === tabId);
    const initialMetadata = (isStandalone ? (pageStates[tabId] || {}) : (tab?.metadata || {})) as ErdWorkspaceMetadata;
    const initialLayout = normalizeWorkspaceLayout(initialMetadata);

    const [selectedDatabase, setLocalSelectedDatabase] = useState<string | undefined>(databaseProp);
    const [nodes, setNodes, onNodesChange] = useNodesState<Node>(initialLayout.nodes);
    const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>(initialLayout.edges);
    const [visibleTableNames, setVisibleTableNames] = useState<Set<string>>(new Set(initialLayout.visibleTables));
    const [searchTerm, setSearchTerm] = useState('');
    const [pendingConnection, setPendingConnection] = useState<{
        sourceTable: string;
        sourceColumn: string;
        targetTable: string;
        targetColumn: string;
    } | null>(null);
    const [isSidebarCollapsed, setSidebarCollapsed] = useState(initialLayout.isSidebarCollapsed);
    const [detailLevel, setDetailLevel] = useState<DetailLevel>(initialLayout.detailLevel);
    const [schemaFilter, setSchemaFilter] = useState<string>(initialLayout.schemaFilter);
    const [showMinimap, setShowMinimap] = useState(initialLayout.showMinimap);
    const [collapsedTables, setCollapsedTables] = useState<Set<string>>(new Set(initialLayout.collapsedTables));
    const [performanceMode, setPerformanceMode] = useState<boolean>(initialLayout.performanceMode);
    const [edgeRouting, setEdgeRouting] = useState<EdgeRouting>(initialLayout.edgeRouting);
    const [backgroundVariant, setBackgroundVariant] = useState<BackgroundVariant>(initialLayout.backgroundVariant);
    const [isEdgeAnimated, setIsEdgeAnimated] = useState<boolean>(initialLayout.isEdgeAnimated);
    const [isToolbarCollapsed, setIsToolbarCollapsed] = useState<boolean>(initialLayout.isToolbarCollapsed);
    const [currentWorkspaceId, setCurrentWorkspaceId] = useState<string | null>(getStringMetadataValue(initialMetadata, 'currentWorkspaceId'));
    const [currentWorkspaceName, setCurrentWorkspaceName] = useState<string | null>(getStringMetadataValue(initialMetadata, 'currentWorkspaceName'));
    const [currentWorkspaceNotes, setCurrentWorkspaceNotes] = useState<string>(getStringMetadataValue(initialMetadata, 'currentWorkspaceNotes') || '');
    const [isSaveDialogOpen, setIsSaveDialogOpen] = useState(false);
    const [isOpenWorkspaceDialogOpen, setIsOpenWorkspaceDialogOpen] = useState(false);
    const [hoveredEdgeId, setHoveredEdgeId] = useState<string | null>(null);
    const [hoverPosition, setHoverPosition] = useState<{ x: number; y: number } | null>(null);
    const [globalSearchResults, setGlobalSearchResults] = useState<SearchResult[]>([]);
    const [isSearchingGlobal, setIsSearchingGlobal] = useState(false);
    const [isRefreshing, setIsRefreshing] = useState(false);

    const isFirstLoad = useRef(true);
    const hasShownWorkspaceWarning = useRef(false);

    const handleSetSelectedDatabase = useCallback((value: string | undefined) => {
        setLocalSelectedDatabase(value);
        if (value && activeConnection) {
            const isNoSql = activeConnection.type.toLowerCase().includes('mongo');
            if (isNoSql) {
                setNosqlDatabase(value);
            } else {
                setActiveDatabase(value);
            }
        }
    }, [activeConnection, setActiveDatabase, setNosqlDatabase]);

    const buildWorkspaceLayout = useCallback(() => buildWorkspaceLayoutSnapshot({
        visibleTables: visibleTableNames,
        nodes,
        edges,
        isSidebarCollapsed,
        detailLevel,
        schemaFilter,
        showMinimap,
        performanceMode,
        edgeRouting,
        backgroundVariant,
        isEdgeAnimated,
        isToolbarCollapsed,
        collapsedTables,
    }), [
        visibleTableNames,
        nodes,
        edges,
        isSidebarCollapsed,
        detailLevel,
        schemaFilter,
        showMinimap,
        performanceMode,
        edgeRouting,
        backgroundVariant,
        isEdgeAnimated,
        isToolbarCollapsed,
        collapsedTables,
    ]);

    const applyWorkspaceLayout = useCallback((layout?: Record<string, JsonValue> | null) => {
        const normalized = normalizeWorkspaceLayout(layout);
        setVisibleTableNames(new Set(normalized.visibleTables));
        setNodes(normalized.nodes);
        setEdges(normalized.edges);
        setSidebarCollapsed(normalized.isSidebarCollapsed);
        setDetailLevel(normalized.detailLevel);
        setSchemaFilter(normalized.schemaFilter);
        setShowMinimap(normalized.showMinimap);
        setPerformanceMode(normalized.performanceMode);
        setEdgeRouting(normalized.edgeRouting);
        setBackgroundVariant(normalized.backgroundVariant);
        setIsEdgeAnimated(normalized.isEdgeAnimated);
        setIsToolbarCollapsed(normalized.isToolbarCollapsed);
        setCollapsedTables(new Set(normalized.collapsedTables));
    }, [setEdges, setNodes]);

    useEffect(() => {
        if (databaseProp) {
            handleSetSelectedDatabase(databaseProp);
        }
    }, [databaseProp, handleSetSelectedDatabase]);

    useEffect(() => {
        if (!connectionId) return;
        const connection = connections.find((entry) => entry.id === connectionId);
        if (connection) {
            connectionService.setActiveConnection(connection);
        }
    }, [connectionId, connections]);

    const handleWorkspaceListError = useCallback((error: unknown) => {
        console.error('[ERD] Failed to load saved workspaces', error);

        if (hasShownWorkspaceWarning.current) return;
        hasShownWorkspaceWarning.current = true;

        const isStorageUnavailable =
            error instanceof ApiError &&
            (error.reason === 'ERD_WORKSPACE_STORAGE_UNAVAILABLE' || error.statusCode === 503);

        toast.error(
            isStorageUnavailable
                ? text.storageNotReady
                : text.loadFailed,
            {
                description: isStorageUnavailable
                    ? text.storageDescription
                    : (error instanceof Error ? error.message : undefined),
            },
        );
    }, [text]);

    const { data: erdWorkspaces = [], isLoading: isLoadingWorkspaces } = useQuery({
        queryKey: ['erd-workspaces', connectionId],
        queryFn: async () => {
            try {
                return await ErdWorkspaceService.getWorkspaces(connectionId);
            } catch (error) {
                handleWorkspaceListError(error);
                return [];
            }
        },
        enabled: !!connectionId,
        staleTime: 60_000,
        retry: false,
    });

    const { data: hierarchy, isLoading: isLoadingHierarchy } = useQuery({
        queryKey: ['erd-hierarchy-v2', connectionId, selectedDatabase, !!activeConnection],
        queryFn: async () => {
            if (!connectionId || !activeConnection) return [];
            const adapter = connectionService.getAdapter(connectionId, activeConnection.type);
            const results: ErdHierarchyNode[] = [];

            const crawl = async (parentId: string | null) => {
                try {
                    const entries = await adapter.getHierarchy(parentId) as ErdHierarchyNode[];
                    await Promise.all(entries.map(async (entry) => {
                        if (entry.type === 'table' || entry.type === 'view' || entry.type === 'collection') {
                            results.push(entry);
                            return;
                        }
                        if (entry.type === 'database') {
                            if (!selectedDatabase || entry.name === selectedDatabase || entry.id.includes(`db:${selectedDatabase}`)) {
                                await crawl(entry.id);
                            }
                            return;
                        }
                        if (entry.type === 'schema' || entry.type === 'folder') {
                            await crawl(entry.id);
                        }
                    }));
                } catch (error) {
                    console.error(`[ERD] Failed to crawl ${parentId || 'root'}`, error);
                }
            };

            await crawl(selectedDatabase ? `db:${selectedDatabase}` : null);
            return results;
        },
        enabled: !!connectionId && !!activeConnection,
        placeholderData: (prev) => prev,
        staleTime: 5 * 60 * 1000,
        refetchOnWindowFocus: false,
    });

    const { data: relationships } = useQuery({
        queryKey: ['erd-rels', connectionId, selectedDatabase, !!activeConnection],
        queryFn: async () => {
            if (!connectionId || !activeConnection) return [];
            const adapter = connectionService.getAdapter(connectionId, activeConnection.type);
            return adapter.getRelationships(selectedDatabase);
        },
        enabled: !!connectionId && !!hierarchy && hierarchy.length > 0,
        placeholderData: (prev) => prev,
        staleTime: 5 * 60 * 1000,
        refetchOnWindowFocus: false,
    });

    const { data: allDatabases } = useQuery({
        queryKey: ['erd-databases', connectionId, !!activeConnection],
        queryFn: async () => {
            if (!connectionId || !activeConnection) return [];
            const adapter = connectionService.getAdapter(connectionId, activeConnection.type);
            const dbs = await adapter.getDatabases();
            return dbs.map(db => ({ id: `db:${db}`, name: db, type: 'database' as const }));
        },
        enabled: !!connectionId && !!activeConnection,
        placeholderData: (prev) => prev,
        staleTime: 5 * 60 * 1000,
        refetchOnWindowFocus: false,
    });

    const { data: tableData, isLoading: isLoadingCols } = useQuery({
        queryKey: ['erd-columns-v2', connectionId, Array.from(visibleTableNames), selectedDatabase],
        queryFn: async () => {
            if (visibleTableNames.size === 0 || !hierarchy || !activeConnection) return {};
            const adapter = connectionService.getAdapter(connectionId, activeConnection.type);
            const results: Record<string, TableMetadata> = {};
            const nameToIdMap = new Map<string, string>();

            hierarchy.forEach((item) => nameToIdMap.set(item.name, item.id));

            const tablesArray = Array.from(visibleTableNames);
            const chunkSize = 2;
            const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

            // Reuse metadata already fetched by a previous selection so adding
            // one table does not refetch every visible table and trip the
            // server rate limit.
            const cached = queryClient.getQueriesData<Record<string, TableMetadata>>({
                queryKey: ['erd-columns-v2', connectionId],
            });
            for (const [, data] of cached) {
                if (!data) continue;
                for (const [name, metadata] of Object.entries(data)) {
                    if (visibleTableNames.has(name) && !results[name]) {
                        results[name] = metadata;
                    }
                }
            }
            const toFetch = tablesArray.filter((name) => !results[name]);

            const fetchWithRetry = async (name: string, nodeId: string, attempt = 0): Promise<void> => {
                try {
                    results[name] = await adapter.getMetadata(nodeId);
                } catch (error) {
                    const message = error instanceof Error ? error.message : String(error);
                    const isRateLimit = message.includes('429') || message.toLowerCase().includes('too many requests');
                    if (isRateLimit && attempt < 3) {
                        await sleep(500 * (attempt + 1));
                        return fetchWithRetry(name, nodeId, attempt + 1);
                    }
                    console.error(`[ERD] Failed to fetch metadata for ${name}`, error);
                }
            };

            for (let index = 0; index < toFetch.length; index += chunkSize) {
                const chunk = toFetch.slice(index, index + chunkSize);
                await Promise.all(chunk.map(async (name) => {
                    const nodeId = nameToIdMap.get(name);
                    if (!nodeId) return;
                    await fetchWithRetry(name, nodeId);
                }));
                if (index + chunkSize < toFetch.length) {
                    await sleep(150);
                }
            }

            return results;
        },
        enabled: !!connectionId && !!activeConnection && !!hierarchy && visibleTableNames.size > 0,
        placeholderData: (prev) => prev,
        staleTime: 5 * 60 * 1000,
        refetchOnWindowFocus: false,
    });

    const filteredHierarchy = useMemo(() => {
        if (!hierarchy || !Array.isArray(hierarchy)) return [];

        let filtered = [...hierarchy];

        // 1. Schema Filter
        if (schemaFilter && schemaFilter !== 'all') {
            const schemaPrefix = `schema:${schemaFilter}`;
            filtered = filtered.filter((entry) =>
                entry.id?.includes(schemaPrefix) ||
                getNodeSchema(entry) === schemaFilter
            );
        }

        // 2. Text Search Term
        const term = searchTerm?.trim()?.toLowerCase();
        if (term) {
            filtered = filtered.filter((entry) => {
                const name = (entry.name || '').toLowerCase();
                return name.includes(term);
            });
        }

        return filtered;
    }, [hierarchy, schemaFilter, searchTerm]);

    useEffect(() => {
        const handler = setTimeout(async () => {
            if (!searchTerm || searchTerm.length < 2) {
                setGlobalSearchResults([]);
                return;
            }

            setIsSearchingGlobal(true);
            try {
                const results = await SearchService.search(searchTerm);
                // Filter out results that are already in the local hierarchy to avoid duplicates
                const localNames = new Set(hierarchy?.map((h) => h.name.toLowerCase()) || []);
                const globalOnly = results.filter((r: SearchResult) => !localNames.has(r.name.toLowerCase()));
                setGlobalSearchResults(globalOnly);
            } catch (error) {
                console.error('[ERD] Global search failed', error);
            } finally {
                setIsSearchingGlobal(false);
            }
        }, 300);

        return () => clearTimeout(handler);
    }, [searchTerm, hierarchy]);

    const fkConstraintMap = useMemo(() => {
        const map = new Map<string, string>();
        if (!relationships) return map;

        relationships.forEach((relationship: DatabaseRelationship) => {
            if (!relationship.constraint_name) return;
            const sourceTable = relationship.source_table?.split('.').pop() || relationship.source_table;
            map.set(`${sourceTable}.${relationship.source_column}`, relationship.constraint_name);
        });

        return map;
    }, [relationships]);

    const saveWorkspace = useCallback(async (values: { name: string; notes: string }) => {
        if (!connectionId) {
            throw new Error(text.noConnectionToSave);
        }

        const payload: Partial<SaveErdWorkspacePayload> = {
            name: values.name,
            notes: values.notes,
            connectionId,
            database: selectedDatabase,
            layout: buildWorkspaceLayout(),
        };

        const workspace = currentWorkspaceId
            ? await ErdWorkspaceService.updateWorkspace(currentWorkspaceId, payload)
            : await ErdWorkspaceService.createWorkspace(payload as SaveErdWorkspacePayload);

        setCurrentWorkspaceId(workspace.id);
        setCurrentWorkspaceName(workspace.name);
        setCurrentWorkspaceNotes(workspace.notes || '');

        await queryClient.invalidateQueries({ queryKey: ['erd-workspaces', connectionId] });
        toast.success(text.saved);
    }, [buildWorkspaceLayout, connectionId, currentWorkspaceId, queryClient, selectedDatabase, text]);

    const loadWorkspace = useCallback(async (workspace: ErdWorkspaceEntity) => {
        if (workspace.database !== selectedDatabase) {
            handleSetSelectedDatabase(workspace.database || undefined);
        }

        setSearchTerm('');
        applyWorkspaceLayout(workspace.layout);
        setCurrentWorkspaceId(workspace.id);
        setCurrentWorkspaceName(workspace.name);
        setCurrentWorkspaceNotes(workspace.notes || '');
        toast.success(text.loaded);
    }, [applyWorkspaceLayout, handleSetSelectedDatabase, selectedDatabase, text]);

    const deleteWorkspace = useCallback(async (workspace: ErdWorkspaceEntity) => {
        await ErdWorkspaceService.deleteWorkspace(workspace.id);
        if (workspace.id === currentWorkspaceId) {
            setCurrentWorkspaceId(null);
            setCurrentWorkspaceName(null);
            setCurrentWorkspaceNotes('');
        }
        await queryClient.invalidateQueries({ queryKey: ['erd-workspaces', connectionId] });
        toast.success(text.deleted);
    }, [connectionId, currentWorkspaceId, queryClient, text]);

    const handleRefreshMetadata = useCallback(async () => {
        if (!connectionId) return;
        setIsRefreshing(true);
        try {
            await MetadataService.refresh(connectionId, selectedDatabase);
            toast.success(text.metadataRefreshed);
            await queryClient.invalidateQueries({ queryKey: ['erd-hierarchy-v2'] });
            await queryClient.invalidateQueries({ queryKey: ['erd-databases'] });
            await queryClient.invalidateQueries({ queryKey: ['erd-rels'] });
        } catch (error) {
            toast.error(text.metadataRefreshFailed, {
                description: getErrorMessage(error)
            });
        } finally {
            setIsRefreshing(false);
        }
    }, [connectionId, queryClient, selectedDatabase, text]);

    const handleRemoveConstraint = useCallback(async (tableName: string, type: 'pk' | 'fk', constraintName: string) => {
        const confirmed = window.confirm(text.removeConstraintConfirm(type, constraintName));
        if (!confirmed) return;

        try {
            await queryService.updateSchema({
                connectionId,
                database: selectedDatabase,
                table: tableName,
                operations: [{ type: type === 'pk' ? 'drop_pk' : 'drop_fk', name: constraintName, constraintName }],
            });
            toast.success(text.removeConstraintSuccess(type));
            queryClient.invalidateQueries({ queryKey: ['erd-rels'] });
            queryClient.invalidateQueries({ queryKey: ['erd-columns-v2'] });
        } catch (error) {
            toast.error(text.removeConstraintFailed(type), {
                description: getErrorMessage(error),
            });
        }
    }, [connectionId, queryClient, selectedDatabase, text]);

    const handleEdgeMouseEnter = useCallback((event: React.MouseEvent, edge: Edge) => {
        setHoveredEdgeId(edge.id);
        setHoverPosition({ x: event.clientX, y: event.clientY });
    }, []);

    const handleEdgeMouseLeave = useCallback(() => {
        setHoveredEdgeId(null);
        setHoverPosition(null);
    }, []);

    const handleEdgesChange = useCallback((changes: EdgeChange[]) => {
        const removals = changes.filter((change) => change.type === 'remove');
        const others = changes.filter((change) => change.type !== 'remove');

        if (others.length > 0) {
            onEdgesChange(others);
        }

        removals.forEach(async (change) => {
            if (change.type !== 'remove') return;
            const edge = edges.find((entry) => entry.id === change.id);
            if (!edge || !edge.id.startsWith('db-e-')) {
                onEdgesChange([change]);
                return;
            }

            const constraintName = fkConstraintMap.get(`${edge.target}.${edge.targetHandle}`);
            if (!constraintName) {
                onEdgesChange([change]);
                return;
            }

            const confirmed = window.confirm(text.removeRelationshipConfirm(constraintName));
            if (!confirmed) return;

            try {
                await queryService.updateSchema({
                    connectionId,
                    database: selectedDatabase,
                    table: edge.target as string,
                    operations: [{ type: 'drop_fk', name: constraintName, constraintName }],
                });
                toast.success(text.removeRelationshipSuccess);
                queryClient.invalidateQueries({ queryKey: ['erd-rels'] });
                queryClient.invalidateQueries({ queryKey: ['erd-columns-v2'] });
                onEdgesChange([change]);
            } catch (error) {
                toast.error(text.removeRelationshipFailed, {
                    description: getErrorMessage(error),
                });
            }
        });
    }, [connectionId, edges, fkConstraintMap, onEdgesChange, queryClient, selectedDatabase, text]);

    const onConnect = useCallback((params: Connection) => {
        if (params.source === params.target) return;
        setPendingConnection({
            sourceTable: params.source as string,
            sourceColumn: params.sourceHandle!,
            targetTable: params.target as string,
            targetColumn: params.targetHandle!,
        });
    }, []);

    const handleCreateForeignKey = async (data: ForeignKeyData) => {
        try {
            if (!connectionId || !selectedDatabase) return;
            await queryService.updateSchema({
                connectionId,
                database: selectedDatabase,
                table: data.sourceTable,
                operations: [{
                    type: 'add_fk',
                    name: data.constraintName,
                    columns: [data.sourceColumn],
                    refTable: data.targetTable,
                    refColumns: [data.targetColumn],
                    onDelete: data.onDelete,
                    onUpdate: data.onUpdate,
                }],
            });

            toast.success(text.relationshipCreated);
            setEdges((currentEdges) => addEdge({
                // Keep optimistic edges aligned with the database relationship mapping:
                // parent/reference table -> child/foreign-key table.
                source: data.targetTable,
                target: data.sourceTable,
                sourceHandle: data.targetColumn,
                targetHandle: data.sourceColumn,
                animated: true,
                type: ConnectionLineType.SmoothStep,
                style: { stroke: 'hsl(var(--primary))', strokeWidth: 2, strokeDasharray: '5,5' },
            }, currentEdges));

            queryClient.invalidateQueries({ queryKey: ['erd-rels'] });
            queryClient.invalidateQueries({ queryKey: ['erd-columns-v2'] });
        } catch (error) {
            toast.error(text.relationshipCreateFailed, {
                description: getErrorMessage(error),
            });
        }
    };

    const handleAutoLayout = useCallback((direction: 'TB' | 'LR' = 'LR') => {
        setNodes(applyAutoLayout(nodes, edges, direction));
    }, [edges, nodes, setNodes]);

    const toggleTable = (name: string) => {
        setVisibleTableNames((current) => {
            const next = new Set(current);
            if (next.has(name)) {
                next.delete(name);
            } else {
                next.add(name);
            }
            return next;
        });
    };

    const handleSelectAll = useCallback(() => {
        setVisibleTableNames((current) => {
            const next = new Set(current);
            filteredHierarchy.forEach((entry) => next.add(entry.name));
            return next;
        });
    }, [filteredHierarchy]);

    const handleDeselectAll = useCallback(() => {
        setVisibleTableNames(new Set());
    }, []);

    const handleToggleCollapse = (name: string) => {
        setCollapsedTables((current) => {
            const next = new Set(current);
            if (next.has(name)) {
                next.delete(name);
            } else {
                next.add(name);
            }
            return next;
        });
    };

    useEffect(() => {
        if (visibleTableNames.size > 0) {
            if (!hierarchy || !tableData || !relationships) return;
            const allTablesReady = Array.from(visibleTableNames).every((name) => name in (tableData || {}));
            if (!allTablesReady) return;
        }

        const dbEdges: Edge[] = (relationships || [])
            .map((relationship: DatabaseRelationship, index: number) => {
                const targetTable = relationship.target_table?.split('.').pop() || relationship.target_table;
                const sourceTable = relationship.source_table?.split('.').pop() || relationship.source_table;

                return {
                    id: `db-e-${index}`,
                    source: targetTable,
                    target: sourceTable,
                    sourceHandle: relationship.target_column,
                    targetHandle: relationship.source_column,
                    data: { isVirtual: relationship.constraint_name?.startsWith('vfk_') },
                    type: 'smoothstep',
                    animated: isEdgeAnimated,
                    pathOptions: { borderRadius: 40 },
                    style: {
                        stroke: 'hsl(var(--primary))',
                        strokeWidth: performanceMode ? 1.5 : 2,
                        opacity: performanceMode ? 0.3 : 0.8,
                        transition: 'all 0.2s ease-in-out',
                    },
                    zIndex: 1,
                };
            })
            .filter((edge) => visibleTableNames.has(edge.source as string) && visibleTableNames.has(edge.target as string));

        setNodes((currentNodes) => (
            Array.from(visibleTableNames)
                .map((name) => {
                    const metadata = (tableData || {})[name] || { columns: [] };
                    const columns = metadata.columns || [];
                    const isCollapsed = collapsedTables.has(name);

                    let filteredColumns: TableColumn[] = columns;
                    if (detailLevel === 'keys') {
                        filteredColumns = columns.filter((column) => (
                            column.isPrimaryKey ||
                            column.isForeignKey ||
                            fkConstraintMap.has(`${name}.${column.name}`)
                        ));
                    } else if (detailLevel === 'name') {
                        filteredColumns = [];
                    }

                    const data = {
                        tableName: name,
                        columns: (isCollapsed ? [] : filteredColumns).map((column) => ({
                            ...column,
                            fkConstraintName: fkConstraintMap.get(`${name}.${column.name}`),
                        })),
                        comment: metadata.comment,
                        indices: metadata.indices,
                        rowCount: metadata.rowCount,
                        onRemoveConstraint: handleRemoveConstraint,
                        onRemove: toggleTable,
                        isCollapsed,
                        onToggleCollapse: () => handleToggleCollapse(name),
                        detailLevel,
                        performanceMode,
                    };

                    const existingNode = currentNodes.find((node) => node.id === name);
                    if (existingNode) {
                        return { ...existingNode, data };
                    }

                    return {
                        id: name,
                        type: 'table',
                        data,
                        position: { x: Math.random() * 400, y: Math.random() * 400 },
                    };
                })
                .filter((node) => visibleTableNames.has(node.id))
        ));

        setEdges((currentEdges) => {
            const manualEdges = currentEdges.filter((edge) => (
                !edge.id.startsWith('db-e-') &&
                visibleTableNames.has(edge.source as string) &&
                visibleTableNames.has(edge.target as string)
            ));

            return [...dbEdges, ...manualEdges];
        });
    }, [
        collapsedTables,
        detailLevel,
        fkConstraintMap,
        handleRemoveConstraint,
        hierarchy,
        isEdgeAnimated,
        performanceMode,
        relationships,
        setEdges,
        setNodes,
        tableData,
        visibleTableNames,
    ]);

    const shouldAnimateEdges = isEdgeAnimated && !performanceMode && visibleTableNames.size <= 30 && (relationships?.length ?? 0) <= 60;

    useEffect(() => {
        setEdges((currentEdges) => currentEdges.map((edge) => {
            const isHovered = edge.id === hoveredEdgeId;
            const isVirtual = edge.data?.isVirtual;

            const updatedStyle = {
                ...edge.style,
                strokeWidth: isHovered ? 4 : (performanceMode ? 1.5 : 2),
                opacity: isHovered ? 1 : (performanceMode ? 0.3 : 0.8),
                ...(isVirtual ? { strokeDasharray: isHovered ? '8,8' : '5,5' } : {}),
            };

            const baseEdgeProps = {
                ...edge,
                type: edgeRouting,
                label: '',
                animated: shouldAnimateEdges,
                ...(edgeRouting === 'smoothstep' ? { pathOptions: { borderRadius: 40 } } : {}),
            };

            if (isHovered) {
                return {
                    ...baseEdgeProps,
                    labelStyle: { fill: 'hsl(var(--primary))', fontWeight: 'bold', fontSize: '10px' },
                    labelBgStyle: { fill: 'hsl(var(--background))', fillOpacity: 0.8, rx: 4, ry: 4 },
                    style: updatedStyle,
                    zIndex: 20,
                };
            }

            return {
                ...baseEdgeProps,
                style: updatedStyle,
                zIndex: 1,
            };
        }));
    }, [edgeRouting, hoveredEdgeId, performanceMode, setEdges, shouldAnimateEdges]);

    const handleExportPNG = useCallback(() => {
        if (!exportAllowed) return;
        import('html-to-image').then(({ toPng }) => {
            const canvas = workspaceRootRef.current?.querySelector<HTMLElement>('.react-flow');
            if (!canvas) return;

            toPng(canvas, { backgroundColor: '#0a0a0b', quality: 1, pixelRatio: 2 }).then((dataUrl) => {
                const connection = useAppStore.getState().connections.find(item => item.id === connectionId);
                if (!canvas.isConnected || !canImportExportConnection(connection)) return;
                const link = document.createElement('a');
                link.download = `erd-${selectedDatabase || 'diagram'}-${Date.now()}.png`;
                link.href = dataUrl;
                link.click();
                toast.success(text.exportedPng);
            });
        });
    }, [connectionId, exportAllowed, selectedDatabase, text, workspaceRootRef]);

    const handleExportSQL = useCallback(() => {
        if (!exportAllowed || !tableData || visibleTableNames.size === 0) return;

        let sql = '-- Generated by Data Explorer ERD\n\n';
        Array.from(visibleTableNames).forEach((tableName) => {
            const metadata = tableData[tableName];
            if (!metadata) return;

            sql += `CREATE TABLE "${tableName}" (\n`;
            sql += metadata.columns
                .map((column) => `    "${column.name}" ${column.type}${column.isPrimaryKey ? ' PRIMARY KEY' : ''}${column.isNullable === false ? ' NOT NULL' : ''}`)
                .join(',\n');
            sql += '\n);\n\n';
        });

        const blob = new Blob([sql], { type: 'text/sql' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.download = `erd-${selectedDatabase || 'schema'}-${Date.now()}.sql`;
        link.href = url;
        link.click();
        toast.success(text.exportedSql);
    }, [exportAllowed, selectedDatabase, tableData, text, visibleTableNames]);

    useEffect(() => {
        if (isFirstLoad.current) {
            isFirstLoad.current = false;
            return;
        }

        const timer = setTimeout(() => {
            const stateToSave = {
                ...buildWorkspaceLayout(),
                currentWorkspaceId,
                currentWorkspaceName,
                currentWorkspaceNotes,
            };

            if (isStandalone) {
                setPageState(tabId, stateToSave);
            } else {
                updateTabMetadata(tabId, stateToSave);
            }
        }, 500);

        return () => clearTimeout(timer);
    }, [
        buildWorkspaceLayout,
        currentWorkspaceId,
        currentWorkspaceName,
        currentWorkspaceNotes,
        isStandalone,
        setPageState,
        tabId,
        updateTabMetadata,
    ]);

    const hasDatabases = allDatabases && allDatabases.length > 0;
    const effectiveDatabase = selectedDatabase || (hasDatabases ? undefined : '__schema_only__');

    return {
        state: {
            nodes,
            edges,
            visibleTableNames,
            searchTerm,
            pendingConnection,
            isSidebarCollapsed,
            detailLevel,
            schemaFilter,
            showMinimap,
            collapsedTables,
            selectedDatabase,
            allDatabases,
            hierarchy,
            filteredHierarchy,
            hoverPosition,
            hoveredEdgeId,
            tableData,
            isLoadingHierarchy,
            isLoadingCols,
            lang,
            activeConnection, exportAllowed,
            effectiveDatabase,
            performanceMode,
            edgeRouting,
            backgroundVariant,
            isEdgeAnimated,
            isToolbarCollapsed,
            erdWorkspaces,
            isLoadingWorkspaces,
            currentWorkspaceId,
            currentWorkspaceName,
            currentWorkspaceNotes,
            isSaveDialogOpen,
            isOpenWorkspaceDialogOpen,
            globalSearchResults,
            isSearchingGlobal,
            isRefreshing,
        },
        actions: {
            setNodes,
            setEdges,
            onNodesChange,
            onEdgesChange,
            handleEdgesChange,
            onConnect,
            handleCreateForeignKey,
            handleAutoLayout,
            toggleTable,
            handleSelectAll,
            handleDeselectAll,
            handleToggleCollapse,
            setSidebarCollapsed,
            setDetailLevel,
            setSchemaFilter,
            setShowMinimap,
            setSearchTerm,
            handleRefreshMetadata,
            setSelectedDatabase: handleSetSelectedDatabase,
            setPerformanceMode,
            setEdgeRouting,
            setBackgroundVariant,
            setIsEdgeAnimated,
            setIsToolbarCollapsed,
            handleExportPNG,
            handleExportSQL,
            openSaveDialog: () => setIsSaveDialogOpen(true),
            openWorkspaceDialog: () => setIsOpenWorkspaceDialogOpen(true),
            saveWorkspace,
            loadWorkspace,
            deleteWorkspace,
            handleEdgeMouseEnter,
            handleEdgeMouseLeave,
            setPendingConnection,
            setIsSaveDialogOpen,
            setIsOpenWorkspaceDialogOpen,
        },
    };
};
