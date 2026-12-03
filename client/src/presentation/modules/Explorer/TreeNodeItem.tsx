import React, { memo } from 'react';
import {
    ChevronRight,
    ChevronDown,
    Database,
    Table,
    Folder,
    FileCode,
    Key,
    Eye,
    Box,
    Layers,
    Binary,
    GitBranch,
    Shield,
    Columns3,
    Activity,
    Variable
} from 'lucide-react';
import type { TreeNode } from '@/core/domain/entities';
import { useDatabaseHierarchy } from '@/presentation/hooks/useDatabase';
import { cn } from '@/lib/utils';
import { useAppStore } from '@/core/services/store';

import { SidebarContextMenu } from './SidebarContextMenu';

const FileIcon = memo(({ type, className }: { type: string, className?: string }) => {
    switch (type) {
        case 'database':
            return <Database className={cn("w-4 h-4 text-cyan-500 fill-cyan-500/10", className)} />;
        case 'schema':
            return <Layers className={cn("w-4 h-4 text-indigo-400", className)} />;
        case 'folder':
            if (className?.includes('Tables')) return <Table className={cn("w-4 h-4 text-amber-500", className.replace('Tables', ''))} />;
            if (className?.includes('Views')) return <Eye className={cn("w-4 h-4 text-amber-500", className.replace('Views', ''))} />;
            if (className?.includes('Functions')) return <Variable className={cn("w-4 h-4 text-amber-500", className.replace('Functions', ''))} />;
            if (className?.includes('Columns')) return <Columns3 className={cn("w-4 h-4 text-sky-400", className.replace('Columns', ''))} />;
            if (className?.includes('Indexes')) return <GitBranch className={cn("w-4 h-4 text-teal-400", className.replace('Indexes', ''))} />;
            if (className?.includes('Triggers')) return <Activity className={cn("w-4 h-4 text-orange-400", className.replace('Triggers', ''))} />;
            if (className?.includes('Constraints')) return <Shield className={cn("w-4 h-4 text-rose-400", className.replace('Constraints', ''))} />;
            return <Folder className={cn("w-4 h-4 text-amber-500 fill-amber-500/10", className)} />;
        case 'table':
            return <Table className={cn("w-4 h-4 text-blue-500", className)} />;
        case 'view':
            return <Eye className={cn("w-4 h-4 text-purple-400", className)} />;
        case 'function':
            return <Variable className={cn("w-4 h-4 text-yellow-500", className)} />;
        case 'procedure':
            return <FileCode className={cn("w-4 h-4 text-emerald-500", className)} />;
        case 'collection':
            return <FileCode className={cn("w-4 h-4 text-emerald-500", className)} />;
        case 'column':
            return <Binary className={cn("w-4 h-4 text-slate-400", className)} />;
        case 'primary_key':
            return <Key className={cn("w-4 h-4 text-amber-400 rotate-45", className)} />;
        case 'index':
            return <GitBranch className={cn("w-4 h-4 text-teal-400", className)} />;
        case 'trigger':
            return <Activity className={cn("w-4 h-4 text-orange-400", className)} />;
        case 'constraint':
            return <Shield className={cn("w-4 h-4 text-rose-400", className)} />;
        default:
            return <Box className={cn("w-4 h-4 text-slate-400", className)} />;
    }
});

FileIcon.displayName = 'FileIcon';

interface TreeNodeProps {
    node: TreeNode;
    level: number;
    connectionId?: string | null;
    onKeyboardOpenTable?: () => void;
}

export const TreeNodeItem: React.FC<TreeNodeProps> = memo(({ node, level, connectionId: connectionIdProp, onKeyboardOpenTable }) => {
    // Individual selectors to prevent infinite loops (Zustand best practice)
    const storeActiveId = useAppStore(state => state.activeConnectionId);
    const expandedNodes = useAppStore(state => state.expandedNodes);
    const toggleExpansion = useAppStore(state => state.toggleNodeExpansion);
    const openTab = useAppStore(state => state.openTab);
    const activeDatabase = useAppStore(state => state.activeDatabase);
    const setActiveDatabase = useAppStore(state => state.setActiveDatabase);
    const setNosqlDatabase = useAppStore(state => state.setNosqlDatabase);
    const setNosqlCollection = useAppStore(state => state.setNosqlCollection);
    const nosqlActiveCollection = useAppStore(state => state.nosqlActiveCollection);
    const nosqlActiveDatabase = useAppStore(state => state.nosqlActiveDatabase);
    const lang = useAppStore(state => state.lang);
    
    const connectionId = connectionIdProp || storeActiveId;
    const activeConnection = useAppStore(state => state.connections.find(c => c.id === connectionId));

    const isExpanded = expandedNodes.includes(node.id);
    const { data: children, isLoading } = useDatabaseHierarchy(isExpanded ? node.id : null, connectionId);
    
    const isNoSql = activeConnection?.type === 'mongodb' || activeConnection?.type === 'mongodb+srv' || activeConnection?.type === 'redis';
    const isActiveDb = node.type === 'database' && (isNoSql ? nosqlActiveDatabase === node.name : activeDatabase === node.name);

    const handleToggle = (e?: React.MouseEvent) => {
        e?.stopPropagation();
        e?.currentTarget.parentElement?.focus();
        if (node.type === 'database') {
            if (node.hasChildren) toggleExpansion(node.id);
            if (isNoSql) setNosqlDatabase(node.name);
            else setActiveDatabase(node.name);
        } else if (node.type === 'collection') {
            setNosqlCollection(node.name);
        } else {
            if (node.hasChildren) toggleExpansion(node.id);
        }
    };

    const handleDoubleClick = () => {
        if (node.type === 'table' || node.type === 'view') {
            openTab({
                id: node.id,
                title: node.name,
                type: 'table',
                metadata: { tableId: node.id }
            });
        }
    };

    const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
        if (event.target !== event.currentTarget || event.altKey || event.ctrlKey || event.metaKey) return;
        const { key, currentTarget: item } = event;
        if (!['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'Enter', ' '].includes(key)) return;
        event.preventDefault();
        event.stopPropagation();

        if (key === 'Enter' && (node.type === 'table' || node.type === 'view')) {
            handleDoubleClick();
            onKeyboardOpenTable?.();
        } else if (key === 'Enter' || key === ' ') {
            handleToggle();
        } else if (key === 'ArrowRight' && node.hasChildren) {
            if (isExpanded) item.querySelector<HTMLElement>('[role="treeitem"]')?.focus();
            else handleToggle();
        } else if (key === 'ArrowLeft') {
            if (isExpanded && node.hasChildren) handleToggle();
            else item.parentElement?.closest<HTMLElement>('[role="treeitem"]')?.focus();
        } else if (key !== 'ArrowRight') {
            const tree = item.closest('[role="tree"]');
            if (!tree) return;
            const visibleItems = Array.from(tree.querySelectorAll<HTMLElement>('[role="treeitem"]'));
            const index = visibleItems.indexOf(item);
            if (key === 'Home') visibleItems[0]?.focus();
            else if (key === 'End') visibleItems.at(-1)?.focus();
            else visibleItems[index + (key === 'ArrowDown' ? 1 : -1)]?.focus();
        }
    };

    return (
        <SidebarContextMenu 
            type={node.type} 
            connectionId={connectionId}
            onAction={(action) => {
                window.dispatchEvent(new CustomEvent('tree-node-action', {
                    detail: { action, nodeId: node.id, nodeType: node.type }
                }));
            }}
        >
            <div
                role="treeitem"
                aria-label={node.name}
                aria-expanded={node.hasChildren ? isExpanded : undefined}
                tabIndex={-1}
                onKeyDown={handleKeyDown}
                className="focus-visible:outline-none focus-visible:[&>div:first-child]:ring-2 focus-visible:[&>div:first-child]:ring-inset focus-visible:[&>div:first-child]:ring-primary"
            >
                <div
                    className={cn(
                        "flex items-center py-1.5 px-2 hover:bg-accent/50 cursor-pointer select-none text-sm group transition-all duration-200 border-l-2 border-transparent",
                        isExpanded && node.hasChildren && "bg-accent/20",
                        isActiveDb && "border-l-emerald-500 bg-emerald-500/10 hover:bg-emerald-500/15",
                        (isNoSql && node.type === 'collection' && nosqlActiveCollection === node.name) && "bg-green-500/10 border-l-green-500",
                        !isActiveDb && "hover:border-blue-500/50"
                    )}
                    style={{ paddingLeft: `${level * 12 + 4}px` }}
                    onClick={handleToggle}
                    onDoubleClick={handleDoubleClick}
                >
                    <span className="mr-0.5 w-4 h-4 flex items-center justify-center transition-transform duration-200 group-hover:scale-110">
                        {node.hasChildren && (
                            isExpanded ?
                                <ChevronDown className="w-3 h-3 text-muted-foreground/70" /> :
                                <ChevronRight className="w-3 h-3 text-muted-foreground/70" />
                        )}
                    </span>

                    <div className="flex items-center gap-2 flex-1 min-w-0">
                        <FileIcon type={node.type} className={cn("shrink-0 transition-all group-hover:drop-shadow-[0_0_3px_rgba(59,130,246,0.3)]", node.type === 'folder' ? node.name : '')} />
                        <span className={cn(
                            "truncate font-medium transition-colors text-[13px]",
                            node.type === 'database' || node.type === 'schema' ? "text-foreground/90 font-semibold uppercase tracking-tight" : "text-foreground/80 group-hover:text-foreground"
                        )}>
                            {node.name}
                        </span>

                        {node.hasChildren && !isExpanded && !isActiveDb && (
                            <div className="w-1.5 h-1.5 rounded-full bg-blue-500/20 opacity-0 group-hover:opacity-100 transition-opacity" />
                        )}
                        {isActiveDb && (
                            <div className="px-1.5 py-0.5 rounded-full bg-emerald-500/20 text-emerald-500 text-[8px] font-black uppercase tracking-wider">
                                {lang === 'vi' ? 'ĐANG CHỌN' : 'ACTIVE'}
                            </div>
                        )}
                    </div>
                </div>

                {isExpanded && node.hasChildren && (
                    <div className="relative" role="group" aria-busy={isLoading || undefined}>
                        <div
                            className="absolute left-[13px] top-0 bottom-0 w-px bg-border/40"
                            style={{ left: `${level * 12 + 11}px` }}
                        />

                        {isLoading && (
                            <div className="pl-12 text-[10px] text-muted-foreground/60 py-1 flex items-center gap-2">
                                <div className="w-2 h-2 rounded-full border border-blue-500/30 border-t-blue-500 animate-spin" />
                                {lang === 'vi' ? 'Đang tải...' : 'Loading...'}
                            </div>
                        )}
                        {children?.map(child => (
                            <TreeNodeItem key={child.id} node={child} level={level + 1} connectionId={connectionId} onKeyboardOpenTable={onKeyboardOpenTable} />
                        ))}
                    </div>
                )}
            </div>
        </SidebarContextMenu>
    );
});

TreeNodeItem.displayName = 'TreeNodeItem';
