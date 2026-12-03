import { useLayoutEffect, useRef, useState } from 'react';

/** Keep the last open view through its CSS exit. With reduced motion there is no animation to await. */
export function useExitPresence<T>(value: T | undefined) {
  const ref = useRef<HTMLDivElement>(null);
  const previous = useRef(value);
  const open = value !== undefined;
  const [mounted, setMounted] = useState(open);
  useLayoutEffect(() => {
    if (value !== undefined) previous.current = value;
  }, [value]);
  useLayoutEffect(() => {
    if (open) { setMounted(true); return; }
    const unmount = () => { previous.current = undefined; setMounted(false); };
    const animations = ref.current?.getAnimations?.();
    if (!animations?.length) { unmount(); return; }
    let cancelled = false;
    void Promise.allSettled(animations.map(animation => animation.finished)).then(() => {
      if (!cancelled) unmount();
    });
    return () => { cancelled = true; };
  }, [open]);
  return { ref, visible: value ?? (mounted ? previous.current : undefined) };
}
