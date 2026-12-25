import { describe, expect, it } from 'vitest';
import { inspectImage, sniffImage, transparentShare } from './inspect';
import { fakeCutout, solidScene } from './render-helpers.test-util';

describe('inspection d’une image non fiable', () => {
  it('le type se lit dans les premiers octets, pas ailleurs', async () => {
    expect(sniffImage(await solidScene(8, 8))).toBe('png');
    expect(sniffImage(new TextEncoder().encode('<svg onload=alert(1)>'))).toBeNull();
    expect(await inspectImage(new TextEncoder().encode('pas une image'))).toBeNull();
  });

  it('un PNG tronqué est refusé', async () => {
    const png = await solidScene(64, 64);
    expect(await inspectImage(png.slice(0, 40))).toBeNull();
  });

  it('un détourage a des pixels transparents, un aplat n’en a pas', async () => {
    expect(await transparentShare(await fakeCutout(200, 200, 80))).toBeGreaterThan(0.01);
    expect(await transparentShare(await solidScene(64, 64))).toBe(0);
    expect(await inspectImage(await fakeCutout(50, 40))).toMatchObject({
      kind: 'png',
      width: 50,
      height: 40,
      hasAlpha: true,
    });
  });
});
