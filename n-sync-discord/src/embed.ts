import { buildRelayEmbed } from "./core.js";
import type { RelayEmbed, RelayEmbedOptions, RelayPayload } from "./core.js";

export interface DiscordRelayEmbedOptions {
  // File name of an uploaded image attachment. The embed shows it as attachment://<name>.
  uploadedImageName?: string;
  // Extra lines for attachments that could not be copied.
  extraLines?: string[];
}

export function buildDiscordRelayEmbed(
  payload: RelayPayload,
  options: DiscordRelayEmbedOptions = {},
): RelayEmbed {
  const embedOptions: RelayEmbedOptions = {};
  if (options.uploadedImageName) embedOptions.imageUrl = `attachment://${options.uploadedImageName}`;
  if (options.extraLines?.length) embedOptions.extraLines = options.extraLines;
  return buildRelayEmbed(payload, embedOptions);
}
