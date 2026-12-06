const redacted = '[REDACTED]';
const patterns = [
  /\b(?:set-cookie|cookie)["']?\s*:[^\S\r\n]*[^\r\n]+/gi,
  /\b(?:bearer|basic)\s+[a-z\d._~+/=-]+/gi,
  /(?:\b(?:api[-_ ]?key|access[-_ ]?token|refresh[-_ ]?token|client[-_ ]?secret|password|passwd|otp|(?:verification|one[- ]time)\s+code)\b|密码|验证码|密钥)["']?\s*[:=：]\s*(?:"[^"\r\n]+"|'[^'\r\n]+'|`[^`\r\n]+`|(?!\[REDACTED\])[^\s,;"'`<>]+)/gi,
  /(?:\b(?:otp|verification\s+code)\s+(?:is\s+)?|验证码\s*(?:为|是)?\s*)\d{4,8}\b/gi,
  /\b(?:sk-[a-z\d_-]{16,}|gh[pousr]_[a-z\d_]{16,}|github_pat_[a-z\d_]{16,}|xox[baprs]-[a-z\d-]{12,}|AKIA[A-Z\d]{16})\b/gi,
  /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----|$)/g,
];

export function redactMemoryText(text: string, secrets: readonly string[] = []): string {
  for (const pattern of patterns) text = text.replace(pattern, redacted);
  const present = [...new Set(secrets.filter(secret => secret && secret !== redacted))].sort((a, b) => b.length - a.length);
  if (present.length) {
    const literals = present.map(secret => secret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    text = text.replace(new RegExp(literals.join('|'), 'g'), redacted);
  }
  return text;
}

export function containsSensitiveSecret(text: string, secrets: readonly string[] = []): boolean {
  return redactMemoryText(text, secrets) !== text;
}
