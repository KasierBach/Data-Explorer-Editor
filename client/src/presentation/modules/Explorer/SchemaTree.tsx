import { useEffect, useRef, type FocusEvent } from 'react';
import type { TreeNode } from '@/core/domain/entities';
import { TreeNodeItem } from './TreeNodeItem';

interface SchemaTreeProps {
    label: string;
    nodes: TreeNode[];
    connectionId?: string | null;
    onKeyboardOpenTable?: () => void;
}

export function SchemaTree({ label, nodes, connectionId, onKeyboardOpenTable }: SchemaTreeProps) {
    const treeRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        const tree = treeRef.current;
        if (!tree) return;

        const ensureTabStop = () => {
            if (!tree.querySelector('[role="treeitem"][tabindex="0"]')) {
                const first = tree.querySelector<HTMLElement>('[role="treeitem"]');
                if (first) first.tabIndex = 0;
            }
        };
        ensureTabStop();
        const observer = new MutationObserver(ensureTabStop);
        observer.observe(tree, { childList: true, subtree: true });
        return () => observer.disconnect();
    }, []);

    const moveTabStop = (event: FocusEvent<HTMLDivElement>) => {
        const item = event.target;
        if (item.getAttribute('role') !== 'treeitem') return;
        const previous = event.currentTarget.querySelector<HTMLElement>('[role="treeitem"][tabindex="0"]');
        if (previous && previous !== item) previous.tabIndex = -1;
        item.tabIndex = 0;
    };

    return (
        <div ref={treeRef} role="tree" aria-label={label} onFocus={moveTabStop} className="space-y-0.5">
            {nodes.map(node => (
                <TreeNodeItem
                    key={node.id}
                    node={node}
                    level={0}
                    connectionId={connectionId}
                    onKeyboardOpenTable={onKeyboardOpenTable}
                />
            ))}
        </div>
    );
}
