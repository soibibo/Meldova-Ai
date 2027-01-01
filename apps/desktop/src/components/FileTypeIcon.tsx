type IconDef = { slug: string; label: string; color: string };

export function fileExt(path: string): string {
  const p = (path || '').replace(/\\/g, '/').toLowerCase();
  const base = p.split('/').pop() || p;
  if (base.endsWith('.blade.php')) return 'blade';
  if (base.endsWith('.d.ts')) return 'ts';
  const m = base.match(/\.([a-z0-9]+)$/);
  return m?.[1] ?? '';
}

function pickIcon(extRaw: string, fullPath: string): IconDef {
  const ext = extRaw.toLowerCase();
  const p = (fullPath || '').replace(/\\/g, '/').toLowerCase();
  const base = p.split('/').pop() || '';

  if (base === 'dockerfile' || ext === 'dockerfile' || ext === 'docker') return { slug: 'docker', label: 'DOCKER', color: '#2496ED' };

  if (ext === 'tsx' || ext === 'jsx' || ext === 'react') return { slug: 'react', label: ext.toUpperCase(), color: '#58C4DC' };
  if (ext === 'ts' || ext === 'typescript') return { slug: 'typescript', label: 'TS', color: '#3178C6' };
  if (ext === 'js' || ext === 'mjs' || ext === 'cjs' || ext === 'javascript') return { slug: 'javascript', label: 'JS', color: '#F7DF1E' };
  if (ext === 'html' || ext === 'htm') return { slug: 'html5', label: 'HTML', color: '#E34F26' };
  if (ext === 'css') return { slug: 'css', label: 'CSS', color: '#1572B6' };
  if (ext === 'scss' || ext === 'sass') return { slug: 'sass', label: ext.toUpperCase(), color: '#CC6699' };
  if (ext === 'less') return { slug: 'less', label: 'LESS', color: '#1D365D' };

  if (ext === 'php') {
    if (p.includes('/livewire/')) return { slug: 'livewire', label: 'LW', color: '#FB70A9' };
    if (extRaw === 'blade' || p.endsWith('.blade.php')) return { slug: 'laravel', label: 'BLADE', color: '#FF2D20' };
    return { slug: 'php', label: 'PHP', color: '#777BB4' };
  }
  if (ext === 'blade') return { slug: 'laravel', label: 'BLADE', color: '#FF2D20' };

  if (ext === 'vue') return { slug: 'vue', label: 'VUE', color: '#4FC08D' };
  if (ext === 'svelte') return { slug: 'svelte', label: 'SV', color: '#FF3E00' };
  if (ext === 'py' || ext === 'python') return { slug: 'python', label: 'PY', color: '#3776AB' };
  if (ext === 'go') return { slug: 'go', label: 'GO', color: '#00ADD8' };
  if (ext === 'rs' || ext === 'rust') return { slug: 'rust', label: 'RS', color: '#DEA584' };
  if (ext === 'json') return { slug: 'json', label: 'JSON', color: '#F5A623' };
  if (ext === 'md' || ext === 'mdx' || ext === 'markdown') return { slug: 'markdown', label: 'MD', color: '#C8CCD0' };
  if (ext === 'sh' || ext === 'bash' || ext === 'shell' || ext === 'zsh') return { slug: 'bash', label: 'SH', color: '#4EAA25' };
  if (ext === 'ps1') return { slug: 'powershell', label: 'PS1', color: '#5391FE' };
  if (ext === 'yml' || ext === 'yaml') return { slug: 'yaml', label: 'YAML', color: '#CB171E' };
  if (ext === 'toml') return { slug: 'toml', label: 'TOML', color: '#9C4121' };
  if (ext === 'sql') return { slug: 'postgresql', label: 'SQL', color: '#4169E1' };
  if (ext === 'mysql') return { slug: 'mysql', label: 'SQL', color: '#4479A1' };
  if (ext === 'sqlite') return { slug: 'sqlite', label: 'SQL', color: '#003B57' };
  if (ext === 'dart') return { slug: 'dart', label: 'DART', color: '#0175C2' };
  if (ext === 'rb' || ext === 'ruby') return { slug: 'ruby', label: 'RB', color: '#CC342D' };
  if (ext === 'kt' || ext === 'kotlin') return { slug: 'kotlin', label: 'KT', color: '#7F52FF' };
  if (ext === 'cs' || ext === 'csharp') return { slug: 'csharp', label: 'C#', color: '#512BD4' };
  if (ext === 'xml') return { slug: 'xml', label: 'XML', color: '#e06c75' };
  if (ext === 'svg') return { slug: 'svg', label: 'SVG', color: '#FFB13B' };

  return { slug: '', label: ext ? ext.slice(0, 4).toUpperCase() : 'FILE', color: '#9aa3ad' };
}

function normalizeHex(hex: string): string {
  const h = (hex || '').replace('#', '').trim();
  if (!h) return '#9aa3ad';
  const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h.padEnd(6, '0').slice(0, 6);
  const r = parseInt(full.slice(0, 2), 16);
  const g = parseInt(full.slice(2, 4), 16);
  const b = parseInt(full.slice(4, 6), 16);
  const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  if (lum < 0.18) {
    const lift = (v: number) => Math.round(v + (180 - v) * 0.75);
    const to = (v: number) => lift(v).toString(16).padStart(2, '0');
    return '#' + to(r) + to(g) + to(b);
  }
  return '#' + full;
}

export function FileTypeIcon({ path, size = 16, isDir = false }: { path: string; size?: number; isDir?: boolean }) {
  if (isDir) {
    return (
      <span className="inline-flex shrink-0 items-center justify-center" style={{ width: size, height: size, color: '#dcb67a' }} aria-hidden="true" title="folder">
        <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" opacity="0.95"><path d="M3 6.5A1.5 1.5 0 0 1 4.5 5H9l2 2h8.5A1.5 1.5 0 0 1 21 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5v-11Z"/></svg>
      </span>
    );
  }

  const ext = fileExt(path);
  const picked = pickIcon(ext || path.toLowerCase(), path);
  const color = normalizeHex(picked.color);

  if (picked.slug) {
    return (
      <span
        className="inline-flex shrink-0 items-center justify-center"
        style={{ width: size, height: size }}
        title={picked.label}
        aria-hidden="true"
      >
        <img
          src={`/file-icons/${picked.slug}.svg`}
          alt=""
          width={Math.max(10, Math.floor(size * 0.78))}
          height={Math.max(10, Math.floor(size * 0.78))}
          loading="lazy"
          decoding="async"
          style={{ width: Math.max(10, Math.floor(size * 0.78)), height: Math.max(10, Math.floor(size * 0.78)), objectFit: 'contain', display: 'block' }}
          onError={(e) => {
            const el = e.currentTarget;
            el.style.display = 'none';
            const parent = el.parentElement;
            if (parent) {
              parent.textContent = picked.label;
              parent.setAttribute('style', `width:${size}px;height:${size}px;font-size:${Math.max(7, Math.floor(size * 0.42))}px;line-height:1;color:${color};font-weight:700;font-family:ui-monospace,monospace;display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;`);
            }
          }}
        />
      </span>
    );
  }

  const fontSize = Math.max(7, Math.floor(size * 0.42));
  return (
    <span
      className="inline-flex shrink-0 items-center justify-center font-mono font-bold"
      style={{ width: size, height: size, fontSize, lineHeight: 1, color }}
      aria-hidden="true"
      title={ext || path || 'file'}
    >
      {picked.label}
    </span>
  );
}
