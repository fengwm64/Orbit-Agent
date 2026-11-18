export function OrbitMark({ size = 28, thinking = false }: { size?: number; thinking?: boolean }) {
  return <span className={`orbit-mark ${thinking ? 'is-thinking' : ''}`} style={{ width: size, height: size }} aria-hidden="true"><i />{thinking && <b />}</span>;
}
export function Brand({ compact = false }: { compact?: boolean }) {
  return <a className="brand" href="/" aria-label="Orbit 工作台"><OrbitMark />{!compact && <><strong>Orbit</strong><span>Personal Agent</span></>}</a>;
}
