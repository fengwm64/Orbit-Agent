import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
} from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Globe,
  Plus,
  RotateCw,
  X,
} from 'lucide-react';
import { api, observationImageUrl } from '../app/api';
import type { ObservationReference } from '../app/types';
import {
  extractHostname,
  type BrowserControlRequest,
  type BrowserLiveFrame,
} from './types';

export interface BrowserHeaderState {
  active: boolean;
  url?: string;
  title?: string;
  error?: string;
}

export interface BrowserStageProps {
  conversationId: string;
  controlled: boolean;
  latestObservation?: ObservationReference;
  paused?: boolean;
  onStateChange?: (state: BrowserHeaderState) => void;
}

interface ClickRipple {
  id: number;
  x: number;
  y: number;
}

interface DragSession {
  pointerId: number;
  button: 'left' | 'middle';
  startX: number;
  startY: number;
  startClientX: number;
  startClientY: number;
  lastX: number;
  lastY: number;
  started: boolean;
}

const POLL_INTERVAL_MS = 1200;
const MOVE_THROTTLE_MS = 250;
const DRAG_THRESHOLD_PX = 5;
const DOUBLE_CLICK_MS = 350;
const DOUBLE_CLICK_RADIUS_PX = 6;
const DEFAULT_ASPECT_WIDTH = 1280;
const DEFAULT_ASPECT_HEIGHT = 632;
const VIEWPORT_MIN_INPUT = 100;
const VIEWPORT_MIN_EDGE = 320;
const VIEWPORT_MAX_EDGE = 1280;
const VIEWPORT_MAX_PIXELS = 921_600;
const VIEWPORT_TOLERANCE_PX = 10;
const VIEWPORT_DEBOUNCE_MS = 320;
const VIEWPORT_RETRY_DELAY_MS = 800;
const VIEWPORT_MAX_RETRIES = 2;
const SPECIAL_KEYS = new Set([
  'Enter', 'Backspace', 'Tab', 'Escape', 'Delete',
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
  'Home', 'End', 'PageUp', 'PageDown',
]);

export function computeTargetViewport(availW: number, availH: number): { width: number; height: number } | null {
  if (!Number.isFinite(availW) || !Number.isFinite(availH) || availW < VIEWPORT_MIN_INPUT || availH < VIEWPORT_MIN_INPUT) {
    return null;
  }
  const scale = Math.min(
    Math.max(1, VIEWPORT_MIN_EDGE / Math.min(availW, availH)),
    VIEWPORT_MAX_EDGE / Math.max(availW, availH),
    Math.sqrt(VIEWPORT_MAX_PIXELS / (availW * availH)),
  );
  const round = (edge: number) => Math.max(VIEWPORT_MIN_EDGE, Math.min(VIEWPORT_MAX_EDGE, Math.round(edge * scale)));
  let width = round(availW);
  let height = round(availH);
  if (width * height > VIEWPORT_MAX_PIXELS) {
    if (availW >= availH) width = Math.max(VIEWPORT_MIN_EDGE, Math.floor(VIEWPORT_MAX_PIXELS / height));
    else height = Math.max(VIEWPORT_MIN_EDGE, Math.floor(VIEWPORT_MAX_PIXELS / width));
  }
  return { width, height };
}

export function estimateBrowserViewport(windowWidth: number, windowHeight: number) {
  // Compact layouts place the 46px app navigation above the workspace.
  const height = windowWidth < 1200 ? windowHeight - 46 : windowHeight;
  if (windowWidth < 760) return computeTargetViewport(Math.round(windowWidth), Math.round(height - 170));
  const drawerWidth = windowWidth < 1200 ? 340 : Math.round((windowWidth - 54) * 0.65);
  return computeTargetViewport(drawerWidth - 14, Math.round(height - 134));
}

function normalizeUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

export function BrowserStage({
  conversationId,
  controlled,
  latestObservation,
  paused = false,
  onStateChange,
}: BrowserStageProps) {
  const [frame, setFrame] = useState<BrowserLiveFrame | null>(null);
  const [loading, setLoading] = useState(true);
  const [actionError, setActionError] = useState('');
  const [busyAction, setBusyAction] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [pointerActive, setPointerActive] = useState(false);
  const [resizeRetryTick, setResizeRetryTick] = useState(0);
  const [urlDraft, setUrlDraft] = useState('');
  const [urlFocused, setUrlFocused] = useState(false);
  const [ripple, setRipple] = useState<ClickRipple | null>(null);
  const [areaSize, setAreaSize] = useState<{ width: number; height: number } | null>(null);

  const areaRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const cursorRef = useRef<HTMLDivElement>(null);
  const busyActionRef = useRef(false);
  const resizingRef = useRef(false);
  const resizingCountRef = useRef(0);
  const sessionGenRef = useRef(0);
  const lastSyncedTargetRef = useRef<{ conversationId: string; width: number; height: number } | null>(null);
  const resizeRetryRef = useRef<{ key: string; attempts: number }>({ key: '', attempts: 0 });
  const dragRef = useRef<DragSession | null>(null);
  const dragInFlightRef = useRef(false);
  const dragChainRef = useRef<Promise<void>>(Promise.resolve());
  const pendingDragPointRef = useRef<{ x: number; y: number } | null>(null);
  const lastClickRef = useRef<{ at: number; clientX: number; clientY: number; count: number } | null>(null);
  const rippleId = useRef(0);
  const lastScrollAt = useRef(0);
  const lastMoveAt = useRef(0);
  const mountedRef = useRef(true);

  const latestObsId = latestObservation?.id || latestObservation?.observationId;
  const latestObsRef = useRef(latestObservation);
  latestObsRef.current = latestObservation;
  const frameRef = useRef<BrowserLiveFrame | null>(frame);
  frameRef.current = frame;
  const frameSeqRef = useRef(0);
  const pausedRef = useRef(paused);
  pausedRef.current = paused;

  const fetchFrame = useCallback(async (signal?: AbortSignal) => {
    const seq = ++frameSeqRef.current;
    try {
      const next = await api.getBrowserFrame(conversationId, signal);
      if (!mountedRef.current || signal?.aborted || seq < frameSeqRef.current) return;
      setFrame(next);
      setLoading(false);
      onStateChange?.({
        active: Boolean(next.active),
        url: next.url,
        title: next.title,
        error: undefined,
      });
    } catch (error) {
      if (!mountedRef.current || signal?.aborted || seq < frameSeqRef.current) return;
      setLoading(false);
      const current = frameRef.current;
      onStateChange?.({
        active: Boolean(current?.active),
        url: current?.url ?? latestObsRef.current?.url,
        title: current?.title ?? latestObsRef.current?.title,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }, [conversationId, onStateChange]);

  useEffect(() => {
    mountedRef.current = true;
    sessionGenRef.current += 1;
    frameSeqRef.current += 1;
    lastSyncedTargetRef.current = null;
    resizeRetryRef.current = { key: '', attempts: 0 };
    dragRef.current = null;
    pendingDragPointRef.current = null;
    busyActionRef.current = false;
    setDragging(false);
    setPointerActive(false);
    setFrame(null);
    setLoading(true);
    setActionError('');
    const controller = new AbortController();
    if (!pausedRef.current) void fetchFrame(controller.signal);

    let timer: ReturnType<typeof setInterval> | undefined;
    const startPolling = () => {
      if (timer) clearInterval(timer);
      timer = setInterval(() => {
        if (document.visibilityState === 'visible' && !busyActionRef.current && !resizingRef.current && !pausedRef.current) void fetchFrame();
      }, POLL_INTERVAL_MS);
    };
    startPolling();

    const onVisibility = () => {
      if (document.visibilityState === 'visible' && !busyActionRef.current && !resizingRef.current && !pausedRef.current) void fetchFrame();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      mountedRef.current = false;
      sessionGenRef.current += 1;
      controller.abort();
      if (timer) clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [fetchFrame]);

  const wasPausedRef = useRef(paused);
  const prevObsIdRef = useRef(latestObsId);
  // Refresh immediately when drawer un-collapses or when a new browser observation arrives via SSE.
  useEffect(() => {
    const resumed = wasPausedRef.current && !paused;
    const obsChanged = Boolean(latestObsId) && latestObsId !== prevObsIdRef.current;
    wasPausedRef.current = paused;
    prevObsIdRef.current = latestObsId;
    if (!paused && (resumed || obsChanged)) void fetchFrame();
  }, [paused, latestObsId, fetchFrame]);

  const active = Boolean(frame?.active);
  const currentUrl = (active ? frame?.url : undefined) ?? frame?.url ?? latestObservation?.url ?? '';
  const currentTitle = (active ? frame?.title : undefined) ?? frame?.title ?? latestObservation?.title ?? '';
  const tabs = (active && frame?.tabs?.length ? frame.tabs : undefined) ?? frame?.tabs ?? latestObservation?.tabs ?? [];
  const activeTabId = frame?.tab ?? latestObservation?.tab ?? tabs.find(t => t.active)?.tab;
  const dialog = active ? frame?.dialog : latestObservation?.dialog;

  useEffect(() => {
    if (!urlFocused) setUrlDraft(currentUrl);
  }, [currentUrl, urlFocused]);

  useEffect(() => {
    if (!actionError) return;
    const timer = setTimeout(() => setActionError(''), 3500);
    return () => clearTimeout(timer);
  }, [actionError]);

  const applyControlResult = useCallback((
    result: Awaited<ReturnType<typeof api.controlBrowser>>,
    refreshIfEmpty: boolean,
    generation: number,
  ) => {
    if (!mountedRef.current || generation !== sessionGenRef.current) return;
    if (result.error) {
      const msg = typeof result.error === 'string' ? result.error : result.error.message;
      setActionError(msg || '浏览器操作失败');
    } else {
      setActionError('');
    }
    if (result.frame) {
      frameSeqRef.current += 1;
      setFrame(result.frame);
      onStateChange?.({
        active: Boolean(result.frame.active),
        url: result.frame.url,
        title: result.frame.title,
        error: undefined,
      });
    } else if (refreshIfEmpty) {
      void fetchFrame();
    }
  }, [fetchFrame, onStateChange]);

  const sendControl = useCallback(async (action: BrowserControlRequest) => {
    if (!controlled || !active) return;
    const gen = sessionGenRef.current;
    busyActionRef.current = true;
    setBusyAction(true);
    try {
      const result = await api.controlBrowser(conversationId, action);
      applyControlResult(result, true, gen);
    } catch (error) {
      if (mountedRef.current && gen === sessionGenRef.current) {
        setActionError(error instanceof Error ? error.message : String(error));
      }
    } finally {
      if (gen === sessionGenRef.current) {
        busyActionRef.current = false;
        if (mountedRef.current) setBusyAction(false);
      }
    }
  }, [active, applyControlResult, controlled, conversationId]);

  useEffect(() => {
    if ((!controlled || !active) && (dragRef.current || pointerActive)) {
      dragRef.current = null;
      pendingDragPointRef.current = null;
      busyActionRef.current = false;
      setDragging(false);
      setPointerActive(false);
    }
  }, [active, controlled, pointerActive]);

  const viewportRevisionField = () => {
    const rev = frameRef.current?.viewportRevision;
    return rev !== undefined ? { viewportRevision: rev } : {};
  };

  const flushDragMove = useCallback(() => {
    if (dragInFlightRef.current) return;
    const activeDrag = dragRef.current;
    const nextPoint = pendingDragPointRef.current;
    if (!activeDrag?.started || !nextPoint) return;
    pendingDragPointRef.current = null;
    activeDrag.lastX = nextPoint.x;
    activeDrag.lastY = nextPoint.y;
    const gen = sessionGenRef.current;
    const revField = viewportRevisionField();
    dragInFlightRef.current = true;
    dragChainRef.current = dragChainRef.current
      .then(async () => {
        if (!mountedRef.current || gen !== sessionGenRef.current) return;
        const result = await api.controlBrowser(conversationId, {
          action: 'drag_move', x: nextPoint.x, y: nextPoint.y, ...revField,
        });
        applyControlResult(result, false, gen);
      })
      .catch(error => {
        if (mountedRef.current && gen === sessionGenRef.current) {
          setActionError(error instanceof Error ? error.message : String(error));
        }
      })
      .finally(() => {
        dragInFlightRef.current = false;
        if (gen === sessionGenRef.current && dragRef.current?.started && pendingDragPointRef.current) {
          flushDragMove();
        }
      });
  }, [applyControlResult, conversationId]);

  const aspectWidth = frame?.image?.width ?? latestObservation?.image?.width ?? DEFAULT_ASPECT_WIDTH;
  const aspectHeight = frame?.image?.height ?? latestObservation?.image?.height ?? DEFAULT_ASPECT_HEIGHT;
  const aspectRatio = aspectWidth > 0 && aspectHeight > 0
    ? aspectWidth / aspectHeight
    : DEFAULT_ASPECT_WIDTH / DEFAULT_ASPECT_HEIGHT;

  useEffect(() => {
    const area = areaRef.current;
    if (!area) return;
    const measure = () => {
      const style = getComputedStyle(area);
      const padX = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
      const padY = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
      const availW = Math.max(0, area.clientWidth - padX);
      const availH = Math.max(0, area.clientHeight - padY);
      if (availW <= 0 || availH <= 0) {
        setAreaSize(prev => (prev === null ? prev : null));
        return;
      }
      setAreaSize(prev => (prev && prev.width === availW && prev.height === availH ? prev : { width: availW, height: availH }));
    };
    const observer = new ResizeObserver(measure);
    observer.observe(area);
    measure();
    return () => observer.disconnect();
  }, []);

  const viewportSize = areaSize && areaSize.width > 0 && areaSize.height > 0
    ? (() => {
        const availW = Math.floor(areaSize.width);
        const availH = Math.floor(areaSize.height);
        const width = Math.max(0, Math.min(availW, Math.round(availH * aspectRatio)));
        const height = Math.max(0, Math.min(availH, Math.round(width / aspectRatio)));
        return { width, height };
      })()
    : null;

  const frameImageWidth = frame?.image?.width;
  const frameImageHeight = frame?.image?.height;

  useEffect(() => {
    if (!active) {
      lastSyncedTargetRef.current = null;
      resizeRetryRef.current = { key: '', attempts: 0 };
      return;
    }
    if (paused || dragging || pointerActive || busyAction || !areaSize) return;
    const target = computeTargetViewport(areaSize.width, areaSize.height);
    if (!target) return;

    const targetKey = `${conversationId}:${target.width}x${target.height}`;
    const matchesFrame = frameImageWidth != null
      && frameImageHeight != null
      && Math.abs(frameImageWidth - target.width) <= VIEWPORT_TOLERANCE_PX
      && Math.abs(frameImageHeight - target.height) <= VIEWPORT_TOLERANCE_PX;
    if (matchesFrame) {
      lastSyncedTargetRef.current = { conversationId, width: target.width, height: target.height };
      resizeRetryRef.current = { key: targetKey, attempts: 0 };
      return;
    }

    const lastSynced = lastSyncedTargetRef.current;
    if (
      lastSynced
      && lastSynced.conversationId === conversationId
      && Math.abs(lastSynced.width - target.width) <= VIEWPORT_TOLERANCE_PX
      && Math.abs(lastSynced.height - target.height) <= VIEWPORT_TOLERANCE_PX
    ) {
      return;
    }

    const retryState = resizeRetryRef.current.key === targetKey
      ? resizeRetryRef.current
      : { key: targetKey, attempts: 0 };
    resizeRetryRef.current = retryState;
    if (retryState.attempts >= VIEWPORT_MAX_RETRIES) return;

    const gen = sessionGenRef.current;
    const controller = new AbortController();
    const delayMs = retryState.attempts > 0 ? VIEWPORT_RETRY_DELAY_MS : VIEWPORT_DEBOUNCE_MS;
    const timer = setTimeout(() => {
      void (async () => {
        resizingCountRef.current += 1;
        resizingRef.current = true;
        const seq = ++frameSeqRef.current;
        try {
          const next = await api.resizeBrowserViewport(
            conversationId,
            { width: target.width, height: target.height },
            controller.signal,
          );
          if (!mountedRef.current || controller.signal.aborted || gen !== sessionGenRef.current || seq < frameSeqRef.current) return;
          const verified = Boolean(
            next.active
            && next.image
            && Math.abs(next.image.width - target.width) <= VIEWPORT_TOLERANCE_PX
            && Math.abs(next.image.height - target.height) <= VIEWPORT_TOLERANCE_PX,
          );
          if (!next.active || verified) {
            lastSyncedTargetRef.current = { conversationId, width: target.width, height: target.height };
            resizeRetryRef.current = { key: targetKey, attempts: 0 };
          } else {
            const nextAttempts = retryState.attempts + 1;
            resizeRetryRef.current = { key: targetKey, attempts: nextAttempts };
            if (nextAttempts < VIEWPORT_MAX_RETRIES) {
              setResizeRetryTick(value => value + 1);
            } else {
              lastSyncedTargetRef.current = { conversationId, width: target.width, height: target.height };
            }
          }
          setFrame(next);
          setLoading(false);
          onStateChange?.({
            active: Boolean(next.active),
            url: next.url,
            title: next.title,
            error: undefined,
          });
        } catch (error) {
          if (!mountedRef.current || controller.signal.aborted || gen !== sessionGenRef.current) return;
          const nextAttempts = retryState.attempts + 1;
          resizeRetryRef.current = { key: targetKey, attempts: nextAttempts };
          if (nextAttempts < VIEWPORT_MAX_RETRIES) {
            setResizeRetryTick(value => value + 1);
          } else {
            lastSyncedTargetRef.current = { conversationId, width: target.width, height: target.height };
            setActionError(error instanceof Error ? error.message : '浏览器尺寸调整失败');
          }
        } finally {
          resizingCountRef.current = Math.max(0, resizingCountRef.current - 1);
          resizingRef.current = resizingCountRef.current > 0;
        }
      })();
    }, delayMs);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [active, paused, dragging, pointerActive, busyAction, areaSize, frameImageWidth, frameImageHeight, conversationId, onStateChange, resizeRetryTick]);

  const normalizedPoint = (event: ReactMouseEvent | ReactPointerEvent | ReactWheelEvent) => {
    const target = imgRef.current;
    if (!target) return null;
    const rect = target.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const x = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
    const y = Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height));
    return { x, y };
  };

  const positionCursor = (point: { x: number; y: number }) => {
    if (!cursorRef.current) return;
    cursorRef.current.style.left = `${point.x * 100}%`;
    cursorRef.current.style.top = `${point.y * 100}%`;
    cursorRef.current.style.opacity = '1';
  };

  const onViewportPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!controlled || !active || resizingRef.current) return;
    if (event.button !== 0 && event.button !== 1) return;
    if (event.button === 1) event.preventDefault();
    viewportRef.current?.focus();
    const point = normalizedPoint(event);
    if (!point) return;
    positionCursor(point);
    event.currentTarget.setPointerCapture?.(event.pointerId);
    pendingDragPointRef.current = null;
    setPointerActive(true);
    dragRef.current = {
      pointerId: event.pointerId,
      button: event.button === 1 ? 'middle' : 'left',
      startX: point.x,
      startY: point.y,
      startClientX: event.clientX,
      startClientY: event.clientY,
      lastX: point.x,
      lastY: point.y,
      started: false,
    };
  };

  const onViewportPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!controlled || !active) return;
    const point = normalizedPoint(event);
    if (!point) return;
    positionCursor(point);
    const drag = dragRef.current;
    if (drag && drag.pointerId === event.pointerId) {
      if (drag.button === 'left') {
        if (!drag.started) {
          const distance = Math.hypot(event.clientX - drag.startClientX, event.clientY - drag.startClientY);
          if (distance >= DRAG_THRESHOLD_PX) {
            drag.started = true;
            drag.lastX = point.x;
            drag.lastY = point.y;
            busyActionRef.current = true;
            setDragging(true);
            dragInFlightRef.current = true;
            const { startX, startY, button } = drag;
            const gen = sessionGenRef.current;
            const revField = viewportRevisionField();
            dragChainRef.current = dragChainRef.current
              .then(async () => {
                if (!mountedRef.current || gen !== sessionGenRef.current) return;
                const result = await api.controlBrowser(conversationId, {
                  action: 'drag_start',
                  x: startX,
                  y: startY,
                  toX: point.x,
                  toY: point.y,
                  button,
                  ...revField,
                });
                applyControlResult(result, false, gen);
              })
              .catch(error => {
                if (mountedRef.current && gen === sessionGenRef.current) {
                  setActionError(error instanceof Error ? error.message : String(error));
                }
              })
              .finally(() => {
                dragInFlightRef.current = false;
                if (gen === sessionGenRef.current && dragRef.current?.started && pendingDragPointRef.current) {
                  flushDragMove();
                }
              });
          }
        } else {
          pendingDragPointRef.current = point;
          flushDragMove();
        }
      }
      return;
    }
    const now = Date.now();
    if (!busyActionRef.current && !resizingRef.current && now - lastMoveAt.current >= MOVE_THROTTLE_MS) {
      lastMoveAt.current = now;
      void api.controlBrowser(conversationId, {
        action: 'move', x: point.x, y: point.y, ...viewportRevisionField(),
      }).catch(() => {});
    }
  };

  const finishPointerInteraction = (event: ReactPointerEvent<HTMLDivElement>, cancelled: boolean) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    pendingDragPointRef.current = null;
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    const point = normalizedPoint(event) ?? { x: drag.lastX, y: drag.lastY };
    if (drag.started) {
      setDragging(false);
      busyActionRef.current = true;
      setBusyAction(true);
      const gen = sessionGenRef.current;
      const revField = viewportRevisionField();
      dragChainRef.current = dragChainRef.current
        .then(async () => {
          if (!mountedRef.current || gen !== sessionGenRef.current) return;
          const result = await api.controlBrowser(conversationId, {
            action: 'drag_end',
            x: point.x,
            y: point.y,
            button: drag.button,
            ...revField,
          });
          applyControlResult(result, true, gen);
        })
        .catch(error => {
          if (mountedRef.current && gen === sessionGenRef.current) {
            setActionError(error instanceof Error ? error.message : String(error));
          }
        })
        .finally(() => {
          if (gen === sessionGenRef.current) {
            busyActionRef.current = false;
            if (mountedRef.current) {
              setBusyAction(false);
              setPointerActive(false);
            }
          }
        });
      return;
    }
    setPointerActive(false);
    if (cancelled || !controlled || !active || resizingRef.current) return;
    const now = Date.now();
    const prev = lastClickRef.current;
    const isMulti = drag.button === 'left'
      && prev
      && now - prev.at <= DOUBLE_CLICK_MS
      && Math.hypot(event.clientX - prev.clientX, event.clientY - prev.clientY) <= DOUBLE_CLICK_RADIUS_PX;
    const clickCount = isMulti ? Math.min(3, prev.count + 1) : 1;
    lastClickRef.current = drag.button === 'left'
      ? { at: now, clientX: event.clientX, clientY: event.clientY, count: clickCount }
      : null;
    triggerRipple(point.x, point.y);
    void sendControl({
      action: 'click', x: point.x, y: point.y, button: drag.button, clickCount, ...viewportRevisionField(),
    });
  };

  const onViewportPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    finishPointerInteraction(event, false);
  };

  const onViewportPointerCancel = (event: ReactPointerEvent<HTMLDivElement>) => {
    finishPointerInteraction(event, true);
  };

  const onViewportPointerLeave = () => {
    if (!dragRef.current && cursorRef.current) {
      cursorRef.current.style.opacity = '0';
    }
  };

  const triggerRipple = (x: number, y: number) => {
    const id = ++rippleId.current;
    setRipple({ id, x, y });
    setTimeout(() => {
      setRipple(current => (current?.id === id ? null : current));
    }, 520);
  };

  const onViewportContextMenu = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (!controlled || !active || resizingRef.current) return;
    event.preventDefault();
    viewportRef.current?.focus();
    const point = normalizedPoint(event);
    if (!point) return;
    triggerRipple(point.x, point.y);
    void sendControl({ action: 'click', x: point.x, y: point.y, button: 'right', clickCount: 1, ...viewportRevisionField() });
  };

  const onViewportWheel = (event: ReactWheelEvent<HTMLDivElement>) => {
    if (!controlled || !active || resizingRef.current) return;
    const now = Date.now();
    if (now - lastScrollAt.current < 120) return;
    lastScrollAt.current = now;
    const point = normalizedPoint(event) ?? { x: 0.5, y: 0.5 };
    void sendControl({
      action: 'scroll',
      x: point.x,
      y: point.y,
      deltaX: Math.round(event.deltaX),
      deltaY: Math.round(event.deltaY),
      ...viewportRevisionField(),
    });
  };

  const onViewportKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!controlled || !active) return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (SPECIAL_KEYS.has(event.key)) {
      event.preventDefault();
      void sendControl({ action: 'press', key: event.key });
      return;
    }
    if (event.key.length === 1) {
      event.preventDefault();
      void sendControl({ action: 'type', text: event.key });
    }
  };

  const onNavigateSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!controlled || !active) return;
    const targetUrl = normalizeUrl(urlDraft);
    if (!targetUrl) return;
    setUrlFocused(false);
    void sendControl({ action: 'navigate', url: targetUrl });
  };

  const liveImageSrc = frame?.screenshot?.data
    ? `data:${frame.screenshot.mimeType || 'image/png'};base64,${frame.screenshot.data}`
    : frame?.latestObservationId
      ? observationImageUrl(conversationId, frame.latestObservationId)
      : undefined;
  const fallbackObsId = frame?.latestObservationId ?? latestObsId;
  const fallbackImageSrc = fallbackObsId ? observationImageUrl(conversationId, fallbackObsId) : undefined;
  const imageSrc = active ? (liveImageSrc ?? fallbackImageSrc) : fallbackImageSrc;
  const isHistoricalSnapshot = !active && Boolean(fallbackImageSrc);

  return (
    <div className={`browser-stage${controlled ? ' is-controlled' : ' is-observing'}`}>
      {/* Tab strip */}
      <div className="browser-tabbar" role="tablist" aria-label="浏览器标签页">
        <div className="browser-tabs-scroll">
          {tabs.length > 0 ? (
            tabs.map(tab => {
              const isCurrent = tab.active || tab.tab === activeTabId;
              const label = tab.title || extractHostname(tab.url) || '新标签页';
              return (
                <div
                  key={tab.tab}
                  className={`browser-tab${isCurrent ? ' active' : ''}`}
                  role="tab"
                  aria-selected={isCurrent}
                >
                  <button
                    type="button"
                    className="browser-tab-select"
                    disabled={!controlled || !active}
                    onClick={() => void sendControl({ action: 'tab_switch', tab: tab.tab })}
                    title={tab.url ? `${label}\n${tab.url}` : label}
                  >
                    <Globe size={11} className="browser-tab-icon" />
                    <span className="browser-tab-label">{label}</span>
                  </button>
                  {controlled && active && tabs.length > 1 && (
                    <button
                      type="button"
                      className="browser-tab-close"
                      aria-label={`关闭标签页 ${label}`}
                      onClick={() => void sendControl({ action: 'tab_close', tab: tab.tab })}
                    >
                      <X size={10} />
                    </button>
                  )}
                </div>
              );
            })
          ) : (
            <div className="browser-tab active" role="tab" aria-selected>
              <span className="browser-tab-select">
                <Globe size={11} className="browser-tab-icon" />
                <span className="browser-tab-label">{currentTitle || extractHostname(currentUrl) || '浏览器'}</span>
              </span>
            </div>
          )}
        </div>
        {controlled && active && (
          <button
            type="button"
            className="browser-tab-new"
            aria-label="新建标签页"
            title="新建标签页"
            onClick={() => void sendControl({ action: 'tab_new' })}
          >
            <Plus size={13} />
          </button>
        )}
      </div>

      {/* Address & navigation bar */}
      <div className="browser-navbar">
        <div className="browser-nav-buttons">
          <button
            type="button"
            className="browser-nav-btn"
            aria-label="后退"
            title="后退"
            disabled={!controlled || !active || busyAction}
            onClick={() => void sendControl({ action: 'back' })}
          >
            <ArrowLeft size={13} />
          </button>
          <button
            type="button"
            className="browser-nav-btn"
            aria-label="前进"
            title="前进"
            disabled={!controlled || !active || busyAction}
            onClick={() => void sendControl({ action: 'forward' })}
          >
            <ArrowRight size={13} />
          </button>
          <button
            type="button"
            className="browser-nav-btn"
            aria-label="刷新"
            title="刷新"
            disabled={!controlled || !active || busyAction}
            onClick={() => void sendControl({ action: 'reload' })}
          >
            <RotateCw size={12} className={busyAction ? 'spinning' : ''} />
          </button>
        </div>
        <form className="browser-url-form" onSubmit={onNavigateSubmit}>
          <input
            type="text"
            className="browser-url-input"
            aria-label="网页地址栏"
            value={urlDraft}
            readOnly={!controlled || !active}
            placeholder={active ? '输入网址并回车访问…' : '暂无活动页面'}
            onFocus={() => setUrlFocused(true)}
            onBlur={() => setUrlFocused(false)}
            onChange={event => setUrlDraft(event.target.value)}
          />
        </form>
      </div>

      {/* Pending JS Dialog banner */}
      {dialog && (
        <div className="browser-dialog-banner" role="alert">
          <AlertTriangle size={14} className="browser-dialog-icon" />
          <div className="browser-dialog-text">
            <strong>{dialog.type ? `页面弹窗（${dialog.type}）` : '页面弹窗'}</strong>
            {dialog.message && <span>{dialog.message}</span>}
          </div>
          {controlled && active ? (
            <div className="browser-dialog-actions">
              <button
                type="button"
                className="browser-dialog-btn primary"
                onClick={() => void sendControl({ action: 'dialog', dialog: dialog.id, decision: 'accept' })}
              >
                确定
              </button>
              <button
                type="button"
                className="browser-dialog-btn"
                onClick={() => void sendControl({ action: 'dialog', dialog: dialog.id, decision: 'dismiss' })}
              >
                取消
              </button>
            </div>
          ) : (
            <span className="browser-dialog-readonly">观察模式</span>
          )}
        </div>
      )}

      {/* Viewport */}
      <div className="browser-viewport-area" ref={areaRef}>
        {isHistoricalSnapshot && (
          <span className="browser-status-badge historical">会话已结束 · 历史快照</span>
        )}
        {!isHistoricalSnapshot && active && !controlled && (
          <span className="browser-status-badge observing">观察模式</span>
        )}
        {actionError && <div className="control-error" role="status">{actionError}</div>}

        {imageSrc ? (
          <div
            ref={viewportRef}
            className={`browser-viewport-frame${controlled && active ? ' interactive' : ''}${dragging ? ' dragging' : ''}`}
            style={viewportSize ? { width: viewportSize.width, height: viewportSize.height } : undefined}
            tabIndex={controlled && active ? 0 : -1}
            role={controlled && active ? 'application' : 'img'}
            title={controlled && active ? undefined : '观察模式（只读）：点击「接管控制」后可操作页面'}
            aria-label={controlled && active ? '可交互浏览器画面，点击、拖动或输入以控制页面' : '浏览器只读预览画面'}
            onPointerDown={onViewportPointerDown}
            onPointerMove={onViewportPointerMove}
            onPointerUp={onViewportPointerUp}
            onPointerCancel={onViewportPointerCancel}
            onPointerLeave={onViewportPointerLeave}
            onContextMenu={onViewportContextMenu}
            onWheel={onViewportWheel}
            onKeyDown={onViewportKeyDown}
          >
            <img
              ref={imgRef}
              src={imageSrc}
              alt={currentTitle ? `浏览器画面：${currentTitle}` : '浏览器画面'}
              draggable={false}
            />
            {controlled && active && (
              <div ref={cursorRef} className={`browser-remote-cursor${dragging ? ' dragging' : ''}`} aria-hidden="true" />
            )}
            {ripple && (
              <span
                key={ripple.id}
                className="browser-click-ripple"
                style={{ left: `${ripple.x * 100}%`, top: `${ripple.y * 100}%` }}
                aria-hidden="true"
              />
            )}
          </div>
        ) : loading ? (
          <div className="browser-empty">
            <span className="loading-spinner" />
            <h3>正在连接浏览器</h3>
            <p>正在获取当前会话的浏览器画面…</p>
          </div>
        ) : (
          <div className="browser-empty">
            <Globe size={34} strokeWidth={1.3} />
            <h3>浏览器会话未启动</h3>
            <p>当 Orbit 在本会话中浏览网页时，这里会实时显示页面并支持随时接管控制。</p>
          </div>
        )}
      </div>
    </div>
  );
}
