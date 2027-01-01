export function fileExt(path: string): string {
  const p = (path || '').replace(/\\/g, '/').toLowerCase();
  const base = p.split('/').pop() || p;
  if (base.endsWith('.blade.php')) return 'blade';
  if (base.endsWith('.d.ts')) return 'ts';
  const m = base.match(/\.([a-z0-9]+)$/);
  return m?.[1] ?? '';
}

export function fileKind(pathOrExt: string): { label: string; color: string; bg: string } {
  const raw = (pathOrExt || '').toLowerCase();
  const ext = raw.includes('.') || raw.includes('/') || raw.includes('\\') ? fileExt(raw) : raw;
  const p = (pathOrExt || '').replace(/\\/g, '/').toLowerCase();
  if (ext === 'blade') return { label: 'B', color: '#f05340', bg: 'rgba(240,83,64,0.14)' };
  if (ext === 'php') {
    if (p.includes('/livewire/')) return { label: 'LW', color: '#fb70a9', bg: 'rgba(251,112,169,0.14)' };
    return { label: 'PHP', color: '#7a86b8', bg: 'rgba(122,134,184,0.16)' };
  }
  if (ext === 'tsx' || ext === 'jsx' || ext === 'react') return { label: ext === 'react' ? 'R' : ext.toUpperCase(), color: '#61dafb', bg: 'rgba(97,218,251,0.14)' };
  if (ext === 'ts' || ext === 'typescript') return { label: 'TS', color: '#3178c6', bg: 'rgba(49,120,198,0.16)' };
  if (ext === 'js' || ext === 'mjs' || ext === 'cjs' || ext === 'javascript') return { label: 'JS', color: '#f0db4f', bg: 'rgba(240,219,79,0.14)' };
  if (ext === 'vue') return { label: 'V', color: '#42b883', bg: 'rgba(66,184,131,0.14)' };
  if (ext === 'svelte') return { label: 'SV', color: '#ff3e00', bg: 'rgba(255,62,0,0.14)' };
  if (ext === 'json') return { label: '{}', color: '#e5c07b', bg: 'rgba(229,192,123,0.14)' };
  if (ext === 'md' || ext === 'mdx' || ext === 'markdown') return { label: 'MD', color: '#9aa5b1', bg: 'rgba(154,165,177,0.12)' };
  if (ext === 'css' || ext === 'scss' || ext === 'sass' || ext === 'less') return { label: '#', color: '#7cc4f5', bg: 'rgba(124,196,245,0.14)' };
  if (ext === 'html' || ext === 'htm') return { label: '<>', color: '#e06c75', bg: 'rgba(224,108,117,0.14)' };
  if (ext === 'py' || ext === 'python') return { label: 'PY', color: '#4da6d8', bg: 'rgba(77,166,216,0.14)' };
  if (ext === 'go') return { label: 'GO', color: '#5dc9e2', bg: 'rgba(93,201,226,0.14)' };
  if (ext === 'rs' || ext === 'rust') return { label: 'RS', color: '#dea584', bg: 'rgba(222,165,132,0.14)' };
  if (ext === 'sql') return { label: 'SQL', color: '#8fb9e8', bg: 'rgba(143,185,232,0.14)' };
  if (ext === 'yml' || ext === 'yaml' || ext === 'toml') return { label: 'Y', color: '#9cdc7c', bg: 'rgba(156,220,124,0.14)' };
  if (ext === 'sh' || ext === 'bash' || ext === 'ps1' || ext === 'shell') return { label: 'SH', color: '#9cdc7c', bg: 'rgba(156,220,124,0.12)' };
  if (ext === 'svg' || ext === 'png' || ext === 'jpg' || ext === 'jpeg' || ext === 'gif' || ext === 'webp') return { label: 'IMG', color: '#c792ea', bg: 'rgba(199,146,234,0.14)' };
  if (ext === 'xml') return { label: 'XML', color: '#e06c75', bg: 'rgba(224,108,117,0.14)' };
  if (ext === 'dart') return { label: 'D', color: '#4ec9f6', bg: 'rgba(78,201,246,0.14)' };
  return { label: ext ? ext.slice(0, 3).toUpperCase() : 'F', color: 'var(--text-faint)', bg: 'rgba(255,255,255,0.05)' };
}

export function FileTypeIcon({ path, size = 16, isDir = false }: { path: string; size?: number; isDir?: boolean }) {
  if (isDir) {
    return (
      <span className="inline-flex shrink-0 items-center justify-center" style={{ width: size, height: size, color: '#dcb67a' }} aria-hidden="true">
        <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" opacity="0.9"><path d="M3 6.5A1.5 1.5 0 0 1 4.5 5H9l2 2h8.5A1.5 1.5 0 0 1 21 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5v-11Z"/></svg>
      </span>
    );
  }
  const k = fileKind(path);
  const fontSize = Math.max(7, Math.floor(size * 0.45));
  return (
    <span
      className="inline-flex shrink-0 items-center justify-center rounded-[4px] font-mono font-bold"
      style={{ width: size, height: size, fontSize, lineHeight: 1, color: k.color, background: k.bg, border: `1px solid color-mix(in srgb, ${k.color} 22%, transparent)` }}
      aria-hidden="true"
      title={fileExt(path) || path || 'file'}
    >
      {k.label}
    </span>
  );
}
