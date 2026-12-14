import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import App from './App.jsx';
import './styles/global.css';

// After a deploy, a tab opened on the old build asks for code files that no longer exist ("Failed to fetch dynamically
// imported module") and that screen cannot open. Reload once to pick up the new build; not twice within a minute.
function reloadForNewBuild() {
  try {
    const last = Number(sessionStorage.getItem('reloaded_for_new_build') ?? 0);
    if (Date.now() - last < 60_000) return false;
    sessionStorage.setItem('reloaded_for_new_build', String(Date.now()));
  } catch { return false; }
  window.location.reload();
  return true;
}
window.addEventListener('vite:preloadError', (e) => { if (reloadForNewBuild()) e.preventDefault(); });
window.addEventListener('unhandledrejection', (e) => {
  if (/dynamically imported module|Importing a module script failed|error loading dynamically imported/i.test(String(e.reason?.message ?? e.reason))) reloadForNewBuild();
});

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <BrowserRouter>
      <App />
    </BrowserRouter>
  </StrictMode>,
);
