import { useState, useCallback, useEffect, useRef, useMemo, type RefObject } from 'react';

interface UseVerticalResizablePanelOptions {
    initialHeight: number;
    minHeight: number;
    maxHeight?: number;
    containerRef?: RefObject<HTMLDivElement | null>;
    onHeightChange?: (height: number) => void;
}

function getClientY(event: MouseEvent | PointerEvent | TouchEvent) {
    if ('touches' in event && event.touches.length > 0) {
        return event.touches[0].clientY;
    }
    if ('changedTouches' in event && event.changedTouches.length > 0) {
        return event.changedTouches[0].clientY;
    }
    return (event as MouseEvent | PointerEvent).clientY;
}

/**
 * Hook for creating vertically resizable panels (top-bottom split).
 * Similar to useResizablePanel but for height.
 */
export function useVerticalResizablePanel({
    initialHeight,
    minHeight,
    maxHeight,
    containerRef,
    onHeightChange
}: UseVerticalResizablePanelOptions) {
    const [isDragging, setIsDragging] = useState(false);
    const [height, setHeight] = useState(initialHeight);
    const [availableHeight, setAvailableHeight] = useState(() => typeof window === 'undefined' ? initialHeight : window.innerHeight);

    const isDraggingRef = useRef(false);
    const dragOriginRef = useRef<{ y: number; height: number } | null>(null);

    useEffect(() => {
        const container = containerRef?.current;
        const measure = () => {
            const nextHeight = container?.clientHeight ?? window.innerHeight;
            if (nextHeight > 0) setAvailableHeight(nextHeight);
        };
        measure();
        window.addEventListener('resize', measure);
        const observer = container && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
        if (observer && container) observer.observe(container);
        return () => {
            window.removeEventListener('resize', measure);
            observer?.disconnect();
        };
    }, [containerRef]);

    const maximum = maxHeight !== undefined
        ? Math.floor(maxHeight <= 1 ? availableHeight * maxHeight : maxHeight)
        : availableHeight;
    const minimum = Math.min(minHeight, maximum);
    const clampHeight = useCallback((next: number) => Math.min(maximum, Math.max(minimum, next)), [maximum, minimum]);
    const visibleHeight = containerRef ? clampHeight(height) : height;
    const resizeTo = useCallback((next: number | ((current: number) => number)) => {
        setHeight(current => clampHeight(typeof next === 'function' ? next(clampHeight(current)) : next));
    }, [clampHeight]);

    const startResizing = useCallback((e: React.MouseEvent | React.PointerEvent | React.TouchEvent) => {
        e.preventDefault();
        e.stopPropagation();
        isDraggingRef.current = true;
        if (containerRef) dragOriginRef.current = { y: getClientY(e.nativeEvent), height: visibleHeight };
        setIsDragging(true);
        document.body.style.cursor = 'row-resize';
        document.body.style.userSelect = 'none';
        document.body.style.touchAction = 'none';
    }, [containerRef, visibleHeight]);

    const stopResizing = useCallback(() => {
        if (!isDraggingRef.current) return;
        isDraggingRef.current = false;
        dragOriginRef.current = null;
        setIsDragging(false);
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
        document.body.style.touchAction = '';
    }, []);

    const resize = useCallback((e: MouseEvent | PointerEvent | TouchEvent) => {
        if (!isDraggingRef.current) return;

        const y = getClientY(e);
        const origin = dragOriginRef.current;
        resizeTo(origin ? origin.height + origin.y - y : window.innerHeight - y);
    }, [resizeTo]);

    useEffect(() => {
        const handleTouchMove = (event: TouchEvent) => {
            resize(event);
        };

        window.addEventListener('pointermove', resize);
        window.addEventListener('pointerup', stopResizing);
        window.addEventListener('pointercancel', stopResizing);
        window.addEventListener('mousemove', resize);
        window.addEventListener('mouseup', stopResizing);
        window.addEventListener('touchmove', handleTouchMove, { passive: false });
        window.addEventListener('touchend', stopResizing);
        window.addEventListener('touchcancel', stopResizing);

        return () => {
            window.removeEventListener('pointermove', resize);
            window.removeEventListener('pointerup', stopResizing);
            window.removeEventListener('pointercancel', stopResizing);
            window.removeEventListener('mousemove', resize);
            window.removeEventListener('mouseup', stopResizing);
            window.removeEventListener('touchmove', handleTouchMove);
            window.removeEventListener('touchend', stopResizing);
            window.removeEventListener('touchcancel', stopResizing);
        };
    }, [resize, stopResizing]);

    // Use ref for callback to avoid infinite loops if the function is not memoized
    const onHeightChangeRef = useRef(onHeightChange);
    useEffect(() => {
        onHeightChangeRef.current = onHeightChange;
    }, [onHeightChange]);

    // Notify parent of height changes when drag completes
    useEffect(() => {
        if (!isDragging && onHeightChangeRef.current) {
            onHeightChangeRef.current(height);
        }
    }, [isDragging, height]);

    return useMemo(() => ({
        height: visibleHeight,
        setHeight,
        resizeTo,
        maxHeight: maximum,
        isDragging,
        startResizing
    }), [visibleHeight, resizeTo, maximum, isDragging, startResizing]);
}
