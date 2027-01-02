export function AsciiLogo({ size = 28 }: { size?: number }) {
  return (
    <img
      src="/meldova-ai-cut.png"
      alt="Meldova"
      title="Meldova"
      width={size}
      height={size}
      draggable={false}
      style={{ width: size, height: size, objectFit: 'contain', display: 'block', userSelect: 'none' }}
    />
  );
}
