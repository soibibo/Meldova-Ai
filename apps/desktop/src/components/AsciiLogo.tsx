import { useEffect, useState } from 'react';

const FRAMES = [
  '✦',
  '✧',
  '✦',
  '✶',
];

export function AsciiLogo({ size = 28 }: { size?: number }) {
  const [i, setI] = useState(0);
  useEffect(() => {
    const t = window.setInterval(() => setI((v) => (v + 1) % FRAMES.length), 900);
    return () => window.clearInterval(t);
  }, []);

  return (
    <div
      className="flex items-center justify-center rounded-[10px] border"
      style={{
        width: size,
        height: size,
        borderColor: 'color-mix(in srgb, var(--accent) 18%, transparent)',
        background: 'color-mix(in srgb, var(--accent-soft) 70%, transparent)',
        color: 'var(--accent)',
        boxShadow: '0 0 0 1px color-mix(in srgb, var(--accent) 6%, transparent), 0 8px 24px rgba(0,0,0,0.18)',
      }}
      aria-label="Meldova"
      title="Meldova"
    >
      <span
        style={{
          fontSize: Math.max(14, Math.round(size * 0.52)),
          lineHeight: 1,
          display: 'inline-block',
          transition: 'transform 300ms ease, opacity 300ms ease',
          transform: i % 2 === 0 ? 'scale(1)' : 'scale(0.88) rotate(18deg)',
          opacity: i % 2 === 0 ? 1 : 0.82,
          filter: 'drop-shadow(0 0 8px color-mix(in srgb, var(--accent) 45%, transparent))',
        }}
      >
        {FRAMES[i]}
      </span>
    </div>
  );
}
