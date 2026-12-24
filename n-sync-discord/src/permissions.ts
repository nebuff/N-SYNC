import { PermissionFlagsBits } from "discord.js";

export interface DiscordPermissionLike {
  has(bit: bigint): boolean;
}

// Manage Server check for a Discord member: owner, Administrator or Manage Guild.
export function canManageGuild(permissions: DiscordPermissionLike | null | undefined, isOwner = false): boolean {
  if (isOwner) return true;
  if (!permissions) return false;
  return (
    permissions.has(PermissionFlagsBits.ManageGuild) || permissions.has(PermissionFlagsBits.Administrator)
  );
}

// Relayed webhook messages need Manage Webhooks in the target channel.
export function canManageWebhooks(permissions: DiscordPermissionLike | null | undefined): boolean {
  if (!permissions) return false;
  return (
    permissions.has(PermissionFlagsBits.ManageWebhooks) || permissions.has(PermissionFlagsBits.Administrator)
  );
}

export function canViewAndSend(permissions: DiscordPermissionLike | null | undefined): {
  canView: boolean;
  canSend: boolean;
} {
  if (!permissions) return { canView: false, canSend: false };
  const canView =
    permissions.has(PermissionFlagsBits.ViewChannel) || permissions.has(PermissionFlagsBits.Administrator);
  if (!canView) return { canView: false, canSend: false };
  const canSend =
    permissions.has(PermissionFlagsBits.SendMessages) || permissions.has(PermissionFlagsBits.Administrator);
  return { canView, canSend };
}
