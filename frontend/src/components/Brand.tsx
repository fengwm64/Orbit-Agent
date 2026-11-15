export function OrbitMark({ size = 28 }: { size?: number }) {
  return <span className="orbit-mark" style={{ width: size, height: size }} aria-hidden="true"><i /></span>;
}
export function Brand({ compact = false }: { compact?: boolean }) {
  return <a className="brand" href="/" aria-label="Orbit 工作台"><OrbitMark />{!compact && <><strong>Orbit</strong><span>Personal Agent</span></>}</a>;
}
