const glyphs = ['✦', '◈', '✿', '☾', '❋', '✧', '⌁', '◒'];

export function taskAvatar(taskId: string) {
  let hash = 0;
  for (const char of taskId) hash = Math.imul(hash, 31) + (char.codePointAt(0) ?? 0) | 0;
  const index = (hash >>> 0) % glyphs.length;
  return { className: `subagent-avatar tone-${index}`, glyph: glyphs[index] };
}

export function TaskAvatar({ taskId }: { taskId: string }) {
  const { className, glyph } = taskAvatar(taskId);
  return <span className={className} aria-hidden="true">{glyph}</span>;
}
