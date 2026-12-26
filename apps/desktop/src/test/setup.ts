import { afterEach, vi } from 'vitest';
import '@testing-library/react';

// jsdom has no matchMedia; the theme controller needs it.
if (!window.matchMedia) {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }),
  });
}

if (!navigator.clipboard) {
  Object.defineProperty(navigator, 'clipboard', {
    value: { writeText: () => Promise.resolve() },
  });
}

afterEach(() => {
  localStorage.clear();
  window.location.hash = '';
  document.documentElement.removeAttribute('data-theme');
});
