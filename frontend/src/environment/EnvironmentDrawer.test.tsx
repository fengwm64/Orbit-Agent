import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { api } from '../app/api';
import { BrowserStage, computeTargetViewport, estimateBrowserViewport } from './BrowserStage';
import { EnvironmentDrawer } from './EnvironmentDrawer';
import { TakeoverBanner } from './TakeoverBanner';
import type { EnvironmentControlSnapshot } from './types';

afterEach(() => {
  vi.restoreAllMocks();
});

const observingControl: EnvironmentControlSnapshot = {
  browser: { environment: 'browser', owner: 'agent', pausedAgent: false },
  phone: { environment: 'phone', owner: 'agent', pausedAgent: false },
};

const userBrowserControl: EnvironmentControlSnapshot = {
  browser: { environment: 'browser', owner: 'user', acquiredAt: '2026-12-02T10:00:00Z', pausedAgent: true },
  phone: { environment: 'phone', owner: 'agent', pausedAgent: false },
};

describe('EnvironmentDrawer 与 BrowserStage', () => {
  it('观察模式下地址栏只读、导航禁用，点击控制浏览器申请接管', async () => {
    vi.spyOn(api, 'getBrowserFrame').mockResolvedValue({
      active: true,
      url: 'https://example.com',
      title: 'Example Domain',
      tab: 't1',
      tabs: [{ tab: 't1', url: 'https://example.com', title: 'Example Domain', active: true }],
      screenshot: { mimeType: 'image/png', data: 'iVBORw0KGgo=' },
    });
    const onAcquire = vi.fn().mockResolvedValue(undefined);

    render(
      <EnvironmentDrawer
        conversationId="c1"
        activeEnv="browser"
        availableEnvs={['browser', 'phone']}
        onActiveEnvChange={vi.fn()}
        control={observingControl}
        onAcquireControl={onAcquire}
        onReleaseControl={vi.fn()}
        onCollapse={vi.fn()}
      />,
    );

    const acquireBtn = await waitFor(() => {
      const btn = screen.getByRole('button', { name: '控制浏览器' });
      expect(btn).not.toBeDisabled();
      return btn;
    });

    expect(screen.getByLabelText('网页地址栏')).toHaveAttribute('readonly');
    expect(screen.getByRole('button', { name: '后退' })).toBeDisabled();

    fireEvent.click(acquireBtn);
    expect(onAcquire).toHaveBeenCalledWith('browser');
  });

  it('控制模式下展示完成按钮、支持地址栏导航与弹窗应答，并渲染 JPEG 画面、本地光标与节流 move 控制', async () => {
    vi.spyOn(api, 'getBrowserFrame').mockResolvedValue({
      active: true,
      url: 'https://example.com',
      title: 'Example Domain',
      tab: 't1',
      tabs: [{ tab: 't1', url: 'https://example.com', title: 'Example Domain', active: true }],
      dialog: { id: 'd-1', type: 'confirm', message: '确认提交表单？' },
      screenshot: { mimeType: 'image/jpeg', data: '/9j/4AAQSkZJRg==' },
      image: { width: 1280, height: 632 },
    });
    const controlSpy = vi.spyOn(api, 'controlBrowser').mockResolvedValue({ ok: true });
    const onRelease = vi.fn().mockResolvedValue(undefined);

    render(
      <EnvironmentDrawer
        conversationId="c1"
        activeEnv="browser"
        availableEnvs={['browser']}
        onActiveEnvChange={vi.fn()}
        control={userBrowserControl}
        onAcquireControl={vi.fn()}
        onReleaseControl={onRelease}
        onCollapse={vi.fn()}
      />,
    );

    await waitFor(() => expect(screen.getByText('确认提交表单？')).toBeInTheDocument());
    expect(screen.getByText('正在控制 · Agent 已暂停')).toBeInTheDocument();
    // 仅单一可用环境时隐藏环境切换分段控件
    expect(screen.queryByRole('tablist', { name: '切换环境' })).toBeNull();

    // JPEG Data URL 渲染
    const img = screen.getByAltText('浏览器画面：Example Domain') as HTMLImageElement;
    expect(img).toHaveAttribute('src', 'data:image/jpeg;base64,/9j/4AAQSkZJRg==');

    // 本地远程光标与 move 节流
    vi.spyOn(img, 'getBoundingClientRect').mockReturnValue({
      left: 0, top: 0, width: 1000, height: 500, right: 1000, bottom: 500, x: 0, y: 0, toJSON: () => ({}),
    });
    const frame = document.querySelector('.browser-viewport-frame')!;
    const cursor = document.querySelector('.browser-remote-cursor') as HTMLDivElement;
    expect(cursor).not.toBeNull();

    fireEvent.pointerMove(frame, { clientX: 250, clientY: 125 });
    expect(cursor.style.left).toBe('25%');
    expect(cursor.style.top).toBe('25%');
    expect(cursor.style.opacity).toBe('1');
    expect(controlSpy).toHaveBeenCalledWith('c1', { action: 'move', x: 0.25, y: 0.25 });

    // 紧接着第二次移动应被 250ms 节流跳过网络请求，但光标立即跟随
    fireEvent.pointerMove(frame, { clientX: 500, clientY: 250 });
    expect(cursor.style.left).toBe('50%');
    expect(cursor.style.top).toBe('50%');
    expect(controlSpy).toHaveBeenCalledTimes(1);

    fireEvent.pointerLeave(frame);
    expect(cursor.style.opacity).toBe('0');

    // 短按释放（位移 < 5px）识别为左键点击，并自动切换到响应返回的新标签页
    controlSpy.mockClear();
    controlSpy.mockResolvedValueOnce({
      ok: true,
      frame: {
        active: true,
        url: 'https://captcha.example/',
        title: '安全验证',
        tab: 't2',
        tabs: [
          { tab: 't1', url: 'https://example.com', title: 'Example Domain' },
          { tab: 't2', url: 'https://captcha.example/', title: '安全验证' },
        ],
        dialog: { id: 'd-1', type: 'confirm', message: '确认提交表单？' },
        screenshot: { mimeType: 'image/jpeg', data: '/9j/4AAQSkZJRg==' },
        image: { width: 1280, height: 632 },
      },
    });
    fireEvent.pointerDown(frame, { pointerId: 1, button: 0, clientX: 200, clientY: 100 });
    fireEvent.pointerUp(frame, { pointerId: 1, button: 0, clientX: 201, clientY: 100 });
    await waitFor(() => expect(controlSpy).toHaveBeenCalledWith('c1', {
      action: 'click', x: 0.201, y: 0.2, button: 'left', clickCount: 1,
    }));
    await waitFor(() => {
      const tab2 = screen.getByRole('button', { name: '安全验证' }).closest('.browser-tab');
      expect(tab2).toHaveClass('active');
    });

    // 按住拖动（位移 >= 5px）依次下发 drag_start -> drag_move -> drag_end
    controlSpy.mockClear();
    controlSpy.mockResolvedValue({ ok: true });
    fireEvent.pointerDown(frame, { pointerId: 2, button: 0, clientX: 100, clientY: 250 });
    fireEvent.pointerMove(frame, { pointerId: 2, button: 0, clientX: 140, clientY: 250 });
    await waitFor(() => expect(controlSpy).toHaveBeenCalledWith('c1', {
      action: 'drag_start', x: 0.1, y: 0.5, toX: 0.14, toY: 0.5, button: 'left',
    }));
    fireEvent.pointerMove(frame, { pointerId: 2, button: 0, clientX: 300, clientY: 250 });
    await waitFor(() => expect(controlSpy).toHaveBeenCalledWith('c1', {
      action: 'drag_move', x: 0.3, y: 0.5,
    }));
    fireEvent.pointerUp(frame, { pointerId: 2, button: 0, clientX: 450, clientY: 250 });
    await waitFor(() => expect(controlSpy).toHaveBeenCalledWith('c1', {
      action: 'drag_end', x: 0.45, y: 0.5, button: 'left',
    }));

    // 应答弹窗
    fireEvent.click(screen.getByRole('button', { name: '确定' }));
    await waitFor(() => expect(controlSpy).toHaveBeenCalledWith('c1', { action: 'dialog', dialog: 'd-1', decision: 'accept' }));

    // 地址栏导航
    const urlInput = screen.getByLabelText('网页地址栏');
    expect(urlInput).not.toHaveAttribute('readonly');
    fireEvent.change(urlInput, { target: { value: 'openai.com' } });
    fireEvent.submit(urlInput.closest('form')!);
    await waitFor(() => expect(controlSpy).toHaveBeenCalledWith('c1', { action: 'navigate', url: 'https://openai.com' }));

    // 完成交还
    fireEvent.click(screen.getByRole('button', { name: '完成' }));
    expect(onRelease).toHaveBeenCalledWith('browser');
  });

  it('浏览器会话结束时回退历史截图并禁用控制浏览器按钮', async () => {
    vi.spyOn(api, 'getBrowserFrame').mockResolvedValue({ active: false });

    render(
      <EnvironmentDrawer
        conversationId="c1"
        activeEnv="browser"
        availableEnvs={['browser']}
        onActiveEnvChange={vi.fn()}
        control={observingControl}
        onAcquireControl={vi.fn()}
        onReleaseControl={vi.fn()}
        latestBrowserObservation={{
          id: 'obs-last',
          observationId: 'obs-last',
          capturedAt: '2026-12-02T10:00:00Z',
          kind: 'browser',
          url: 'https://example.com',
          title: '历史页面',
        }}
        onCollapse={vi.fn()}
      />,
    );

    await waitFor(() => expect(screen.getByText('会话已结束 · 历史快照')).toBeInTheDocument());
    expect(screen.getByRole('button', { name: '控制浏览器' })).toBeDisabled();
    expect(screen.getByRole('img', { name: /浏览器画面/ })).toHaveAttribute(
      'src',
      '/api/conversations/c1/observations/obs-last/image',
    );
  });

  it('手机模式将设备选择器置于 env-drawer-header 且不渲染 device-tabs 或观察结果标签', async () => {
    vi.spyOn(api, 'phoneDevices').mockResolvedValue({
      active: 'emu-1',
      devices: [
        { serial: 'emu-1', model: 'Pixel 7', orbit: true, active: true },
        { serial: 'vivo-2', model: 'V2445A', orbit: true, active: false },
      ],
    });
    const setDeviceSpy = vi.spyOn(api, 'setPhoneDevice').mockResolvedValue({ ok: true });

    render(
      <EnvironmentDrawer
        conversationId="c1"
        activeEnv="phone"
        availableEnvs={['phone']}
        onActiveEnvChange={vi.fn()}
        control={observingControl}
        onAcquireControl={vi.fn()}
        onReleaseControl={vi.fn()}
        onCollapse={vi.fn()}
      />,
    );

    const select = await waitFor(() => screen.getByLabelText('选择控制的手机设备'));
    expect(select.closest('.env-drawer-header')).not.toBeNull();
    expect(document.querySelector('.device-tabs')).toBeNull();
    expect(screen.queryByText('观察结果')).toBeNull();
    expect(screen.queryByRole('tablist', { name: '切换环境' })).toBeNull();

    fireEvent.change(select, { target: { value: 'vivo-2' } });
    await waitFor(() => expect(setDeviceSpy).toHaveBeenCalledWith('vivo-2'));
  });
});

describe('TakeoverBanner', () => {
  it('抽屉折叠且用户持有控制权时显示安全提醒条并支持打开预览与交还', () => {
    const onOpenPreview = vi.fn();
    const onRelease = vi.fn();
    render(
      <TakeoverBanner
        control={userBrowserControl}
        drawerCollapsed
        activeEnv="browser"
        onOpenPreview={onOpenPreview}
        onRelease={onRelease}
      />,
    );

    expect(screen.getByText('你正在控制浏览器（Agent 已暂停）')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '打开预览' }));
    expect(onOpenPreview).toHaveBeenCalledWith('browser');

    fireEvent.click(screen.getByRole('button', { name: '完成交还' }));
    expect(onRelease).toHaveBeenCalledWith('browser');
  });
});

it.each([
  [759, 800, 759, 584],
  [760, 800, 326, 620],
  [1199, 800, 326, 620],
  [1200, 800, 731, 666],
  [3840, 2160, 2447, 2026],
])('prepares the open browser viewport for %i × %i', (w, h, contentW, contentH) => {
  expect(estimateBrowserViewport(w, h)).toEqual(computeTargetViewport(contentW, contentH));
});

describe('computeTargetViewport', () => {
  it('按 720P 预算与宽高比计算桌面竖屏抽屉、宽抽屉、4K、移动端与过小容器的目标视口', () => {
    // 桌面竖屏抽屉
    expect(computeTargetViewport(520, 800)).toEqual({ width: 520, height: 800 });

    // 宽抽屉超出 MAX_EDGE / MAX_PIXELS 时按比例缩小并满足像素预算
    const wide = computeTargetViewport(1400, 900);
    expect(wide).not.toBeNull();
    expect(wide!.width).toBeLessThanOrEqual(1280);
    expect(wide!.height).toBeLessThanOrEqual(1280);
    expect(wide!.width * wide!.height).toBeLessThanOrEqual(921_600);
    expect(Math.abs(wide!.width / wide!.height - 1400 / 900)).toBeLessThan(0.02);

    // 4K 16:9 缩放至 1280×720
    expect(computeTargetViewport(3840, 2160)).toEqual({ width: 1280, height: 720 });

    // 移动端 390×700
    expect(computeTargetViewport(390, 700)).toEqual({ width: 390, height: 700 });

    // 短边低于 MIN_EDGE (320) 时按比例放大至 320
    expect(computeTargetViewport(200, 400)).toEqual({ width: 320, height: 640 });

    // 极端窄高比与后端 clampBrowserViewport 完全一致（267×1200 -> 320×1280，>4096 超宽屏也可安全规范化）
    expect(computeTargetViewport(267, 1200)).toEqual({ width: 320, height: 1280 });
    expect(computeTargetViewport(5120, 1440)).toEqual({ width: 1280, height: 360 });

    // 过小容器 (< 100px) 返回 null
    expect(computeTargetViewport(99, 500)).toBeNull();
    expect(computeTargetViewport(500, 80)).toBeNull();
    expect(computeTargetViewport(0, 0)).toBeNull();
  });
});

describe('BrowserStage 自适应视口同步', () => {
  it('观察模式下按容器尺寸防抖同步远端视口，填满宽高，且容差内不重复请求', async () => {
    let resizeCallback: ResizeObserverCallback | null = null;
    class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeCallback = cb;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal('ResizeObserver', MockResizeObserver);

    try {
      vi.spyOn(api, 'getBrowserFrame').mockResolvedValue({
        active: true,
        url: 'https://example.com',
        title: 'Example Domain',
        tab: 't1',
        tabs: [{ tab: 't1', url: 'https://example.com', title: 'Example Domain', active: true }],
        screenshot: { mimeType: 'image/png', data: 'iVBORw0KGgo=' },
        image: { width: 1280, height: 632 },
      });

      const resizeSpy = vi.spyOn(api, 'resizeBrowserViewport').mockImplementation(async (_id, vp) => ({
        active: true,
        url: 'https://example.com',
        title: 'Example Domain',
        tab: 't1',
        tabs: [{ tab: 't1', url: 'https://example.com', title: 'Example Domain', active: true }],
        screenshot: { mimeType: 'image/png', data: 'iVBORw0KGgo=' },
        image: { width: vp.width, height: vp.height },
      }));

      const { container } = render(
        <BrowserStage conversationId="c1" controlled={false} />,
      );

      await waitFor(() => expect(container.querySelector('.browser-viewport-frame')).not.toBeNull());

      const area = container.querySelector('.browser-viewport-area') as HTMLDivElement;
      let mockW = 520;
      let mockH = 800;
      Object.defineProperty(area, 'clientWidth', { configurable: true, get: () => mockW });
      Object.defineProperty(area, 'clientHeight', { configurable: true, get: () => mockH });

      // 触发桌面竖屏抽屉 520×800 尺寸变化
      act(() => {
        resizeCallback?.([], {} as ResizeObserver);
      });

      await waitFor(() => {
        expect(resizeSpy).toHaveBeenCalledTimes(1);
        expect(resizeSpy).toHaveBeenCalledWith('c1', { width: 520, height: 800 }, expect.any(AbortSignal));
      });

      await waitFor(() => {
        const frameEl = container.querySelector('.browser-viewport-frame') as HTMLDivElement;
        expect(frameEl.style.width).toBe('520px');
        expect(frameEl.style.height).toBe('800px');
      });

      // 在容差内（<= 10px）微调容器，不应再次触发 resize 请求
      mockW = 525;
      mockH = 795;
      act(() => {
        resizeCallback?.([], {} as ResizeObserver);
      });
      await new Promise(resolve => setTimeout(resolve, 350));
      expect(resizeSpy).toHaveBeenCalledTimes(1);

      // 切换为移动端尺寸 390×700，超出容差，应重新同步并填满 390×700
      mockW = 390;
      mockH = 700;
      act(() => {
        resizeCallback?.([], {} as ResizeObserver);
      });

      await waitFor(() => {
        expect(resizeSpy).toHaveBeenCalledTimes(2);
        expect(resizeSpy).toHaveBeenLastCalledWith('c1', { width: 390, height: 700 }, expect.any(AbortSignal));
      });

      await waitFor(() => {
        const frameEl = container.querySelector('.browser-viewport-frame') as HTMLDivElement;
        expect(frameEl.style.width).toBe('390px');
        expect(frameEl.style.height).toBe('700px');
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
