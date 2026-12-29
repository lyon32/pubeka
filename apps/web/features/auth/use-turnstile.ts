'use client';
// CAPTCHA Cloudflare Turnstile (D-1, SECURITE-BACKEND §3), en mode « interaction-only » : le widget
// n'apparaît que si une action est nécessaire. Le jeton est vérifié par
// Supabase Auth. `size` vaut normal, flexible ou compact (pas « invisible »), `appearance` vaut
// 'interaction-only' : https://developers.cloudflare.com/turnstile/get-started/client-side-rendering/widget-configurations/
// useEffect : synchronisation avec un système extérieur (script et widget de Cloudflare).
import { useCallback, useEffect, useRef, useState } from 'react';

const SCRIPT_URL = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
// Script refusé (réseau faible, erreur passagère de Cloudflare) : on le recharge, de plus en plus espacé, tant que la page est
// ouverte. Sans cela, le bouton de connexion resterait inactif jusqu'au rechargement de la page.
const RETRY_FIRST_MS = 1_000;
const RETRY_MAX_MS = 15_000;

interface TurnstileApi {
  render(
    container: HTMLElement,
    options: {
      sitekey: string;
      size: 'flexible';
      appearance: 'interaction-only';
      callback: (token: string) => void;
      'expired-callback': () => void;
      'error-callback': () => void;
    },
  ): string;
  reset(widgetId: string): void;
  remove(widgetId: string): void;
}

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

let scriptPromise: Promise<void> | null = null;
function loadScript(): Promise<void> {
  scriptPromise ??= new Promise<void>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = SCRIPT_URL;
    script.async = true;
    script.onload = () => {
      resolve();
    };
    script.onerror = () => {
      scriptPromise = null;
      script.remove();
      reject(new Error('Turnstile indisponible'));
    };
    document.head.appendChild(script);
  });
  return scriptPromise;
}

export interface Captcha {
  /** À poser sur l'élément qui reçoit le widget (`ref={mountCaptcha}`). */
  mountCaptcha: (element: HTMLDivElement | null) => void;
  captchaToken: string | null;
  /** Un jeton ne sert qu'une fois : à appeler après chaque envoi. */
  resetCaptcha: () => void;
}

export function useTurnstile(siteKey: string | undefined): Captcha {
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const widgetId = useRef<string | null>(null);
  const [token, setToken] = useState<string | null>(null);

  useEffect(() => {
    if (siteKey === undefined || container === null) return;
    let cancelled = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const start = (delayMs: number): void => {
      loadScript()
        .then(() => {
          if (cancelled || !window.turnstile) return;
          widgetId.current = window.turnstile.render(container, {
            sitekey: siteKey,
            size: 'flexible',
            appearance: 'interaction-only',
            callback: setToken,
            'expired-callback': () => {
              setToken(null);
            },
            'error-callback': () => {
              setToken(null);
            },
          });
        })
        .catch(() => {
          if (cancelled) return;
          setToken(null);
          retry = setTimeout(() => {
            start(Math.min(delayMs * 2, RETRY_MAX_MS));
          }, delayMs);
        });
    };
    start(RETRY_FIRST_MS);
    return () => {
      cancelled = true;
      clearTimeout(retry);
      if (widgetId.current !== null) window.turnstile?.remove(widgetId.current);
      widgetId.current = null;
    };
  }, [siteKey, container]);

  // Widget qui ne montre rien (« interaction-only » sans défi) : son conteneur n'est pas `:empty` (Cloudflare y met un cadre et un
  // champ caché) mais mesure 0 px ; dans une colonne à écart il ajouterait un espace vide. Hors du flux tant qu'il est sans hauteur.
  useEffect(() => {
    if (container === null) return;
    const apply = (): void => {
      const idle = container.getBoundingClientRect().height === 0;
      container.style.setProperty('position', idle ? 'absolute' : 'static');
      container.style.setProperty('inset-inline', idle ? '0' : 'auto');
    };
    apply();
    const observer = new ResizeObserver(apply);
    observer.observe(container);
    return () => {
      observer.disconnect();
    };
  }, [container]);

  const reset = useCallback(() => {
    setToken(null);
    if (widgetId.current !== null) window.turnstile?.reset(widgetId.current);
  }, []);

  return { mountCaptcha: setContainer, captchaToken: token, resetCaptcha: reset };
}
