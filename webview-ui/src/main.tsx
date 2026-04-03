import './index.css';
// WebSocket connection is initialized by vscodeApi.ts on import.
// In browser mode, the server sends all asset/layout messages over WebSocket,
// so we skip the browser mock entirely.
import './vscodeApi.js';

import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import App from './App.tsx';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
