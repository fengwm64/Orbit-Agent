import { createHash } from 'node:crypto';
import { XMLParser, XMLValidator } from 'fast-xml-parser';
import type { ScreenElement, UiTree } from './types.js';

interface XmlNode {
  node?: XmlNode | XmlNode[];
  [attribute: string]: unknown;
}

// 纯解析：不执行 ADB，不持有设备状态。忽略命令在 XML 前后的状态文本。
export function parseUiTree(output: string): UiTree {
  const start = output.indexOf('<hierarchy');
  const end = output.lastIndexOf('</hierarchy>');
  const xml = start >= 0 && end >= start ? output.slice(start, end + '</hierarchy>'.length) : '';
  if (!xml || XMLValidator.validate(xml) !== true) throw new Error('设备未返回有效 UI XML');
  const tree = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '', parseTagValue: false }).parse(xml);
  const sizeMatches = [...output.slice(0, start).matchAll(/(?:Physical|Override) size:\s*(\d+)x(\d+)/g)];
  const size = sizeMatches.at(-1);
  if (!size) throw new Error('无法读取设备显示尺寸');
  const rotation = Number(tree.hierarchy.rotation ?? 0);
  const [width, height] = rotation % 2 ? [Number(size[2]), Number(size[1])] : [Number(size[1]), Number(size[2])];
  const elements: ScreenElement[] = [];
  let truncated = false;
  function visit(node: XmlNode) {
    const text = String(node.text ?? '');
    const description = String(node['content-desc'] ?? '');
    if (text || description || node.clickable === 'true' || String(node.class ?? '').includes('EditText')) {
      if (elements.length < 200) {
        elements.push({
          id: `e${elements.length}`, text: text.slice(0, 300), description: description.slice(0, 300),
          resourceId: String(node['resource-id'] ?? ''), className: String(node.class ?? ''),
          packageName: String(node.package ?? ''), clickable: node.clickable === 'true',
          enabled: node.enabled === 'true', bounds: String(node.bounds ?? ''),
        });
      } else truncated = true;
    }
    const children = node.node ? (Array.isArray(node.node) ? node.node : [node.node]) : [];
    children.forEach(visit);
  }
  const roots = tree.hierarchy.node;
  if (!roots) throw new Error('当前窗口没有 UI 节点');
  (Array.isArray(roots) ? roots : [roots]).forEach(visit);
  return { width, height, rotation, elements, truncated };
}

export function treeFingerprint(tree: UiTree): string {
  return createHash('sha256').update(JSON.stringify(tree)).digest('hex');
}
