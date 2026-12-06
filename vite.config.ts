import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import {fileURLToPath} from 'url';
import {defineConfig} from 'vite';

const ROOT_DIR = path.dirname(fileURLToPath(import.meta.url));

function sanitizeViteRemoteBackendUrl(raw?: string): string {
  const trimmed = String(raw || '').trim().replace(/\/+$/, '');
  if (!trimmed || /\s/.test(trimmed) || !/^https?:\/\//i.test(trimmed)) {
    return '';
  }
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    if (!host) return '';
    if (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '0.0.0.0' ||
      host === '::1' ||
      host.endsWith('.onrender.com') ||
      host.endsWith('.northflank.app') ||
      host.endsWith('.northflank.run') ||
      host.endsWith('.up.railway.app') ||
      host === 'github.io' ||
      host.endsWith('.github.io') ||
      host.endsWith('.gitlab.io') ||
      host.endsWith('.bitbucket.io') ||
      host.endsWith('.surge.sh')
    ) {
      return '';
    }
    const isIpOrDomain =
      /^(?:\d{1,3}\.){3}\d{1,3}$/.test(host) ||
      (host.includes('.') && host.length >= 4);
    if (!isIpOrDomain) return '';
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.origin}${cleanPath}`;
  } catch {
    return '';
  }
}

export default defineConfig(() => {
  const sanitizedRemoteBackendUrl = sanitizeViteRemoteBackendUrl(
    process.env.VITE_REMOTE_BACKEND_URL ?? '',
  );
  if (
    process.env.VITE_REMOTE_BACKEND_URL !== undefined &&
    process.env.VITE_REMOTE_BACKEND_URL !== sanitizedRemoteBackendUrl
  ) {
    process.env.VITE_REMOTE_BACKEND_URL = sanitizedRemoteBackendUrl;
  }

  return {
    base: './',
    plugins: [react(), tailwindcss()],
    define: {
      'import.meta.env.VITE_REMOTE_BACKEND_URL': JSON.stringify(
        sanitizedRemoteBackendUrl,
      ),
    },
    resolve: {
      alias: {
        '@': ROOT_DIR,
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});

