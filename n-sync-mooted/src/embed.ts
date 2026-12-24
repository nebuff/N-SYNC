import { buildRelayEmbed, isHttpUrl, isImageAttachment } from "./core.js";
import type { RelayEmbed, RelayPayload } from "./core.js";

// Mooted cannot upload attachments, so the embed image uses the origin image URL directly.
// Mooted requires image and icon URLs to be HTTPS.
export function buildMootedRelayEmbed(payload: RelayPayload): RelayEmbed {
  const firstImage = payload.attachments.find(isImageAttachment);
  const imageUrl = firstImage && isHttpUrl(firstImage.url) && firstImage.url.startsWith("https://")
    ? firstImage.url
    : null;
  const embed = buildRelayEmbed(payload, { imageUrl });
  if (embed.author.icon_url && !embed.author.icon_url.startsWith("https://")) {
    delete embed.author.icon_url;
  }
  if (embed.image && !embed.image.url.startsWith("https://")) {
    delete embed.image;
  }
  return embed;
}
