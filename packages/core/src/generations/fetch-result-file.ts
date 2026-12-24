// Téléchargement d'un fichier généré. L'adresse vient de la charge du fournisseur : donnée externe, donc :
// https seulement, garde IP (`safeFetch` → `resolvePublicTarget`, anti-rebinding), AUCUNE redirection suivie, aucune clé envoyée,
// lecture en flux limitée en taille, type lu dans les premiers octets (jamais dans l'en-tête).
import type { ProviderCode } from '@pubeka/media';
import { safeFetch, type SafeFetchOptions } from '../analysis/safe-fetch';
import { MAX_IMAGE_BYTES, MAX_VIDEO_BYTES } from './generation-config';
import type { DownloadedFile, FileFetcher } from './ports';

/**
 * Hôtes autorisés par fournisseur. fal : les fichiers sont servis par `*.fal.media` (docs fal « Data retention » :
 * `https://v3b.fal.media/files/...`). Higgsfield : la documentation ne donne que `cdn.example.com`, aucun hôte n'est donc
 * imposé : garde IP seule. 🔶 À fixer pendant la preuve réelle.
 */
function hostAllowed(provider: ProviderCode, hostname: string): boolean {
  if (provider === 'fal') return hostname === 'fal.media' || hostname.endsWith('.fal.media');
  return true;
}

function startsWith(bytes: Uint8Array, at: number, signature: readonly number[]): boolean {
  return signature.every((b, i) => bytes[at + i] === b);
}

/** Type par les premiers octets : PNG, JPEG, WebP, MP4. Autre chose : `null`. */
export function sniffFile(
  bytes: Uint8Array,
): Pick<DownloadedFile, 'contentType' | 'ext' | 'kind'> | null {
  if (startsWith(bytes, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return { contentType: 'image/png', ext: 'png', kind: 'image' };
  }
  if (startsWith(bytes, 0, [0xff, 0xd8, 0xff]))
    return { contentType: 'image/jpeg', ext: 'jpg', kind: 'image' };
  if (
    startsWith(bytes, 0, [0x52, 0x49, 0x46, 0x46]) &&
    startsWith(bytes, 8, [0x57, 0x45, 0x42, 0x50])
  ) {
    return { contentType: 'image/webp', ext: 'webp', kind: 'image' };
  }
  if (startsWith(bytes, 4, [0x66, 0x74, 0x79, 0x70]))
    return { contentType: 'video/mp4', ext: 'mp4', kind: 'video' };
  return null;
}

export function createFileFetcher(
  options: Pick<SafeFetchOptions, 'resolve' | 'transport'> = {},
): FileFetcher {
  return async (rawUrl, policy) => {
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      return { ok: false, reason: 'invalid_url' };
    }
    if (url.protocol !== 'https:') return { ok: false, reason: 'not_https' };
    if (!hostAllowed(policy.provider, url.hostname))
      return { ok: false, reason: 'host_not_allowed' };

    const limit = policy.kind === 'video' ? MAX_VIDEO_BYTES : MAX_IMAGE_BYTES;
    try {
      const res = await safeFetch(url.toString(), {
        timeoutMs: policy.kind === 'video' ? 120_000 : 60_000,
        // Un octet de plus que la limite : si on l'atteint, le fichier est trop gros (la lecture s'arrête là).
        maxBytes: limit + 1,
        maxRedirects: 0,
        ...options,
      });
      if (res.status !== 200) return { ok: false, reason: 'bad_status' };
      if (res.truncated || res.body.length > limit) return { ok: false, reason: 'too_large' };
      const type = sniffFile(res.body);
      if (type === null) return { ok: false, reason: 'unsupported_type' };
      if (type.kind !== policy.kind) return { ok: false, reason: 'unexpected_kind' };
      return { ok: true, file: { bytes: res.body, ...type } };
    } catch {
      // Adresse non publique, redirection, délai, connexion : un refus neutre, jamais le texte de l'erreur.
      return { ok: false, reason: 'unreachable' };
    }
  };
}
