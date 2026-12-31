import { useEffect, useRef, useState } from 'react';
import { cn } from '../lib/cn';

export type SelectOption<T extends string> = {
  value: T;
  label: string;
  hint?: string;
};

export function SelectMenu<T extends string>({
  value,
  options,
  onChange,
  ariaLabel,
  className,
  buttonClassName,
  buttonStyle,
  menuClassName,
  align = 'left',
  disabled,
  fullWidth,
}: {
  value: T;
  options: SelectOption<T>[];
  onChange: (value: T) => void;
  ariaLabel: string;
  className?: string;
  buttonClassName?: string;
  buttonStyle?: React.CSSProperties;
  menuClassName?: string;
  align?: 'left' | 'right';
  disabled?: boolean;
  fullWidth?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const selected = options.find((o) => o.value === value) ?? options[0];

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div className={cn('relative', className)} ref={ref}>
      <button
        type="button"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
        className={cn(
          'inline-flex h-8 items-center gap-2 rounded-full border px-3 text-[12.5px] font-medium transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50',
          fullWidth && 'w-full justify-between rounded-[10px] h-10',
          buttonClassName,
        )}
        style={{ borderColor: 'var(--border)', color: 'var(--text-muted)', background: 'transparent', ...buttonStyle }}
      >
        <span className="min-w-0 truncate">{selected?.label ?? value}</span>
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" style={{ color: 'var(--text-faint)', flexShrink: 0 }} aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
      </button>

      {open && (
        <div
          className={cn(
            'absolute bottom-full z-30 mb-2 min-w-[180px] overflow-hidden rounded-[12px] border p-1 shadow-lg',
            align === 'right' ? 'right-0' : 'left-0',
            fullWidth && 'w-full',
            menuClassName,
          )}
          style={{ borderColor: 'var(--border-strong)', background: 'var(--bg-panel)', boxShadow: 'var(--shadow-lg)' }}
          role="listbox"
          aria-label={ariaLabel}
        >
          {options.map((opt) => {
            const active = opt.value === value;
            return (
              <button
                key={opt.value}
                type="button"
                role="option"
                aria-selected={active}
                onClick={() => { onChange(opt.value); setOpen(false); }}
                className="flex w-full items-center gap-2 rounded-[8px] px-2.5 py-2 text-left text-[13px] transition-colors hover:bg-[var(--bg-hover)]"
                style={{ background: active ? 'color-mix(in srgb, var(--accent-soft) 60%, transparent)' : 'transparent' }}
              >
                <span className="w-4 shrink-0 text-center" style={{ color: 'var(--accent)' }}>{active ? '✓' : ''}</span>
                <span className="min-w-0 flex-1 truncate" style={{ color: 'var(--text)' }}>{opt.label}</span>
                {opt.hint ? <span className="shrink-0 text-[11px]" style={{ color: 'var(--text-faint)' }}>{opt.hint}</span> : null}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
