import { randomBytes, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

export type Platform = "discord" | "fluxer" | "mooted";
export interface ServerRow {
  platform: Platform;
  guild_id: string;
  name: string;
  group_id: string | null;
  linked_at: number | null;
}

export interface ChannelRow {
  platform: Platform;
  guild_id: string;
  channel_id: string;
  name: string;
  can_view: boolean;
  can_send: boolean;
}

export interface ChannelPairRow {
  pair_id: string;
  group_id: string;
  platform: Platform;
  guild_id: string;
  channel_id: string;
  channel_name: string;
}

export interface ChannelSyncInput {
  channel_id: string;
  name: string;
  can_view: boolean;
  can_send: boolean;
}

export interface WebhookRow {
  platform: Platform;
  guild_id: string;
  channel_id: string;
  webhook_id: string;
  token: string;
}

export interface LinkResult {
  status: "ok" | "invalid" | "expired" | "self" | "already_linked";
  groupId?: string;
  otherName?: string;
  otherPlatform?: Platform;
}

export interface UnlinkResult {
  unlinked: boolean;
  remaining: number;
}

export interface PairChannelView {
  platform: Platform;
  guild_id: string;
  channel_id: string;
  channel_name: string;
}

export interface PairGroupView {
  pairId: string;
  channels: PairChannelView[];
}

export interface ServerStatus {
  linked: boolean;
  servers: { platform: Platform; guild_id: string; name: string }[];
  pairs: PairGroupView[];
}

export interface StoreOptions {
  now?: () => number;
  codeTtlMs?: number;
}

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const DEFAULT_LINK_CODE_TTL_MS = 5 * 60 * 1000;

function normalizeName(name: string): string {
  return name.trim().replace(/^#+/, "").trim().toLowerCase();
}

function generateCode(length = 6): string {
  const bytes = randomBytes(length);
  let code = "";
  for (let i = 0; i < length; i++) code += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return code;
}

function serverKey(platform: string, guildId: string): string {
  return `${platform}:${guildId}`;
}

export function openDatabase(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec("PRAGMA foreign_keys = ON");
  return db;
}

export class Store {
  private readonly now: () => number;
  private readonly codeTtlMs: number;

  constructor(
    private readonly db: DatabaseSync,
    options: StoreOptions = {},
  ) {
    this.now = options.now ?? (() => Date.now());
    this.codeTtlMs = options.codeTtlMs ?? DEFAULT_LINK_CODE_TTL_MS;
    this.init();
  }

  static open(path: string, options: StoreOptions = {}): Store {
    return new Store(openDatabase(path), options);
  }

  close(): void {
    this.db.close();
  }

  init(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS servers (
        platform TEXT NOT NULL,
        guild_id TEXT NOT NULL,
        name TEXT NOT NULL DEFAULT '',
        group_id TEXT,
        linked_at INTEGER,
        PRIMARY KEY (platform, guild_id)
      );
      CREATE TABLE IF NOT EXISTS link_codes (
        code TEXT PRIMARY KEY,
        platform TEXT NOT NULL,
        guild_id TEXT NOT NULL,
        guild_name TEXT NOT NULL DEFAULT '',
        created_by TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS channel_pairs (
        pair_id TEXT NOT NULL,
        group_id TEXT NOT NULL,
        platform TEXT NOT NULL,
        guild_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        channel_name TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (platform, guild_id, channel_id)
      );
      CREATE INDEX IF NOT EXISTS idx_channel_pairs_pair ON channel_pairs(pair_id);
      CREATE INDEX IF NOT EXISTS idx_channel_pairs_channel ON channel_pairs(platform, channel_id);
      CREATE INDEX IF NOT EXISTS idx_channel_pairs_group ON channel_pairs(group_id);
      CREATE TABLE IF NOT EXISTS channels (
        platform TEXT NOT NULL,
        guild_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        name TEXT NOT NULL,
        can_view INTEGER NOT NULL DEFAULT 1,
        can_send INTEGER NOT NULL DEFAULT 1,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (platform, guild_id, channel_id)
      );
      CREATE TABLE IF NOT EXISTS unpaired_channels (
        platform TEXT NOT NULL,
        guild_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        PRIMARY KEY (platform, guild_id, channel_id)
      );
      CREATE TABLE IF NOT EXISTS webhooks (
        platform TEXT NOT NULL,
        guild_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        webhook_id TEXT NOT NULL,
        token TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (platform, guild_id, channel_id)
      );
    `);
  }

  private tx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Ignore rollback errors.
      }
      throw error;
    }
  }

  private cleanupExpiredCodes(now = this.now()): void {
    this.db.prepare("DELETE FROM link_codes WHERE expires_at <= ?").run(now);
  }

  // Remove expired codes. Call periodically so old codes do not stay in the database.
  cleanupExpiredCodesNow(): number {
    const now = this.now();
    const result = this.db.prepare("DELETE FROM link_codes WHERE expires_at <= ?").run(now);
    return Number(result.changes ?? 0);
  }

  createLinkCode(input: {
    platform: Platform;
    guildId: string;
    guildName?: string;
    createdBy?: string;
    ttlMs?: number;
  }): { code: string; expiresAt: number } {
    return this.tx(() => {
      const now = this.now();
      this.cleanupExpiredCodes(now);
      const guildName = input.guildName ?? "";
      this.ensureServer(input.platform, input.guildId, guildName, now);
      const ttlMs = input.ttlMs ?? this.codeTtlMs;
      const expiresAt = now + ttlMs;
      let code = "";
      for (let attempt = 0; attempt < 20; attempt++) {
        const candidate = generateCode();
        const existing = this.db.prepare("SELECT code FROM link_codes WHERE code = ?").get(candidate);
        if (!existing) {
          code = candidate;
          break;
        }
      }
      if (!code) throw new Error("could not create a unique link code");
      this.db
        .prepare(
          "INSERT INTO link_codes (code, platform, guild_id, guild_name, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .run(code, input.platform, input.guildId, guildName, input.createdBy ?? "", now, expiresAt);
      return { code, expiresAt };
    });
  }

  redeemLinkCode(input: {
    code: string;
    platform: Platform;
    guildId: string;
    guildName?: string;
  }): LinkResult {
    const code = input.code.trim().toUpperCase();
    return this.tx(() => {
      const now = this.now();
      const row = this.db.prepare("SELECT * FROM link_codes WHERE code = ?").get(code) as
        | {
            code: string;
            platform: Platform;
            guild_id: string;
            guild_name: string;
            expires_at: number;
          }
        | undefined;
      if (!row) return { status: "invalid" };
      if (row.expires_at <= now) {
        this.db.prepare("DELETE FROM link_codes WHERE code = ?").run(code);
        return { status: "expired" };
      }
      if (row.platform === input.platform && row.guild_id === input.guildId) {
        return { status: "self" };
      }

      // A code works once. Delete it before changing any link state.
      this.db.prepare("DELETE FROM link_codes WHERE code = ?").run(code);

      const guildName = input.guildName ?? "";
      this.ensureServer(row.platform, row.guild_id, row.guild_name, now);
      this.ensureServer(input.platform, input.guildId, guildName, now);
      const a = this.getServer(row.platform, row.guild_id)!;
      const b = this.getServer(input.platform, input.guildId)!;

      let groupId: string;
      if (a.group_id && b.group_id && a.group_id === b.group_id) {
        return {
          status: "already_linked",
          groupId: a.group_id,
          otherName: a.name || row.guild_name,
          otherPlatform: row.platform,
        };
      } else if (!a.group_id && !b.group_id) {
        groupId = randomUUID();
        this.setServerGroup(a.platform, a.guild_id, groupId, now);
        this.setServerGroup(b.platform, b.guild_id, groupId, now);
      } else if (a.group_id && !b.group_id) {
        groupId = a.group_id;
        this.setServerGroup(b.platform, b.guild_id, groupId, now);
      } else if (!a.group_id && b.group_id) {
        groupId = b.group_id;
        this.setServerGroup(a.platform, a.guild_id, groupId, now);
      } else {
        // Both servers are already in groups: merge the two groups.
        groupId = a.group_id!;
        const other = b.group_id!;
        this.db.prepare("UPDATE servers SET group_id = ? WHERE group_id = ?").run(groupId, other);
        this.db.prepare("UPDATE channel_pairs SET group_id = ? WHERE group_id = ?").run(groupId, other);
      }

      this.autoPairGroupInternal(groupId, now);
      return {
        status: "ok",
        groupId,
        otherName: a.name || row.guild_name,
        otherPlatform: row.platform,
      };
    });
  }

  unlinkServer(platform: Platform, guildId: string): UnlinkResult {
    return this.tx(() => {
      const server = this.getServer(platform, guildId);
      if (!server || !server.group_id) return { unlinked: false, remaining: 0 };
      const groupId = server.group_id;

      this.db
        .prepare("DELETE FROM channel_pairs WHERE platform = ? AND guild_id = ?")
        .run(platform, guildId);
      this.db
        .prepare("DELETE FROM unpaired_channels WHERE platform = ? AND guild_id = ?")
        .run(platform, guildId);
      this.db
        .prepare("UPDATE servers SET group_id = NULL, linked_at = NULL WHERE platform = ? AND guild_id = ?")
        .run(platform, guildId);

      this.cleanupPairs(groupId);
      const remaining = (
        this.db.prepare("SELECT COUNT(*) AS count FROM servers WHERE group_id = ?").get(groupId) as {
          count: number;
        }
      ).count;

      if (remaining < 2) {
        this.db.prepare("UPDATE servers SET group_id = NULL, linked_at = NULL WHERE group_id = ?").run(groupId);
        this.db.prepare("DELETE FROM channel_pairs WHERE group_id = ?").run(groupId);
        return { unlinked: true, remaining: 0 };
      }
      return { unlinked: true, remaining };
    });
  }

  // Bot removed from a server or community: drop its channels, pairs and link.
  removeServer(platform: Platform, guildId: string): void {
    this.unlinkServer(platform, guildId);
    this.tx(() => {
      this.db.prepare("DELETE FROM channels WHERE platform = ? AND guild_id = ?").run(platform, guildId);
      this.db.prepare("DELETE FROM webhooks WHERE platform = ? AND guild_id = ?").run(platform, guildId);
      this.db.prepare("DELETE FROM servers WHERE platform = ? AND guild_id = ?").run(platform, guildId);
    });
  }

  // Per-channel relay webhook cache (Discord and Fluxer).
  getWebhook(platform: Platform, guildId: string, channelId: string): WebhookRow | undefined {
    return this.db
      .prepare(
        "SELECT platform, guild_id, channel_id, webhook_id, token FROM webhooks WHERE platform = ? AND guild_id = ? AND channel_id = ?",
      )
      .get(platform, guildId, channelId) as WebhookRow | undefined;
  }

  saveWebhook(input: {
    platform: Platform;
    guildId: string;
    channelId: string;
    webhookId: string;
    token: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO webhooks (platform, guild_id, channel_id, webhook_id, token, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(platform, guild_id, channel_id)
         DO UPDATE SET webhook_id = excluded.webhook_id, token = excluded.token, updated_at = excluded.updated_at`,
      )
      .run(input.platform, input.guildId, input.channelId, input.webhookId, input.token, this.now());
  }

  deleteWebhook(platform: Platform, guildId: string, channelId: string): void {
    this.db
      .prepare("DELETE FROM webhooks WHERE platform = ? AND guild_id = ? AND channel_id = ?")
      .run(platform, guildId, channelId);
  }

  syncChannels(input: {
    platform: Platform;
    guildId: string;
    guildName?: string;
    channels: ChannelSyncInput[];
  }): void {
    this.tx(() => {
      const now = this.now();
      this.ensureServer(input.platform, input.guildId, input.guildName ?? "", now);
      this.db
        .prepare("DELETE FROM channels WHERE platform = ? AND guild_id = ?")
        .run(input.platform, input.guildId);
      const insert = this.db.prepare(
        "INSERT OR REPLACE INTO channels (platform, guild_id, channel_id, name, can_view, can_send, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      );
      for (const channel of input.channels) {
        insert.run(
          input.platform,
          input.guildId,
          channel.channel_id,
          normalizeName(channel.name),
          channel.can_view ? 1 : 0,
          channel.can_send ? 1 : 0,
          now,
        );
      }
      const server = this.getServer(input.platform, input.guildId);
      if (server?.group_id) this.autoPairGroupInternal(server.group_id, now);
    });
  }

  getServer(platform: Platform, guildId: string): ServerRow | undefined {
    return this.db
      .prepare("SELECT platform, guild_id, name, group_id, linked_at FROM servers WHERE platform = ? AND guild_id = ?")
      .get(platform, guildId) as ServerRow | undefined;
  }

  getChannelsForGuild(platform: Platform, guildId: string): ChannelRow[] {
    const rows = this.db
      .prepare(
        "SELECT platform, guild_id, channel_id, name, can_view, can_send FROM channels WHERE platform = ? AND guild_id = ? ORDER BY name",
      )
      .all(platform, guildId) as (Omit<ChannelRow, "can_view" | "can_send"> & {
      can_view: number;
      can_send: number;
    })[];
    return rows.map((row) => ({
      ...row,
      can_view: row.can_view === 1,
      can_send: row.can_send === 1,
    }));
  }

  getChannel(platform: Platform, guildId: string, channelId: string): ChannelRow | undefined {
    const row = this.db
      .prepare(
        "SELECT platform, guild_id, channel_id, name, can_view, can_send FROM channels WHERE platform = ? AND guild_id = ? AND channel_id = ?",
      )
      .get(platform, guildId, channelId) as
      | (Omit<ChannelRow, "can_view" | "can_send"> & { can_view: number; can_send: number })
      | undefined;
    if (!row) return undefined;
    return { ...row, can_view: row.can_view === 1, can_send: row.can_send === 1 };
  }

  findChannelsByName(
    groupId: string,
    name: string,
    exclude: { platform: Platform; guildId: string },
  ): ChannelRow[] {
    const target = normalizeName(name);
    const rows = this.db
      .prepare(
        `SELECT c.platform, c.guild_id, c.channel_id, c.name, c.can_view, c.can_send
         FROM channels c JOIN servers s ON s.platform = c.platform AND s.guild_id = c.guild_id
         WHERE s.group_id = ? AND c.can_view = 1 AND c.can_send = 1
           AND lower(trim(c.name)) = ?
           AND NOT (c.platform = ? AND c.guild_id = ?)
         ORDER BY c.platform, c.guild_id`,
      )
      .all(groupId, target, exclude.platform, exclude.guildId) as (Omit<ChannelRow, "can_view" | "can_send"> & {
      can_view: number;
      can_send: number;
    })[];
    return rows.map((row) => ({ ...row, can_view: row.can_view === 1, can_send: row.can_send === 1 }));
  }

  pairChannels(
    groupId: string,
    local: { platform: Platform; guild_id: string; channel_id: string; name: string },
    targets: { platform: Platform; guild_id: string; channel_id: string; name: string }[],
  ): string {
    return this.tx(() => {
      const now = this.now();
      const unique = new Map<string, typeof local>();
      const add = (channel: typeof local) => {
        unique.set(serverKey(channel.platform, channel.guild_id) + ":" + channel.channel_id, channel);
      };
      add(local);
      for (const target of targets) {
        if (target.platform === local.platform && target.guild_id === local.guild_id) continue;
        add(target);
      }
      const channels = [...unique.values()];
      if (channels.length < 2) return "";

      const pairIds: string[] = [];
      for (const channel of channels) {
        const row = this.db
          .prepare("SELECT pair_id FROM channel_pairs WHERE platform = ? AND guild_id = ? AND channel_id = ?")
          .get(channel.platform, channel.guild_id, channel.channel_id) as { pair_id: string } | undefined;
        if (row && !pairIds.includes(row.pair_id)) pairIds.push(row.pair_id);
      }
      const pairId = pairIds[0] ?? randomUUID();
      for (const other of pairIds.slice(1)) this.mergePairInto(other, pairId);

      const upsert = this.db.prepare(
        `INSERT INTO channel_pairs (pair_id, group_id, platform, guild_id, channel_id, channel_name)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(platform, guild_id, channel_id)
         DO UPDATE SET pair_id = excluded.pair_id, group_id = excluded.group_id, channel_name = excluded.channel_name`,
      );
      for (const channel of channels) {
        upsert.run(
          pairId,
          groupId,
          channel.platform,
          channel.guild_id,
          channel.channel_id,
          normalizeName(channel.name),
        );
        this.db
          .prepare("DELETE FROM unpaired_channels WHERE platform = ? AND guild_id = ? AND channel_id = ?")
          .run(channel.platform, channel.guild_id, channel.channel_id);
      }
      void now;
      return pairId;
    });
  }

  unpairChannel(platform: Platform, guildId: string, channelId: string): boolean {
    return this.tx(() => {
      const row = this.db
        .prepare(
          "SELECT pair_id FROM channel_pairs WHERE platform = ? AND guild_id = ? AND channel_id = ?",
        )
        .get(platform, guildId, channelId) as { pair_id: string } | undefined;
      if (!row) return false;

      this.db
        .prepare("DELETE FROM channel_pairs WHERE platform = ? AND guild_id = ? AND channel_id = ?")
        .run(platform, guildId, channelId);
      this.db
        .prepare("INSERT OR IGNORE INTO unpaired_channels (platform, guild_id, channel_id) VALUES (?, ?, ?)")
        .run(platform, guildId, channelId);

      // If only one server is left in the pair, remove the pair too.
      const rows = this.db
        .prepare("SELECT platform, guild_id FROM channel_pairs WHERE pair_id = ?")
        .all(row.pair_id) as { platform: string; guild_id: string }[];
      const servers = new Set(rows.map((r) => serverKey(r.platform, r.guild_id)));
      if (servers.size < 2) {
        this.db.prepare("DELETE FROM channel_pairs WHERE pair_id = ?").run(row.pair_id);
      }
      return true;
    });
  }

  getRelayTargets(platform: Platform, channelId: string): PairChannelView[] {
    return this.db
      .prepare(
        `SELECT cp2.platform, cp2.guild_id, cp2.channel_id, cp2.channel_name
         FROM channel_pairs cp1
         JOIN channel_pairs cp2 ON cp1.pair_id = cp2.pair_id
         WHERE cp1.platform = ? AND cp1.channel_id = ?
           AND NOT (cp2.platform = cp1.platform AND cp2.channel_id = cp1.channel_id)`,
      )
      .all(platform, channelId) as unknown as PairChannelView[];
  }

  getStatus(platform: Platform, guildId: string): ServerStatus {
    const server = this.getServer(platform, guildId);
    if (!server || !server.group_id) return { linked: false, servers: [], pairs: [] };
    const groupId = server.group_id;
    const servers = this.db
      .prepare("SELECT platform, guild_id, name FROM servers WHERE group_id = ? ORDER BY platform, name")
      .all(groupId) as { platform: Platform; guild_id: string; name: string }[];

    const pairIds = this.db
      .prepare("SELECT DISTINCT pair_id FROM channel_pairs WHERE platform = ? AND guild_id = ?")
      .all(platform, guildId) as { pair_id: string }[];
    const pairs: PairGroupView[] = [];
    for (const { pair_id } of pairIds) {
      const channels = this.db
        .prepare(
          "SELECT platform, guild_id, channel_id, channel_name FROM channel_pairs WHERE pair_id = ? ORDER BY platform, guild_id, channel_name",
        )
        .all(pair_id) as unknown as PairChannelView[];
      pairs.push({ pairId: pair_id, channels });
    }
    return { linked: true, servers, pairs };
  }

  private ensureServer(platform: Platform, guildId: string, name: string, now: number): void {
    this.db
      .prepare(
        `INSERT INTO servers (platform, guild_id, name, group_id, linked_at)
         VALUES (?, ?, ?, NULL, NULL)
         ON CONFLICT(platform, guild_id) DO UPDATE SET
           name = CASE WHEN excluded.name <> '' THEN excluded.name ELSE servers.name END`,
      )
      .run(platform, guildId, name);
    void now;
  }

  private setServerGroup(platform: Platform, guildId: string, groupId: string, now: number): void {
    this.db
      .prepare("UPDATE servers SET group_id = ?, linked_at = ? WHERE platform = ? AND guild_id = ?")
      .run(groupId, now, platform, guildId);
  }

  private mergePairInto(from: string, to: string): void {
    if (from === to) return;
    this.db.prepare("UPDATE channel_pairs SET pair_id = ? WHERE pair_id = ?").run(to, from);
  }

  private cleanupPairs(groupId: string): void {
    const rows = this.db
      .prepare(
        "SELECT pair_id, platform, guild_id FROM channel_pairs WHERE group_id = ?",
      )
      .all(groupId) as { pair_id: string; platform: string; guild_id: string }[];
    const byPair = new Map<string, Set<string>>();
    for (const row of rows) {
      const set = byPair.get(row.pair_id) ?? new Set<string>();
      set.add(serverKey(row.platform, row.guild_id));
      byPair.set(row.pair_id, set);
    }
    for (const [pairId, servers] of byPair) {
      if (servers.size < 2) this.db.prepare("DELETE FROM channel_pairs WHERE pair_id = ?").run(pairId);
    }
  }

  // Auto-pair channels with the same name across servers in a group.
  // Channels explicitly unpaired stay unpaired. Channels already paired with a different name stay as they are.
  private autoPairGroupInternal(groupId: string, now: number): void {
    const rows = this.db
      .prepare(
        `SELECT c.platform, c.guild_id, c.channel_id, c.name, cp.pair_id AS pair_id
         FROM channels c
         JOIN servers s ON s.platform = c.platform AND s.guild_id = c.guild_id
         LEFT JOIN channel_pairs cp
           ON cp.platform = c.platform AND cp.guild_id = c.guild_id AND cp.channel_id = c.channel_id
         WHERE s.group_id = ? AND c.can_view = 1 AND c.can_send = 1
           AND NOT EXISTS (
             SELECT 1 FROM unpaired_channels u
             WHERE u.platform = c.platform AND u.guild_id = c.guild_id AND u.channel_id = c.channel_id
           )
         ORDER BY c.platform, c.guild_id, c.channel_id`,
      )
      .all(groupId) as {
      platform: Platform;
      guild_id: string;
      channel_id: string;
      name: string;
      pair_id: string | null;
    }[];

    const byName = new Map<string, typeof rows>();
    for (const row of rows) {
      const name = normalizeName(row.name);
      if (!name) continue;
      const list = byName.get(name) ?? [];
      list.push(row);
      byName.set(name, list);
    }

    const upsert = this.db.prepare(
      `INSERT INTO channel_pairs (pair_id, group_id, platform, guild_id, channel_id, channel_name)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(platform, guild_id, channel_id)
       DO UPDATE SET pair_id = excluded.pair_id, group_id = excluded.group_id, channel_name = excluded.channel_name`,
    );

    for (const [name, members] of byName) {
      const pairIds = [...new Set(members.map((m) => m.pair_id).filter((id): id is string => !!id))];
      const matchingPairs: string[] = [];
      for (const pairId of pairIds) {
        const pairRows = this.db
          .prepare("SELECT channel_name FROM channel_pairs WHERE pair_id = ?")
          .all(pairId) as { channel_name: string }[];
        if (pairRows.length && pairRows.every((r) => normalizeName(r.channel_name) === name)) {
          matchingPairs.push(pairId);
        }
      }

      const unpairedRows = members.filter((m) => !m.pair_id);
      if (matchingPairs.length) {
        const target = matchingPairs[0];
        for (const other of matchingPairs.slice(1)) this.mergePairInto(other, target);
        const existing = this.db
          .prepare("SELECT platform, guild_id FROM channel_pairs WHERE pair_id = ?")
          .all(target) as { platform: Platform; guild_id: string }[];
        const servers = new Set(existing.map((r) => serverKey(r.platform, r.guild_id)));
        for (const row of unpairedRows) {
          const key = serverKey(row.platform, row.guild_id);
          if (servers.has(key)) continue;
          upsert.run(target, groupId, row.platform, row.guild_id, row.channel_id, name);
          servers.add(key);
        }
      } else {
        // Pair unpaired same-name channels, one per server, when at least two servers match.
        const chosen: typeof rows = [];
        const servers = new Set<string>();
        for (const row of unpairedRows) {
          const key = serverKey(row.platform, row.guild_id);
          if (servers.has(key)) continue;
          servers.add(key);
          chosen.push(row);
        }
        if (servers.size < 2) continue;
        const target = randomUUID();
        for (const row of chosen) {
          upsert.run(target, groupId, row.platform, row.guild_id, row.channel_id, name);
        }
      }
    }
    void now;
  }
}
