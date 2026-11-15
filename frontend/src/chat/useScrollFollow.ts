import { useEffect, useRef, type RefObject } from 'react';

/** 跟随意图与滚动位置分开；内容增长不会被误判为用户向上翻阅。 */
export function useScrollFollow(resetKey?: string) {
  const viewport = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const jump = useRef<HTMLButtonElement>(null);
  const following = useRef(true);
  const frame = useRef<number | undefined>(undefined);
  const lastTop = useRef(0);
  const scroll = () => {
    if (!viewport.current || !jump.current) return;
    jump.current.hidden = following.current;
    if (frame.current !== undefined) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = undefined;
      if (!following.current || !viewport.current || !jump.current) return;
      viewport.current.scrollTo({ top: viewport.current.scrollHeight, behavior: 'auto' });
      lastTop.current = viewport.current.scrollTop;
      jump.current.hidden = true;
    });
  };
  const reset = () => { following.current = true; scroll(); };
  useEffect(() => {
    const view = viewport.current, body = content.current, button = jump.current;
    if (!view || !body || !button) return;
    const onScroll = () => {
      const top = view.scrollTop;
      if (view.scrollHeight - top - view.clientHeight < 8) following.current = true;
      else if (top < lastTop.current - 1) following.current = false;
      lastTop.current = top; button.hidden = following.current;
    };
    const observer = new ResizeObserver(scroll);
    observer.observe(view); observer.observe(body);
    view.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      observer.disconnect(); view.removeEventListener('scroll', onScroll);
      if (frame.current !== undefined) cancelAnimationFrame(frame.current);
    };
  }, []);
  useEffect(reset, [resetKey]);
  return { viewport, content, jump, reset } satisfies {
    viewport: RefObject<HTMLDivElement | null>; content: RefObject<HTMLDivElement | null>;
    jump: RefObject<HTMLButtonElement | null>; reset: () => void;
  };
}
