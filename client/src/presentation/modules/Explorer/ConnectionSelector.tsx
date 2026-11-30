import React, { useState } from "react"
import {
    Select,
    SelectContent,
    SelectGroup,
    SelectItem,
    SelectLabel,
    SelectTrigger,
} from "../../components/ui/select"
import { useAppStore } from "@/core/services/store"
import { PlusCircle, Server, Trash, Loader2, Activity, RefreshCw, Share2, Users, Pencil } from "lucide-react"
import { SiPostgresql, SiMysql, SiClickhouse, SiMongodb, SiRedis } from "react-icons/si"
import { DiMsqlServer } from "react-icons/di"
import { ConnectionService } from "@/core/services/ConnectionService"
import { ShareConnectionDialog } from "../Connection/ShareConnectionDialog"
import { pickFallbackConnectionId } from "./connectionSelectorUtils"
import { getWorkspaceText } from "@/core/utils/workspaceText"

/** Returns a database-type-specific icon and accent color. */
const getDbBranding = (type?: string) => {
    switch (type) {
        case 'postgres':
            return {
                color: 'text-sky-400',
                bg: 'bg-sky-500/10',
                bgHover: 'group-hover:bg-sky-500/20',
                label: 'PG',
                icon: <SiPostgresql aria-hidden="true" className="w-3.5 h-3.5" />,
            };
        case 'cockroach':
            return {
                color: 'text-indigo-400',
                bg: 'bg-indigo-500/10',
                bgHover: 'group-hover:bg-indigo-500/20',
                label: 'CR',
                icon: <Server className="w-3.5 h-3.5" />,
            };
        case 'mysql':
            return {
                color: 'text-orange-400',
                bg: 'bg-orange-500/10',
                bgHover: 'group-hover:bg-orange-500/20',
                label: 'MY',
                icon: <SiMysql aria-hidden="true" className="w-4 h-4" />,
            };
        case 'mariadb':
            return {
                color: 'text-amber-400',
                bg: 'bg-amber-500/10',
                bgHover: 'group-hover:bg-amber-500/20',
                label: 'MA',
                icon: <SiMysql aria-hidden="true" className="w-4 h-4" />,
            };
        case 'mssql':
            return {
                color: 'text-red-400',
                bg: 'bg-red-500/10',
                bgHover: 'group-hover:bg-red-500/20',
                label: 'MS',
                icon: <DiMsqlServer aria-hidden="true" className="w-4 h-4 scale-150" />,
            };
        case 'clickhouse':
            return {
                color: 'text-yellow-400',
                bg: 'bg-yellow-500/10',
                bgHover: 'group-hover:bg-yellow-500/20',
                label: 'CH',
                icon: <SiClickhouse aria-hidden="true" className="w-3.5 h-3.5" />,
            };
        case 'mongodb':
        case 'mongodb+srv':
            return {
                color: 'text-green-400',
                bg: 'bg-green-500/10',
                bgHover: 'group-hover:bg-green-500/20',
                label: 'MONGO',
                icon: <SiMongodb aria-hidden="true" className="w-3.5 h-3.5" />,
            };
        case 'redis':
            return {
                color: 'text-red-400',
                bg: 'bg-red-500/10',
                bgHover: 'group-hover:bg-red-500/20',
                label: 'REDIS',
                icon: <SiRedis aria-hidden="true" className="w-3.5 h-3.5" />,
            };
        default:
            return {
                color: 'text-blue-400',
                bg: 'bg-blue-500/10',
                bgHover: 'group-hover:bg-blue-500/20',
                label: 'DB',
                icon: <Server className="w-3.5 h-3.5" />,
            };
    }
};

const NOSQL_TYPES = ['mongodb', 'mongodb+srv'];
const SQL_TYPES = ['postgres', 'cockroach', 'mysql', 'mariadb', 'mssql', 'clickhouse'];

interface ConnectionSelectorProps {
    /** 'sql' = only relational, 'nosql' = only supported MongoDB sources, undefined = all */
    filter?: 'sql' | 'nosql';
}

export function ConnectionSelector({ filter }: ConnectionSelectorProps) {
    const { connections, activeConnectionId, setActiveConnectionId, openConnectionDialog, removeConnection, updateConnection, lang } = useAppStore()
    const text = getWorkspaceText(lang).connectionSelector
    const nosqlActiveConnectionId = useAppStore(state => state.nosqlActiveConnectionId);
    const setNosqlActiveConnectionId = useAppStore(state => state.setNosqlActiveConnectionId);
    const [isDeleting, setIsDeleting] = useState<string | null>(null)
    const [isCheckingHealth, setIsCheckingHealth] = useState<string | null>(null)
    const [shareConnectionId, setShareConnectionId] = useState<string | null>(null)

    const checkedConnectionIds = React.useRef<Set<string>>(new Set())
    const manuallySelectedConnectionId = React.useRef<string | null>(null)

    // Determine which connectionId to use based on workspace filter
    const currentConnectionId = filter === 'nosql' ? nosqlActiveConnectionId : activeConnectionId;
    const setCurrentConnectionId = filter === 'nosql' ? setNosqlActiveConnectionId : setActiveConnectionId;

    // Filter connections based on workspace type
    const visibleConnections = React.useMemo(() => {
        if (!filter) return connections.filter(c => c.type !== 'redis');
        const allowedTypes = filter === 'nosql' ? NOSQL_TYPES : SQL_TYPES;
        return connections.filter(c => allowedTypes.includes(c.type));
    }, [connections, filter]);
    const listedConnections = filter === 'sql' ? visibleConnections : [
        ...visibleConnections,
        ...connections.filter(connection => connection.type === 'redis'),
    ];

    // Auto-select first visible connection if current one isn't in the filtered list
    React.useEffect(() => {
        if (visibleConnections.length > 0) {
            const currentIsVisible = visibleConnections.some(c => c.id === currentConnectionId);
            if (!currentIsVisible) {
                setCurrentConnectionId(visibleConnections[0].id);
            }
        } else if (connections.some(c => c.id === currentConnectionId && c.type === 'redis')) {
            setCurrentConnectionId(null);
        }
    }, [connections, visibleConnections, currentConnectionId, setCurrentConnectionId]);

    const activeConn = visibleConnections.find(c => c.id === currentConnectionId);
    const activeBranding = getDbBranding(activeConn?.type);
    const fallbackConnectionId = React.useMemo(() => {
        if (!currentConnectionId || activeConn?.lastHealthStatus !== 'error') {
            return null;
        }

        return pickFallbackConnectionId(
            visibleConnections,
            currentConnectionId,
            manuallySelectedConnectionId.current === currentConnectionId,
        );
    }, [activeConn?.lastHealthStatus, currentConnectionId, visibleConnections]);

    const handleConnectionChange = (connectionId: string) => {
        if (!visibleConnections.some(connection => connection.id === connectionId)) return;
        manuallySelectedConnectionId.current = connectionId;
        setCurrentConnectionId(connectionId);
    };

    const runHealthCheck = React.useCallback(async (connectionId: string) => {
        setIsCheckingHealth(connectionId);
        try {
            const result = await ConnectionService.checkConnectionHealth(connectionId);
            updateConnection(connectionId, {
                lastHealthStatus: result.status,
                lastHealthCheckAt: result.checkedAt,
                lastHealthError: result.error,
                lastConnectionLatencyMs: result.latencyMs,
                ...(result.status === 'healthy' ? { lastConnectedAt: result.checkedAt } : {}),
            });
        } catch (error) {
            updateConnection(connectionId, {
                lastHealthStatus: 'error',
                lastHealthCheckAt: new Date().toISOString(),
                lastHealthError: error instanceof Error ? error.message : 'Health check failed',
            });
        } finally {
            setIsCheckingHealth(null);
        }
    }, [updateConnection]);

    React.useEffect(() => {
        if (!fallbackConnectionId || activeConn?.lastHealthStatus !== 'error') {
            return;
        }

        setCurrentConnectionId(fallbackConnectionId);
    }, [activeConn?.lastHealthStatus, fallbackConnectionId, setCurrentConnectionId]);

    React.useEffect(() => {
        const connectionId = activeConn?.id;
        if (!connectionId || checkedConnectionIds.current.has(connectionId)) return;
        checkedConnectionIds.current.add(connectionId);
        void runHealthCheck(connectionId);
    }, [activeConn?.id, runHealthCheck]);

    const handleDelete = async (e: React.MouseEvent, id: string) => {
        e.preventDefault();
        e.stopPropagation();
        if (!confirm(text.confirmDeleteConnection)) return;

        setIsDeleting(id);
        try {
            await ConnectionService.deleteConnection(id);
            removeConnection(id);
        } catch (error) {
            console.error('Error deleting connection:', error);
            alert(error instanceof Error ? error.message : text.deleteConnectionFallback);
        } finally {
            setIsDeleting(null);
        }
    }


    const handleShare = (e: React.MouseEvent | React.PointerEvent, connectionId: string) => {
        e.stopPropagation();
        e.preventDefault();
        setShareConnectionId(connectionId);
    };

    const handleEdit = (e: React.MouseEvent | React.PointerEvent, connectionId: string) => {
        e.stopPropagation();
        e.preventDefault();
        openConnectionDialog(connectionId);
    };

    const getHealthTone = (status?: string) => {
        if (status === 'healthy') {
            return 'text-emerald-400 bg-emerald-500/10 border-emerald-500/20';
        }
        if (status === 'error') {
            return 'text-red-400 bg-red-500/10 border-red-500/20';
        }
        return 'text-muted-foreground bg-muted/40 border-border/50';
    };

    return (
        <div className="px-0">
            <div className="space-y-2">
                <Select value={activeConn?.id ?? ''} onValueChange={handleConnectionChange}>
                    <SelectTrigger aria-label={text.selectInstance} className="w-full h-10 bg-muted/30 border-none ring-1 ring-border/50 hover:ring-blue-500/30 transition-all rounded-xl shadow-inner group">
                        <div className="flex items-center gap-2.5 truncate">
                            <div className={`w-6 h-6 rounded-lg ${activeBranding.bg} flex items-center justify-center shrink-0 ${activeBranding.bgHover} transition-colors ${activeBranding.color}`}>
                                {activeBranding.icon}
                            </div>
                            <span className="truncate">
                                {activeConn ? activeConn.name : text.selectInstance}
                            </span>
                        </div>
                    </SelectTrigger>
                    <SelectContent className="rounded-xl border-none shadow-2xl ring-1 ring-black/5 backdrop-blur-xl bg-card/95">
                        <SelectGroup>
                            <SelectLabel className="text-[10px] uppercase tracking-widest text-muted-foreground/70 px-4 py-2">
                                {filter === 'nosql'
                                    ? text.noSqlInstances
                                    : filter === 'sql'
                                        ? text.sqlInstances
                                        : text.availableInstances}
                            </SelectLabel>
                            {listedConnections.map((conn) => {
                                const branding = getDbBranding(conn.type);
                                const isAutoNamed = conn.name.includes('@');
                                const workspaceUnavailable = conn.type === 'redis';

                                return (
                                    <div key={conn.id} className="group relative flex items-center pr-2">
                                        <SelectItem value={conn.id} disabled={workspaceUnavailable} textValue={conn.name} className="cursor-pointer focus:bg-blue-500/10 focus:text-blue-600 rounded-lg mx-1 flex-1 pr-28">
                                            <div className="flex items-center gap-2.5 text-left py-0.5 min-w-0">
                                                <div className={`w-5 h-5 rounded-md ${branding.bg} flex items-center justify-center shrink-0 ${branding.color}`}>
                                                    {branding.icon}
                                                </div>
                                                <div className="flex flex-col min-w-0 flex-1 pr-2">
                                                    <div className="flex items-center gap-1.5 min-w-0">
                                                        <span className="font-bold text-sm truncate">{conn.name}</span>
                                                        {conn.organizationId && (
                                                            <Users className="w-3 h-3 text-blue-400 shrink-0" />
                                                        )}
                                                    </div>
                                                    <div className="flex items-center gap-2 opacity-60 flex-wrap">

                                                        <span className={`text-[9px] font-bold uppercase ${branding.color}`}>{branding.label}</span>
                                                        {workspaceUnavailable && <span className="text-[10px]">{text.redisWorkspaceUnavailable}</span>}
                                                        {/* Only show host if it's not already in the name and not localhost */}
                                                        {!isAutoNamed && conn.host && conn.host !== 'localhost' && (
                                                            <>
                                                                <span className="w-0.5 h-0.5 rounded-full bg-muted-foreground/40" />
                                                                <span className="text-[10px] truncate max-w-[100px]">{conn.host}</span>
                                                            </>
                                                        )}
                                                        {conn.environment && conn.environment !== 'none' && (
                                                            <>
                                                                <span className="w-0.5 h-0.5 rounded-full bg-muted-foreground/40" />
                                                                <span className={`text-[9px] font-bold uppercase px-1 py-0.2 rounded ${conn.environment === 'production'
                                                                        ? 'text-red-500 bg-red-500/10'
                                                                        : conn.environment === 'staging'
                                                                            ? 'text-amber-500 bg-amber-500/10'
                                                                            : 'text-emerald-500 bg-emerald-500/10'
                                                                    }`}>
                                                                    {conn.environment === 'production' ? 'PROD' : conn.environment === 'staging' ? 'STAGE' : 'DEV'}
                                                                </span>
                                                            </>
                                                        )}
                                                        {conn.readOnly && (
                                                            <>
                                                                <span className="w-0.5 h-0.5 rounded-full bg-muted-foreground/40" />
                                                                <span className="text-[9px] font-bold uppercase text-amber-400">RO</span>
                                                            </>
                                                        )}
                                                        {conn.lastHealthStatus && (
                                                            <>
                                                                <span className="w-0.5 h-0.5 rounded-full bg-muted-foreground/40" />
                                                                <span className={`text-[9px] font-bold uppercase ${conn.lastHealthStatus === 'healthy' ? 'text-emerald-400' : 'text-red-400'}`}>
                                                                    {conn.lastHealthStatus}
                                                                </span>
                                                            </>
                                                        )}
                                                    </div>
                                                </div>
                                            </div>
                                        </SelectItem>
                                        <div className="absolute right-2 flex items-center gap-1 opacity-0 group-hover:opacity-100 transition-opacity z-10 bg-background/95 dark:bg-card/95 backdrop-blur-md px-1.5 py-0.5 rounded-lg border border-border/70 shadow-md">
                                            <div
                                                className="p-1.5 rounded-md hover:bg-blue-500/20 text-muted-foreground hover:text-blue-500 cursor-pointer"
                                                title={lang === 'vi' ? 'Chỉnh sửa kết nối' : 'Edit Connection'}
                                                onPointerDown={(e) => handleEdit(e, conn.id)}
                                            >
                                                <Pencil className="w-3.5 h-3.5" />
                                            </div>
                                            <div
                                                className="p-1.5 rounded-md hover:bg-blue-500/20 text-muted-foreground hover:text-blue-500 cursor-pointer"
                                                title={lang === 'vi' ? 'Chia sẻ kết nối' : 'Share Connection'}
                                                onPointerDown={(e) => handleShare(e, conn.id)}
                                            >
                                                <Share2 className="w-3.5 h-3.5" />
                                            </div>
                                            <div
                                                className="p-1.5 rounded-md hover:bg-red-500/20 text-muted-foreground hover:text-red-500 cursor-pointer"
                                                title={lang === 'vi' ? 'Xóa kết nối' : 'Delete Connection'}
                                                onPointerDown={(e) => handleDelete(e, conn.id)}
                                            >
                                                {isDeleting === conn.id ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Trash className="w-3.5 h-3.5" />}
                                            </div>
                                        </div>
                                    </div>
                                );
                            })}
                        </SelectGroup>
                        <div className="p-2 border-t border-border/10 mt-2 bg-muted/10">
                            <button
                                type="button"
                                className="flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-xs font-bold uppercase tracking-wider text-muted-foreground/70 transition-all hover:bg-blue-500/10 hover:text-blue-600"
                                onClick={(e) => {
                                    e.stopPropagation();
                                    openConnectionDialog();
                                }}
                            >
                                <PlusCircle className="w-4 h-4" />
                                <span>{text.provisionServer}</span>
                            </button>
                        </div>

                    </SelectContent>
                </Select>
                <ShareConnectionDialog
                    connectionId={shareConnectionId}
                    open={!!shareConnectionId}
                    onOpenChange={(open) => !open && setShareConnectionId(null)}
                />
                {activeConn && (
                    <div className="flex items-center justify-between gap-2 rounded-xl border border-border/50 bg-muted/20 px-3 py-2">
                        <div className="flex items-center gap-2 min-w-0">
                            <div className={`flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-bold uppercase ${getHealthTone(activeConn.lastHealthStatus)}`}>
                                <Activity className="w-3 h-3" />
                                {activeConn.lastHealthStatus || text.unknownHealth}
                            </div>
                            {activeConn.readOnly && (
                                <div className="rounded-full border border-amber-500/20 bg-amber-500/10 px-2 py-0.5 text-[10px] font-bold uppercase text-amber-400">
                                    {text.readOnly}
                                </div>
                            )}
                            {activeConn.lastConnectionLatencyMs !== undefined && activeConn.lastConnectionLatencyMs !== null && (
                                <span className="text-[10px] text-muted-foreground">
                                    {activeConn.lastConnectionLatencyMs}ms
                                </span>
                            )}
                        </div>
                        <button
                            type="button"
                            className="inline-flex h-7 items-center gap-1 rounded-md border border-border/50 bg-background px-2 text-[10px] font-semibold text-muted-foreground transition-colors hover:text-foreground"
                            onClick={() => void runHealthCheck(activeConn.id)}
                            disabled={isCheckingHealth === activeConn.id}
                        >
                            {isCheckingHealth === activeConn.id ? <Loader2 className="w-3 h-3 animate-spin" /> : <RefreshCw className="w-3 h-3" />}
                            {text.check}
                        </button>

                    </div>
                )}
            </div>
        </div>
    )
}
