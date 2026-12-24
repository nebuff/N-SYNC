// Fluxer permission flags (docs.fluxer.com/http-api/permissions).
export const FLUXER_PERMISSIONS = {
  ADMINISTRATOR: 1n << 3n,
  MANAGE_GUILD: 1n << 5n,
  VIEW_CHANNEL: 1n << 10n,
  SEND_MESSAGES: 1n << 11n,
  ATTACH_FILES: 1n << 15n,
  MANAGE_WEBHOOKS: 1n << 29n,
} as const;

export interface FluxerRoleLike {
  id: string;
  permissions?: string | number | bigint | null;
}

export interface FluxerOverwriteLike {
  id: string;
  type: number; // 0 = role, 1 = member
  allow?: string | number | bigint | null;
  deny?: string | number | bigint | null;
}

function toBits(value: string | number | bigint | null | undefined): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number") return BigInt(Math.trunc(value));
  if (typeof value === "string" && value.trim()) {
    try {
      return BigInt(value.trim());
    } catch {
      return 0n;
    }
  }
  return 0n;
}

// Guild-level permission bits for a member. The owner has every permission.
export function computeFluxerGuildPermissions(input: {
  guildId: string;
  ownerId?: string | null;
  userId: string;
  roles: FluxerRoleLike[];
  memberRoleIds: string[];
}): bigint {
  if (input.ownerId && input.ownerId === input.userId) {
    return (1n << 64n) - 1n;
  }
  let bits = 0n;
  for (const role of input.roles) {
    if (role.id === input.guildId) bits |= toBits(role.permissions);
  }
  const memberRoles = new Set(input.memberRoleIds);
  for (const role of input.roles) {
    if (role.id !== input.guildId && memberRoles.has(role.id)) bits |= toBits(role.permissions);
  }
  return bits;
}

// Channel permission bits: guild bits with channel overwrites applied.
export function computeFluxerChannelPermissions(input: {
  guildId: string;
  ownerId?: string | null;
  userId: string;
  roles: FluxerRoleLike[];
  memberRoleIds: string[];
  overwrites?: FluxerOverwriteLike[];
  channelType?: number;
}): bigint {
  let bits = computeFluxerGuildPermissions(input);
  if ((bits & FLUXER_PERMISSIONS.ADMINISTRATOR) !== 0n) return bits;
  // Fluxer categories do not grant sends; only text-like channels matter for the bridge.
  if (input.channelType === 4 || input.channelType === 998 || input.channelType === 999) return 0n;

  let allow = 0n;
  let deny = 0n;
  const memberRoles = new Set(input.memberRoleIds);
  for (const overwrite of input.overwrites ?? []) {
    if (overwrite.type === 0) {
      if (overwrite.id === input.guildId) {
        allow |= toBits(overwrite.allow);
        deny |= toBits(overwrite.deny);
      } else if (memberRoles.has(overwrite.id)) {
        allow |= toBits(overwrite.allow);
        deny |= toBits(overwrite.deny);
      }
    } else if (overwrite.type === 1 && overwrite.id === input.userId) {
      allow |= toBits(overwrite.allow);
      deny |= toBits(overwrite.deny);
    }
  }
  bits &= ~deny;
  bits |= allow;
  return bits;
}

// Manage Server check for Fluxer: Manage Guild or Administrator.
export function canManageFluxer(permissionBits: bigint): boolean {
  return (
    (permissionBits & FLUXER_PERMISSIONS.MANAGE_GUILD) !== 0n ||
    (permissionBits & FLUXER_PERMISSIONS.ADMINISTRATOR) !== 0n
  );
}

// Relayed webhook messages need Manage Webhooks in the target channel.
export function canManageWebhooksFluxer(permissionBits: bigint): boolean {
  return (
    (permissionBits & FLUXER_PERMISSIONS.MANAGE_WEBHOOKS) !== 0n ||
    (permissionBits & FLUXER_PERMISSIONS.ADMINISTRATOR) !== 0n
  );
}

export function canViewAndSendFluxer(permissionBits: bigint): { canView: boolean; canSend: boolean } {
  const admin = (permissionBits & FLUXER_PERMISSIONS.ADMINISTRATOR) !== 0n;
  const canView = admin || (permissionBits & FLUXER_PERMISSIONS.VIEW_CHANNEL) !== 0n;
  const canSend = canView && (admin || (permissionBits & FLUXER_PERMISSIONS.SEND_MESSAGES) !== 0n);
  return { canView, canSend };
}
