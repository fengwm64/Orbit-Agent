function resultValues(entry) {
  return (entry.result?.content || []).filter(p => p.type === 'text').flatMap(p => {
    try { const value = JSON.parse(p.text); return value && typeof value === 'object' ? [value] : []; } catch { return []; }
  });
}
function observationOf(entry) {
  if (entry.error?.diagnostics?.capturedObservation) return entry.error.diagnostics.capturedObservation;
  for (const value of resultValues(entry)) {
    const fused = value.kind === 'phone_observation' ? value : value.afterObservation?.kind === 'phone_observation' ? value.afterObservation : undefined;
    if (fused) return { ...fused, snapshotId: fused.observationId, appName: fused.app?.appName, packageName: fused.app?.packageName, nodes: fused.components.map(component => ({ ...component, nodeId: component.id, text: component.label, enabled: true })) };
    if (Array.isArray(value.nodes) && value.screen) return value;
    if (value.afterObservation?.nodes && value.afterObservation.screen) return value.afterObservation;
  }
}
function framesAt(steps, index) {
  let tree, image;
  for (const entry of steps.slice(0, index + 1)) {
    const observation = observationOf(entry);
    if (observation) tree = { entry, observation };
    const picture = entry.result?.content?.find(p => p.type === 'image' && p.imageFile);
    if (picture) image = { entry, picture, metadata: resultValues(entry).find(v => v.kind === 'screenshot') };
  }
  return { tree, image };
}
function nodeRect(node, screen) {
  const b = node.bounds;
  const left = Math.max(0, b.left), top = Math.max(0, b.top);
  const right = Math.min(screen.width, b.right), bottom = Math.min(screen.height, b.bottom);
  if (right <= left || bottom <= top) return null;
  return { left: left / screen.width * 100, top: top / screen.height * 100,
    width: (right - left) / screen.width * 100, height: (bottom - top) / screen.height * 100 };
}
function nodeLabel(node) {
  if (node.password) return '密码字段（已隐藏）';
  return node.text || node.description || node.hint || node.resourceId?.split('/').at(-1) || node.className?.split('.').at(-1) || node.nodeId;
}
function entryError(entry) {
  if (entry.type === 'tool_error') return entry.error;
  for (const value of resultValues(entry)) if (value.error || value.observationError) return value.error || value.observationError;
}

