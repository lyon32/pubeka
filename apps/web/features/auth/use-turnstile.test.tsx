// @vitest-environment happy-dom
import { act, cleanup, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useTurnstile } from './use-turnstile';

// Faux Turnstile (pas de réseau) : clé de site de test « passe toujours » et jeton factice
// documentés par Cloudflare (developers.cloudflare.com/turnstile/troubleshooting/testing).
const TEST_SITE_KEY = '1x00000000000000000000BB';
const DUMMY_TOKEN = 'XXXX.DUMMY.TOKEN.XXXX';

function Probe(): ReactNode {
  const { mountCaptcha, captchaToken, resetCaptcha } = useTurnstile(TEST_SITE_KEY);
  return (
    <div>
      <div ref={mountCaptcha} />
      <output>{captchaToken ?? 'aucun'}</output>
      <button type="button" onClick={resetCaptcha}>
        reset
      </button>
    </div>
  );
}

afterEach(() => {
  cleanup();
  delete window.turnstile;
});

describe('useTurnstile', () => {
  it('charge le script, rend le widget « interaction-only » et récupère le jeton ; reset l’efface', async () => {
    let onToken: ((t: string) => void) | undefined;
    const reset = vi.fn();
    const appended = vi.spyOn(document.head, 'appendChild').mockImplementation((node) => {
      window.turnstile = {
        render: (_el, opts) => {
          expect(opts).toMatchObject({
            sitekey: TEST_SITE_KEY,
            size: 'flexible',
            appearance: 'interaction-only',
          });
          onToken = opts.callback;
          return 'w1';
        },
        reset,
        remove: vi.fn(),
      };
      queueMicrotask(() => {
        (node as HTMLScriptElement).onload?.(new Event('load'));
      });
      return node;
    });
    render(<Probe />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(appended).toHaveBeenCalled();
    act(() => {
      onToken?.(DUMMY_TOKEN);
    });
    expect(screen.getByRole('status').textContent).toBe(DUMMY_TOKEN);
    act(() => {
      screen.getByRole('button').click();
    });
    expect(screen.getByRole('status').textContent).toBe('aucun');
    expect(reset).toHaveBeenCalledWith('w1');
    appended.mockRestore();
  });

  it('script refusé une fois (réseau) : il est rechargé seul, le jeton arrive sans recharger la page', async () => {
    vi.useFakeTimers();
    let loads = 0;
    const appended = vi.spyOn(document.head, 'appendChild').mockImplementation((node) => {
      loads += 1;
      const failed = loads === 1;
      if (!failed) {
        window.turnstile = {
          render: (_el, opts) => {
            opts.callback(DUMMY_TOKEN);
            return 'w1';
          },
          reset: vi.fn(),
          remove: vi.fn(),
        };
      }
      queueMicrotask(() => {
        const script = node as HTMLScriptElement;
        if (failed) script.onerror?.(new Event('error'));
        else script.onload?.(new Event('load'));
      });
      return node;
    });
    vi.resetModules();
    const fresh = await import('./use-turnstile');
    function FreshProbe(): ReactNode {
      const { mountCaptcha, captchaToken } = fresh.useTurnstile(TEST_SITE_KEY);
      return (
        <div>
          <div ref={mountCaptcha} />
          <output>{captchaToken ?? 'aucun'}</output>
        </div>
      );
    }
    const view = render(<FreshProbe />);
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(screen.getByRole('status').textContent).toBe('aucun');
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(loads).toBe(2);
    expect(screen.getByRole('status').textContent).toBe(DUMMY_TOKEN);
    view.unmount();
    appended.mockRestore();
    vi.useRealTimers();
  });

  it('page quittée pendant l’attente : plus aucun rechargement', async () => {
    vi.useFakeTimers();
    let loads = 0;
    const appended = vi.spyOn(document.head, 'appendChild').mockImplementation((node) => {
      loads += 1;
      queueMicrotask(() => {
        (node as HTMLScriptElement).onerror?.(new Event('error'));
      });
      return node;
    });
    vi.resetModules();
    const fresh = await import('./use-turnstile');
    function FreshProbe(): ReactNode {
      const { mountCaptcha } = fresh.useTurnstile(TEST_SITE_KEY);
      return <div ref={mountCaptcha} />;
    }
    const view = render(<FreshProbe />);
    await act(() => vi.advanceTimersByTimeAsync(0));
    view.unmount();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(loads).toBe(1);
    appended.mockRestore();
    vi.useRealTimers();
  });
});
