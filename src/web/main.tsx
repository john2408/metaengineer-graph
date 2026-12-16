import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.js';
import './tokens.css';
import './style.css';
import './workspace.css';
import './rail/rail.css';
import './inspector/inspector.css';
import './graph/graph.css';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
import './files/files.css';
