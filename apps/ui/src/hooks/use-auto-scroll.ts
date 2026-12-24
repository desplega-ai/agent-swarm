import { useCallback, useEffect, useRef, useState } from "react";
import { scrollBehavior } from "../lib/scroll-behavior";

interface UseAutoScrollResult {
  /** Whether auto-scroll is currently following new content */
  isFollowing: boolean;
  /** Manually scroll to bottom and re-enable auto-follow */
  scrollToBottom: () => void;
  /** Read the position again after a layout change that fired no scroll event (a block opened). */
  recheck: () => void;
  /** Stop following, and drop a scroll to the bottom that is still due: the caller scrolls elsewhere. */
  unfollow: () => void;
}

/**
 * Auto-scroll hook that scrolls to bottom when dependencies change,
 * but only if the user was already at/near the bottom.
 * If user has scrolled up to read history, it won't interrupt them.
 * A view at the bottom also stays there when the element gets shorter.
 *
 * Returns state and controls to show a "Follow" button when auto-scroll is disabled.
 *
 * @param element - The scrollable element ref
 * @param deps - Array of dependencies that trigger scroll check
 * @returns Object with isFollowing state and scrollToBottom function
 */
export function useAutoScroll(
  element: HTMLDivElement | null,
  deps: unknown[],
): UseAutoScrollResult {
  const [isFollowing, setIsFollowing] = useState(true);
  const hasInitializedRef = useRef(false);
  const dueScroll = useRef(0);

  // Track scroll position to determine if user is near bottom
  const handleScroll = useCallback(() => {
    if (element && element.clientHeight > 0) {
      const { scrollTop, scrollHeight, clientHeight } = element;
      // Consider "near bottom" if within 100px of the bottom
      const nearBottom = scrollHeight - scrollTop - clientHeight < 100;
      setIsFollowing(nearBottom);
    }
  }, [element]);

  // Manual scroll to bottom function
  const scrollToBottom = useCallback(() => {
    if (element) {
      element.scrollTo({
        top: element.scrollHeight,
        behavior: scrollBehavior(),
      });
      setIsFollowing(true);
    }
  }, [element]);

  // Attach scroll listener
  useEffect(() => {
    if (!element) return;

    element.addEventListener("scroll", handleScroll);
    return () => element.removeEventListener("scroll", handleScroll);
  }, [element, handleScroll]);

  // The view gets shorter (the composer grows, the keyboard opens): a view at
  // the end stays at the end, so its last lines do not go under the new edge.
  useEffect(() => {
    if (!element) return;
    let height = element.clientHeight;
    const observer = new ResizeObserver(() => {
      const next = element.clientHeight;
      if (next === 0) return;
      const before = height;
      height = next;
      if (before === 0 || height >= before) return;
      const fromEnd = element.scrollHeight - element.scrollTop - before;
      if (fromEnd < 100) element.scrollTop = element.scrollHeight;
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [element]);

  // Auto-scroll when dependencies change
  useEffect(() => {
    if (!element) return;

    const doScrollToBottom = () => {
      window.clearTimeout(dueScroll.current);
      dueScroll.current = window.setTimeout(() => {
        if (element.clientHeight === 0) return;
        element.scrollTo({
          top: element.scrollHeight,
          behavior: hasInitializedRef.current ? scrollBehavior() : "instant",
        });
      }, 50);
    };

    if (!hasInitializedRef.current) {
      // Initial load - scroll to bottom immediately
      doScrollToBottom();
      hasInitializedRef.current = true;
      setIsFollowing(true);
    } else if (isFollowing) {
      // Subsequent updates - only scroll if user was near bottom
      doScrollToBottom();
    }
  }, [element, isFollowing, ...deps]);

  const unfollow = useCallback(() => {
    window.clearTimeout(dueScroll.current);
    setIsFollowing(false);
  }, []);

  return { isFollowing, scrollToBottom, recheck: handleScroll, unfollow };
}
