import AsyncStorage from '@react-native-async-storage/async-storage';
import PocketBase, { AsyncAuthStore, ClientResponseError } from 'pocketbase';
import { useEffect, useState } from 'react';
import { Platform } from 'react-native';

/**
 * Backend address. In production the web app and the API share a domain (nginx serves /api/),
 * so the page origin is used. EXPO_PUBLIC_API_URL overrides it: needed in development
 * (Metro on :8081, PocketBase on :8090) and on native, which has no page origin.
 */
const API_URL =
  process.env.EXPO_PUBLIC_API_URL || (Platform.OS === 'web' && typeof window !== 'undefined' ? window.location.origin : '');

const AUTH_KEY = 'pb_auth';
const initialAuth = AsyncStorage.getItem(AUTH_KEY);

export const pb = new PocketBase(
  API_URL,
  new AsyncAuthStore({
    save: (state) => AsyncStorage.setItem(AUTH_KEY, state),
    clear: () => AsyncStorage.removeItem(AUTH_KEY),
    initial: initialAuth,
  }),
);
// Requests are never auto-cancelled; the app does not fire competing duplicates.
pb.autoCancellation(false);

/**
 * Resolves once the saved session is loaded into pb.authStore. The store awaits the same promise
 * first (registered in its constructor), so its state is set before this continuation runs.
 */
const authReady = initialAuth.then(
  () => undefined,
  () => undefined,
);

export type AuthUser = { id: string; email: string };

const currentUser = (): AuthUser | null => {
  const r = pb.authStore.record;
  return pb.authStore.isValid && r ? { id: r.id, email: String(r.email ?? '') } : null;
};

export async function login(email: string, password: string): Promise<AuthUser> {
  await pb.collection('users').authWithPassword(email.trim(), password);
  return currentUser()!;
}

/**
 * Emails a link to set a new password (public/reset-password.html). The server answers the same
 * whether or not the account exists, so this does not reveal who has one.
 */
export async function requestPasswordReset(email: string) {
  await pb.collection('users').requestPasswordReset(email.trim());
}

export function logout() {
  pb.authStore.clear();
}

/**
 * Renew the token on start. A rejected session (account removed, password changed) logs out;
 * a network error keeps the session, so the app still works offline.
 */
async function refreshSession() {
  if (!pb.authStore.isValid) return;
  try {
    await pb.collection('users').authRefresh();
  } catch (e) {
    if (e instanceof ClientResponseError && [401, 403, 404].includes(e.status)) pb.authStore.clear();
  }
}

let refreshed = false;

/** Current user, kept in sync with the auth store. `ready` is false until the saved session loads. */
export function useAuth() {
  const [state, setState] = useState<{ ready: boolean; user: AuthUser | null }>({ ready: false, user: null });
  useEffect(() => {
    let off: (() => void) | undefined;
    let alive = true;
    authReady.then(() => {
      if (!alive) return;
      off = pb.authStore.onChange(() => setState({ ready: true, user: currentUser() }), true);
      if (!refreshed) {
        refreshed = true;
        refreshSession();
      }
    });
    return () => {
      alive = false;
      off?.();
    };
  }, []);
  return state;
}

/** User-facing (Polish) message for a failed login. */
export function loginErrorMessage(e: unknown): string {
  if (!API_URL) return 'Brak adresu serwera (EXPO_PUBLIC_API_URL).';
  if (e instanceof ClientResponseError) {
    if (e.status === 0) return 'Brak połączenia z serwerem. Spróbuj ponownie, gdy będziesz online.';
    if (e.status === 400) return 'Nieprawidłowy e-mail lub hasło.';
    if (e.status === 429) return 'Zbyt wiele prób. Odczekaj chwilę i spróbuj ponownie.';
  }
  return 'Nie udało się zalogować. Spróbuj ponownie.';
}

/** User-facing (Polish) message for a failed password reset request. */
export function resetErrorMessage(e: unknown): string {
  if (!API_URL) return 'Brak adresu serwera (EXPO_PUBLIC_API_URL).';
  if (e instanceof ClientResponseError) {
    if (e.status === 0) return 'Brak połączenia z serwerem. Spróbuj ponownie, gdy będziesz online.';
    if (e.status === 400) return 'Podaj poprawny adres e-mail.';
    if (e.status === 429) return 'Zbyt wiele prób. Odczekaj chwilę i spróbuj ponownie.';
  }
  return 'Nie udało się wysłać linku. Spróbuj ponownie.';
}
