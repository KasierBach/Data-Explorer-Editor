import React from 'react';
import { PanelLeftClose, PanelLeftOpen, Sparkles, MonitorSmartphone, Rows3 } from 'lucide-react';
import { Button } from '@/presentation/components/ui/button';
import { useAppStore } from '@/core/services/store';
import { cn } from '@/lib/utils';
import { getLayoutText } from './layoutI18n';

interface MobileWorkspaceBarProps {
    sidebarButtonRef?: React.Ref<HTMLButtonElement>;
    sidebarOpen: boolean;
    aiOpen: boolean;
    desktopModeOnMobile: boolean;
    onToggleSidebar: () => void;
    onToggleAi: () => void;
    onToggleDesktopMode: () => void;
    onToggleResults?: () => void;
    resultsOpen?: boolean;
}

export const MobileWorkspaceBar: React.FC<MobileWorkspaceBarProps> = ({
    sidebarButtonRef,
    sidebarOpen,
    aiOpen,
    desktopModeOnMobile,
    onToggleSidebar,
    onToggleAi,
    onToggleDesktopMode,
    onToggleResults,
    resultsOpen,
}) => {
    const text = getLayoutText(useAppStore((state) => state.lang));

    return (
        <div className="h-14 border-t bg-card/95 backdrop-blur supports-[backdrop-filter]:bg-card/85 px-2 flex items-center justify-between gap-2 shrink-0">
            <Button
                ref={sidebarButtonRef}
                variant={sidebarOpen ? 'secondary' : 'ghost'}
                size="sm"
                className="flex-1 h-11 gap-1.5 text-xs"
                onClick={onToggleSidebar}
            >
                {sidebarOpen ? <PanelLeftClose className="w-4 h-4" /> : <PanelLeftOpen className="w-4 h-4" />}
                {sidebarOpen ? text.hideExplorer : text.explorer}
            </Button>

            {onToggleResults && (
                <Button
                    variant={resultsOpen ? 'secondary' : 'ghost'}
                    size="sm"
                    className="flex-1 h-11 gap-1.5 text-xs"
                    onClick={onToggleResults}
                >
                    <Rows3 className="w-4 h-4" />
                    {resultsOpen ? text.hideResults : text.results}
                </Button>
            )}

            <Button
                variant={desktopModeOnMobile ? 'secondary' : 'ghost'}
                size="sm"
                className={cn("h-11 min-w-11 gap-1.5 text-xs", onToggleResults ? "px-2" : "flex-1")}
                onClick={onToggleDesktopMode}
                aria-label={desktopModeOnMobile ? text.turnOffDesktopMode : text.turnOnDesktopMode}
                aria-pressed={desktopModeOnMobile}
            >
                <MonitorSmartphone className="w-4 h-4" />
                {!onToggleResults && text.desktop}
            </Button>

            <Button
                variant={aiOpen ? 'secondary' : 'ghost'}
                size="sm"
                className="flex-1 h-11 gap-1.5 text-xs"
                onClick={onToggleAi}
            >
                <Sparkles className="w-4 h-4" />
                {aiOpen ? text.hideAi : text.ai}
            </Button>
        </div>
    );
};
