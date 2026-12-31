import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import './styles/theme.css';

const container = document.getElementById('root');
if (!container) throw new Error('root element missing');

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

const hideSplash = () => {
  const splash = document.getElementById('splash');
  if (!splash) return;
  splash.classList.add('splash-hide');
  window.setTimeout(() => splash.remove(), 320);
};

requestAnimationFrame(() => {
  requestAnimationFrame(() => {
    window.setTimeout(hideSplash, 350);
  });
});
