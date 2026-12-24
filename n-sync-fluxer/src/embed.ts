import { buildRelayEmbed } from "./core.js";
import type { RelayEmbed, RelayEmbedOptions, RelayPayload } from "./core.js";

export interface FluxerRelayEmbedOptions {
  // File name of an uploaded image attachment. The embed shows it as attachment://<name>.
  uploadedImageName?: string;
  // Extra lines for attachments that could not be copied.
  extraLines?: string[];
}

export function buildFluxerRelayEmbed(
  payload: RelayPayload,
  options: FluxerRelayEmbedOptions = {},
): RelayEmbed {
  const embedOptions: RelayEmbedOptions = {};
  if (options.uploadedImageName) embedOptions.imageUrl = `attachment://${options.uploadedImageName}`;
  if (options.extraLines?.length) embedOptions.extraLines = options.extraLines;
  return buildRelayEmbed(payload, embedOptions);
}

export interface FluxerAvatarEndpoints {
  media?: string;
  staticCdn?: string;
}

const DEFAULT_MEDIA = "https://fluxerusercontent.com";
const DEFAULT_STATIC_CDN = "https://fluxerstatic.com";
const DEFAULT_AVATAR_COUNT = 6n;

// Build a Fluxer avatar URL from a user id and avatar hash. Use the Fluxer default avatar when
// the user has no avatar.
export function fluxerAvatarUrl(
  userId: string,
  avatar: string | null | undefined,
  endpoints: FluxerAvatarEndpoints = {},
): string {
  const media = (endpoints.media || DEFAULT_MEDIA).replace(/\/+$/, "");
  const staticCdn = (endpoints.staticCdn || DEFAULT_STATIC_CDN).replace(/\/+$/, "");
  const hash = (avatar ?? "").trim();
  if (hash) {
    const animated = hash.startsWith("a_");
    const clean = animated ? hash.slice(2) : hash;
    return `${media}/avatars/${encodeURIComponent(userId)}/${encodeURIComponent(clean)}.${animated ? "gif" : "png"}?size=128`;
  }
  let index = 0;
  try {
    index = Number(BigInt(userId) % DEFAULT_AVATAR_COUNT);
  } catch {
    index = 0;
  }
  return `${staticCdn}/avatars/${index}.png`;
}
