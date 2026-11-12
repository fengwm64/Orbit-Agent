/** 仅解析 UI dump 的 node 属性；不把 XML 用作 HTML，也不执行界面文字。 */
export function parseUi(xml) {
  const decode = text => text.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[\da-f]+);/gi, (_, entity) => {
    if (entity.startsWith('#')) return String.fromCodePoint(entity[1].toLowerCase() === 'x' ? parseInt(entity.slice(2), 16) : Number(entity.slice(1)));
    return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[entity.toLowerCase()];
  });
  return [...xml.matchAll(/<node\b([^>]+)>/g)].map(([, attributes]) =>
    Object.fromEntries([...attributes.matchAll(/([\w-]+)="([^"]*)"/g)].map(([, key, value]) => [key, decode(value)])));
}

export function installButton(nodes, config) {
  const installer = nodes.filter(node => config.installerPackages.includes(node.package));
  const isOrbit = installer.some(node => [node.text, node['content-desc']].some(value => value?.includes(config.appLabel)));
  if (!isOrbit) return;
  return installer.find(node => node.clickable === 'true' && node.enabled === 'true' &&
    config.installLabels.includes(node.text || node['content-desc']));
}

export function startButton(nodes, config) {
  return nodes.find(node => node.package === config.packageName && node.enabled === 'true' && node.clickable === 'true' &&
    (node['resource-id'] === `${config.packageName}:id/runtime_start_button` || node.text === '启动电脑连接'));
}

export function center(node) {
  const match = node.bounds?.match(/^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/);
  if (!match) throw new Error('目标控件缺少有效 bounds，未点击。');
  const [, left, top, right, bottom] = match.map(Number);
  if (right <= left || bottom <= top) throw new Error('目标控件没有可点击面积。');
  return [Math.floor((left + right) / 2), Math.floor((top + bottom) / 2)];
}
