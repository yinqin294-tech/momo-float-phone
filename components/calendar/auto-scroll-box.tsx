"use client";

import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";

type OverflowState = {
  isOverflowing: boolean;
  canScrollUp: boolean;
  canScrollDown: boolean;
};

const INITIAL_STATE: OverflowState = {
  isOverflowing: false,
  canScrollUp: false,
  canScrollDown: false,
};

/**
 * 超出框定高度自动启用纵向滚动的容器：
 * - 未超出 maxHeight 时自然贴合内容，不显示多余留白或滚动提示
 * - 检测到 scrollHeight > clientHeight 时自动开启内部滑动，并提供上下渐隐边缘与「下滑查看更多」提示
 */
export function CalendarAutoScrollBox({
  children,
  maxHeight = 208,
  className = "",
  contentClassName = "",
  watchKey,
  hintText = "下滑查看更多",
}: {
  children: ReactNode;
  maxHeight?: number;
  className?: string;
  contentClassName?: string;
  watchKey?: string | number;
  hintText?: string;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const innerRef = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<OverflowState>(INITIAL_STATE);

  const measure = useCallback(() => {
    const el = scrollRef.current;
    const inner = innerRef.current;
    if (!el) return;
    const contentHeight = inner ? inner.scrollHeight : el.scrollHeight;
    const isOverflowing = contentHeight > maxHeight + 2 && el.scrollHeight - el.clientHeight > 2;
    const canScrollUp = isOverflowing && el.scrollTop > 2;
    const canScrollDown = isOverflowing && el.scrollTop + el.clientHeight < el.scrollHeight - 2;
    setState(prev =>
      prev.isOverflowing === isOverflowing &&
      prev.canScrollUp === canScrollUp &&
      prev.canScrollDown === canScrollDown
        ? prev
        : { isOverflowing, canScrollUp, canScrollDown },
    );
  }, [maxHeight]);

  useEffect(() => {
    measure();
    const rafId = requestAnimationFrame(measure);
    const el = scrollRef.current;
    const inner = innerRef.current;
    if (!el || typeof ResizeObserver === "undefined") {
      return () => cancelAnimationFrame(rafId);
    }
    const observer = new ResizeObserver(() => measure());
    observer.observe(el);
    if (inner) observer.observe(inner);
    return () => {
      cancelAnimationFrame(rafId);
      observer.disconnect();
    };
  }, [measure, watchKey, maxHeight]);

  const handleScrollMore = () => {
    const el = scrollRef.current;
    if (!el) return;
    const step = Math.max(88, Math.round(el.clientHeight * 0.72));
    el.scrollBy({ top: step, behavior: "smooth" });
  };

  return (
    <div
      className={`calendar-auto-scroll-wrap${className ? ` ${className}` : ""}`}
      data-overflowing={state.isOverflowing ? "true" : undefined}
      data-scroll-up={state.canScrollUp ? "true" : undefined}
      data-scroll-down={state.canScrollDown ? "true" : undefined}
      style={{ "--calendar-scroll-max-h": `${maxHeight}px` } as CSSProperties}
    >
      <div
        ref={scrollRef}
        className="calendar-auto-scroll-viewport"
        onScroll={measure}
      >
        <div ref={innerRef} className={contentClassName || undefined}>
          {children}
        </div>
      </div>

      {state.canScrollUp ? <div className="calendar-auto-scroll-fade is-top" aria-hidden="true" /> : null}
      {state.canScrollDown ? (
        <>
          <div className="calendar-auto-scroll-fade is-bottom" aria-hidden="true" />
          <button
            type="button"
            className="calendar-auto-scroll-hint"
            onClick={handleScrollMore}
            aria-label={hintText}
          >
            <span>{hintText}</span>
            <ChevronDown size={12} />
          </button>
        </>
      ) : null}
    </div>
  );
}
