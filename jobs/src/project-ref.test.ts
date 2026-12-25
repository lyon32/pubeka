import { describe, expect, it, vi } from 'vitest';
import { resolveProjectRef, STAGING_PROJECT_REF } from './project-ref';

const PRODUCTION_PROJECT_REF = 'proj_wnjyspfoeknisnyzygkj';

describe('projet Trigger.dev de trigger.config.ts', () => {
  it('variable présente : elle est utilisée', () => {
    expect(resolveProjectRef('proj_autreprojet123456')).toBe('proj_autreprojet123456');
  });

  it('variable absente ou vide (indexation distante) : projet de préproduction, sans lever', () => {
    expect(resolveProjectRef(undefined)).toBe(STAGING_PROJECT_REF);
    expect(resolveProjectRef('')).toBe(STAGING_PROJECT_REF);
    expect(resolveProjectRef('  ')).toBe(STAGING_PROJECT_REF);
  });

  it('la production n est jamais la valeur par défaut', () => {
    expect(STAGING_PROJECT_REF).not.toBe(PRODUCTION_PROJECT_REF);
    expect(resolveProjectRef(undefined)).not.toBe(PRODUCTION_PROJECT_REF);
  });
});

describe('trigger.config.ts', () => {
  it('se charge sans TRIGGER_PROJECT_REF et ne lève pas', async () => {
    const saved = process.env.TRIGGER_PROJECT_REF;
    delete process.env.TRIGGER_PROJECT_REF;
    try {
      const config = (await import('../trigger.config')).default;
      expect(config.project).toBe(STAGING_PROJECT_REF);
    } finally {
      if (saved !== undefined) process.env.TRIGGER_PROJECT_REF = saved;
    }
  });

  it('ne charge pas le SDK Trigger.dev (environ 500 fichiers, plusieurs secondes sous Windows)', async () => {
    const sdkLoaded = vi.fn();
    vi.resetModules();
    vi.doMock('@trigger.dev/sdk', () => {
      sdkLoaded();
      return { defineConfig: <T>(config: T): T => config };
    });
    try {
      await import('../trigger.config');
      expect(sdkLoaded).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock('@trigger.dev/sdk');
      vi.resetModules();
    }
  });
});
