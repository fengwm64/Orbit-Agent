function resultValues(entry) {
  return (entry.result?.content || []).filter(p => p.type === 'text').flatMap(p => {
    try { const value = JSON.parse(p.text); return value && typeof value === 'object' ? [value] : []; } catch { return []; }
  });
}
function observationOf(entry) {
  for (const value of resultValues(entry)) {
    const observation = value.kind === 'phone_observation' ? value : value.afterObservation;
    if (observation?.kind === 'phone_observation') return observation;
  }
}
function framesAt(steps, index) {
  let image;
  for (const entry of steps.slice(0, index + 1)) {
    const picture = entry.result?.content?.find(p => p.type === 'image' && p.imageFile);
    if (picture) image = { entry, picture, metadata: observationOf(entry) };
  }
  return { image };
}
function entryError(entry) {
  if (entry.type === 'tool_error') return entry.error;
  for (const value of resultValues(entry)) if (value.error || value.observationError || value.actionError) return value.error || value.observationError || value.actionError;
}

