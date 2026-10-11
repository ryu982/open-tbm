import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import SecureTBMApp from '@/app/secure-tbm-app';
import '@/app/globals.css';

if (!window.isSecureContext) {
  throw new Error('The installed TBM client requires a secure application context.');
}

if (!window.tbmDesktop) {
  throw new Error('The installed TBM client bridge is unavailable.');
}

const rootElement = document.getElementById('root');
if (!rootElement) throw new Error('The application root is missing.');

createRoot(rootElement).render(
  <StrictMode>
    <SecureTBMApp />
  </StrictMode>,
);
