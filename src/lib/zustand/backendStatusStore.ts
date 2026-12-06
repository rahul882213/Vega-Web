import {create} from 'zustand';

export type BackendConnectionStatus =
  | 'idle'
  | 'waking'
  | 'connecting'
  | 'connected'
  | 'unavailable';

export interface BackendStatusState {
  status: BackendConnectionStatus;
  endpoint: string;
  isSameOrigin: boolean;
  attempt: number;
  maxAttempts: number;
  ffmpegAvailable: boolean;
  ffprobeAvailable: boolean;
  service: string;
  runtime: string;
  lastError: string | null;
  lastCheckedAt: number | null;
  setBackendState: (patch: Partial<BackendStatusState>) => void;
  resetBackendState: () => void;
}

export function getBackendStatusLabel(status: BackendConnectionStatus): string {
  switch (status) {
    case 'waking':
      return 'Waking up';
    case 'connecting':
      return 'Connecting';
    case 'connected':
      return 'Connected';
    case 'unavailable':
      return 'Connection unavailable';
    case 'idle':
    default:
      return 'Connecting';
  }
}

export const useBackendStatusStore = create<BackendStatusState>(set => ({
  status: 'idle',
  endpoint: '',
  isSameOrigin: true,
  attempt: 0,
  maxAttempts: 6,
  ffmpegAvailable: false,
  ffprobeAvailable: false,
  service: '',
  runtime: '',
  lastError: null,
  lastCheckedAt: null,
  setBackendState: patch => set(state => ({...state, ...patch})),
  resetBackendState: () =>
    set({
      status: 'idle',
      attempt: 0,
      lastError: null,
      lastCheckedAt: null,
    }),
}));
