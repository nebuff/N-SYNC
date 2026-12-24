# n/sync

n/sync links Discord, Fluxer, and Mooted servers so messages flow between paired channels.

It runs as three services:
- `n-sync-discord` — Discord bot and relay server
- `n-sync-fluxer` — Fluxer bot and relay server
- `n-sync-mooted` — Mooted bot and relay server

Each service talks to the others over HTTP relay endpoints.

## Quick start

1. Set the bot token for each platform you want to run.
2. Set `DB_PATH` to the same file for all services.
3. Start each service. Default ports are:
   - Discord: `3001`
   - Fluxer: `3002`
   - Mooted: `3003`

Example:

```bash
DB_PATH=/data/n-sync.db \
DISCORD_BOT_TOKEN=... \
FLUXER_BOT_TOKEN=... \
MOOTED_BOT_TOKEN=... \
n-sync-discord &
n-sync-fluxer &
n-sync-mooted &
```

Each service exposes a health endpoint:
- `http://localhost:3001/health`
- `http://localhost:3002/health`
- `http://localhost:3003/health`

## Environment variables

### Shared

| Variable | Default | Notes |
| --- | --- | --- |
| `DB_PATH` | `/data/n-sync.db` | SQLite database used by all services |
| `ENABLED_PLATFORMS` | all three | Comma-separated list: `discord,fluxer,mooted` |

### Discord

| Variable | Default | Notes |
| --- | --- | --- |
| `DISCORD_BOT_TOKEN` | — | Required when Discord is enabled |
| `DISCORD_PORT` | `3001` | Health/relay server port |
| `DISCORD_RELAY_URL` | `http://discord:3001/relay` | Where other services send Discord relays |

### Fluxer

| Variable | Default | Notes |
| --- | --- | --- |
| `FLUXER_BOT_TOKEN` | — | Required when Fluxer is enabled |
| `FLUXER_PORT` | `3002` | Health/relay server port |
| `FLUXER_RELAY_URL` | `http://fluxer:3002/relay` | Where other services send Fluxer relays |
| `FLUXER_API_URL` | from discovery | Override Fluxer API URL |
| `FLUXER_GATEWAY_URL` | from discovery | Override Fluxer gateway URL |
| `FLUXER_INSTANCE_URL` | `https://fluxer.app` | Used to discover API and gateway when no override is set |
| `FLUXER_MEDIA_URL` | `https://fluxerusercontent.com` | Media URL for attachments |
| `FLUXER_STATIC_CDN_URL` | `https://fluxerstatic.com` | Static CDN URL |

### Mooted

| Variable | Default | Notes |
| --- | --- | --- |
| `MOOTED_BOT_TOKEN` | — | Required when Mooted is enabled |
| `MOOTED_PORT` | `3003` | Health/relay server port |
| `MOOTED_RELAY_URL` | `http://mooted:3003/relay` | Where other services send Mooted relays |
| `MOOTED_API_URL` | `https://mooted.app/api/v1` | Mooted API base URL |

## Linking servers

Two servers are linked with a one-time code.

### Slash command mode

On Discord and Mooted, n/sync uses slash commands. On Fluxer, it uses a `!` prefix.

| Command | Permission | Description |
| --- | --- | --- |
| `/link` | Manage Server | Create a link code, or enter a code from another server |
| `/link <code>` | Manage Server | Link this server to the server that generated `code` |
| `/unlink` | Manage Server | Unlink this server from its linked servers |
| `/status` | None | Show linked servers and paired channels |
| `/pair` | Manage Server | Pair a local channel with a channel on a linked server |
| `/pair <channel> <target>` | Manage Server | Pair a specific local channel with a named remote channel |
| `/unpair` | Manage Server | Unpair the current channel |
| `/unpair <channel>` | Manage Server | Unpair a specific channel |

### Prefix command mode (Fluxer)

On Fluxer, the same commands work as `!link`, `!unlink`, `!status`, `!pair`, and `!unpair`.

### Link codes

- `/link` with no code creates a new link code.
- The code expires in 5 minutes.
- Use `/link <code>` on the other server to complete the link.
- A code works once.
- Same-name text channels are paired automatically after linking.

## Pairing channels

After linking:

- `/pair` pairs the current channel with the same-named channel on a linked server.
- `/pair <channel> <target>` pairs a specific local channel with a named remote channel.
- `/unpair` removes the current channel from pairing.
- `/unpair <channel>` removes a specific channel from pairing.
- `/status` lists linked servers and all current channel pairs.

Pairing is bidirectional. Linked servers can share more than two channels.

## Message relay

When a message arrives in a paired channel:

- The message is relayed to every paired channel on linked servers.
- The origin sender name, avatar, text, attachments, and one level of reply context are preserved.
- Replies to paired messages try to quote the original message.
- Relayed messages are tagged invisibly so they are never relayed again.
- Bot, webhook, and system messages are not relayed.

Attachments:
- Discord and Fluxer copy attachments into the target message when possible.
- If an attachment cannot be copied, n/sync sends the attachment URL in the message instead.
- Mooted webhooks cannot upload files, so attachments are sent as links.

Delivery path:
- n/sync first tries to send through a per-channel webhook named `N-SYNC`.
- If webhook creation or sending fails, it falls back to an embed or a direct message.
- Delivery choice depends on the target platform's webhook permission and API.

## Permissions

### Bot needs

- View channels and send messages in the channels you want to relay.
- Manage Server to create link codes and pair channels.
- Manage Webhooks for the webhook delivery path.
- Message Content intent on Discord so message text is read.

### Channel filtering

- Channels the bot cannot view or send in are skipped during relay.
- Channel list is synced when the bot starts and on channel create/update/delete events.

## Relay endpoints

Each service exposes one relay endpoint for the other services:

- Discord: `POST /relay`
- Fluxer: `POST /relay`
- Mooted: `POST /relay`

The payload is JSON. See `src/core.ts` for the relay payload shape.

## Build and run

From each service folder:

```bash
npm install
npm run build
npm start
```

For local development:

```bash
npm run dev
```

For tests:

```bash
npm test
```

## Project layout

```
n-sync-discord/
n-sync-fluxer/
n-sync-mooted/
shared:
  src/core.ts       Relay payload, tags, dispatcher, receiver, server
  src/commands.ts   link, unlink, status, pair, unpair
  src/store.ts      SQLite store for servers, channels, pairs, webhooks, link codes
  src/embed.ts      Relay embed builders per platform
  src/webhook.ts    Per-channel webhook creation and delivery
  src/permissions.ts Permission checks per platform
```

## Notes

- Use the same `DB_PATH` for all services so they share link, pair, and webhook state.
- Time sync matters for link codes.
- If a server is deleted or the bot is removed, n/sync removes its local state.
