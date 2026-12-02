import { Type, type Static } from 'typebox';
import { Value } from 'typebox/value';
import type { SteelViewport } from './steel-client.js';

const strict = { additionalProperties: false };
const edge = Type.Integer({ minimum: 100, maximum: 4096 });
const viewportRequest = Type.Object({ width: edge, height: edge }, strict);
export function isBrowserViewportRequest(value: unknown): value is SteelViewport {
  return Value.Check(viewportRequest, value);
}

export function clampBrowserViewport(width: number, height: number): SteelViewport {
  const minEdge = 320, maxEdge = 1280, maxPixels = 921600;
  const scale = Math.min(Math.max(1, minEdge / Math.min(width, height)),
    maxEdge / Math.max(width, height), Math.sqrt(maxPixels / (width * height)));
  const round = (edge: number) => Math.max(minEdge, Math.min(maxEdge, Math.round(edge * scale)));
  const viewport = { width: round(width), height: round(height) };
  if (viewport.width * viewport.height > maxPixels) {
    if (width >= height) viewport.width = Math.max(minEdge, Math.floor(maxPixels / viewport.height));
    else viewport.height = Math.max(minEdge, Math.floor(maxPixels / viewport.width));
  }
  return viewport;
}

const coordinate = Type.Number({ minimum: 0, maximum: 1 });
const viewportRevision = Type.Optional(Type.Integer({ minimum: 0 }));
const button = Type.Union([Type.Literal('left'), Type.Literal('middle'), Type.Literal('right')]);
const nonEmpty = Type.String({ minLength: 1 });
const tab = Type.String({ pattern: '^t[0-9]+$' });
const url = Type.String({ pattern: '^https?://' });

const requestSchema = Type.Union([
  Type.Object({ action: Type.Literal('move'), x: coordinate, y: coordinate, viewportRevision }, strict),
  Type.Object({ action: Type.Literal('click'), x: coordinate, y: coordinate,
    button: Type.Optional(button),
    clickCount: Type.Optional(Type.Integer({ minimum: 1, maximum: 3 })), viewportRevision }, strict),
  Type.Object({ action: Type.Literal('drag_start'), x: coordinate, y: coordinate,
    toX: coordinate, toY: coordinate, button: Type.Optional(button), viewportRevision }, strict),
  Type.Object({ action: Type.Literal('drag_move'), x: coordinate, y: coordinate, viewportRevision }, strict),
  Type.Object({ action: Type.Literal('drag_end'), x: coordinate, y: coordinate,
    button: Type.Optional(button), viewportRevision }, strict),
  Type.Object({ action: Type.Literal('scroll'), x: coordinate, y: coordinate,
    deltaX: Type.Number(), deltaY: Type.Number(), viewportRevision }, strict),
  Type.Object({ action: Type.Literal('type'), text: Type.String() }, strict),
  Type.Object({ action: Type.Literal('press'), key: nonEmpty }, strict),
  Type.Object({ action: Type.Literal('navigate'), url }, strict),
  Type.Object({ action: Type.Union([Type.Literal('back'), Type.Literal('forward'), Type.Literal('reload')]) }, strict),
  Type.Object({ action: Type.Union([Type.Literal('tab_switch'), Type.Literal('tab_close')]), tab }, strict),
  Type.Object({ action: Type.Literal('tab_new'), url: Type.Optional(url) }, strict),
  Type.Object({ action: Type.Literal('dialog'), dialog: Type.String({ pattern: '^d-[0-9]+$' }),
    decision: Type.Union([Type.Literal('accept'), Type.Literal('dismiss')]), text: Type.Optional(Type.String()) }, strict),
]);

export type BrowserControlRequest = Static<typeof requestSchema>;

export function isBrowserControlRequest(value: unknown): value is BrowserControlRequest {
  if (!Value.Check(requestSchema, value)) return false;
  if ('url' in value && value.url !== undefined) {
    try { return Boolean(new URL(value.url).hostname); } catch { return false; }
  }
  return true;
}

export function browserControlCommands(
  request: BrowserControlRequest,
  viewport: SteelViewport,
  targetTab?: string,
): Record<string, unknown>[] {
  const pixel = (value: number, size: number) => Math.max(0, Math.min(size - 1, Math.round(value * size)));
  const withTab = (command: Record<string, unknown>): Record<string, unknown> =>
    targetTab && command.command !== 'tab' && command.command !== 'dialog'
      ? { ...command, tab: targetTab }
      : command;

  switch (request.action) {
    case 'move':
      return [withTab({ command: 'mouse', action: 'move', x: pixel(request.x, viewport.width), y: pixel(request.y, viewport.height) })];
    case 'click': {
      const x = pixel(request.x, viewport.width);
      const y = pixel(request.y, viewport.height);
      return [
        withTab({ command: 'mouse', action: 'move', x, y }),
        withTab({
          command: 'mouse', action: 'click', x, y,
          ...(request.button && { button: request.button }),
          ...(request.clickCount !== undefined && { clicks: request.clickCount }),
        }),
      ];
    }
    case 'drag_start': {
      const x0 = pixel(request.x, viewport.width);
      const y0 = pixel(request.y, viewport.height);
      const x1 = pixel(request.toX, viewport.width);
      const y1 = pixel(request.toY, viewport.height);
      const commands: Record<string, unknown>[] = [
        withTab({ command: 'mouse', action: 'move', x: x0, y: y0 }),
        withTab({ command: 'mouse', action: 'down', x: x0, y: y0, ...(request.button && { button: request.button }) }),
      ];
      if (x1 !== x0 || y1 !== y0) {
        if (Math.hypot(x1 - x0, y1 - y0) > 30) {
          for (const ratio of [1 / 3, 2 / 3]) {
            commands.push(withTab({
              command: 'mouse', action: 'move',
              x: Math.round(x0 + (x1 - x0) * ratio),
              y: Math.round(y0 + (y1 - y0) * ratio),
            }));
          }
        }
        commands.push(withTab({ command: 'mouse', action: 'move', x: x1, y: y1 }));
      }
      return commands;
    }
    case 'drag_move':
      return [withTab({ command: 'mouse', action: 'move', x: pixel(request.x, viewport.width), y: pixel(request.y, viewport.height) })];
    case 'drag_end': {
      const x = pixel(request.x, viewport.width);
      const y = pixel(request.y, viewport.height);
      return [
        withTab({ command: 'mouse', action: 'move', x, y }),
        withTab({ command: 'mouse', action: 'up', x, y, ...(request.button && { button: request.button }) }),
      ];
    }
    case 'scroll':
      return [withTab({
        command: 'mouse', action: 'wheel',
        x: pixel(request.x, viewport.width), y: pixel(request.y, viewport.height),
        deltaX: request.deltaX, deltaY: request.deltaY,
      })];
    case 'type': return [withTab({ command: 'type', target: { css: ':focus' }, text: request.text })];
    case 'press': return [withTab({ command: 'press', key: request.key })];
    case 'navigate': return [withTab({ command: 'navigate', url: request.url })];
    case 'back': case 'forward': case 'reload': return [withTab({ command: request.action })];
    case 'tab_switch': return [{ ...liveScreenshot, tab: request.tab }];
    case 'tab_close': return [{ command: 'tab', action: 'close', tab: request.tab }];
    case 'tab_new': return [{ command: 'tab', action: 'new', ...(request.url && { url: request.url }) }];
    case 'dialog':
      return [{
        command: 'dialog', dialog: request.dialog, action: request.decision,
        ...(request.text !== undefined && { text: request.text }),
      }];
  }
}

export const liveScreenshot = { command: 'screenshot', format: 'jpeg', quality: 72 } as const;
