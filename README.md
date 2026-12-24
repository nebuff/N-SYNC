# n/sync


## Invite the bot

### Mooted
https://mooted.app/developers/authorize?application_id=93a9a0e5317170e343d9bcb8&permissions=viewChannel%2CreadHistory%2CsendMessages%2CaddReactions%2CmanageWebhooks%2CmanageCommunity

### Fluxer
https://fluxer.com/oauth2/authorize?client_id=1585493853610184708&scope=bot&permissions=536988704

### Discord
https://discord.com/oauth2/authorize?client_id=1585454965139308657&permissions=275414894624&integration_type=0&scope=bot+applications.commands

## What it does

- Link servers from different platforms.
- Pair channels across linked servers.
- Relay messages from one paired channel to the others.
- Keep the sender name, avatar, text, attachments, and one level of reply context.

## Permissions

When you invite the bot, give it these permissions:

- View channels
- Send messages
- Read message history
- Add reactions
- Manage webhooks
- Manage server

Manage Server is needed to create link codes and pair channels. View and send are needed in every channel you want to relay.

On Discord, also turn on the Message Content intent so the bot can read message text.

## Commands

n/sync uses slash commands on Discord and Mooted. It uses `!` prefix commands on Fluxer.

### Link

Create a link code or join a server with a code.

- `/link` — make a new link code for this server
- `/link <code>` — link this server to the server that made the code

Link codes expire in 5 minutes. A code works once.

### Unlink

- `/unlink` — unlink this server from its linked servers

### Status

- `/status` — show linked servers and paired channels

### Pair

Pair a local channel with a channel on a linked server. Same-named channels are paired automatically after linking.

- `/pair` — pair the current channel with the same-named channel on a linked server
- `/pair <channel> <target>` — pair a specific local channel with a named remote channel

### Unpair

- `/unpair` — unpair the current channel
- `/unpair <channel>` — unpair a specific channel

## How relay works

When a message is sent in a paired channel:

- The message is relayed to the paired channels on the linked servers.
- Replies include a quote of the original message when possible.
- Bot, webhook, and system messages are not relayed.
- Relayed messages are marked internally so they are never relayed again.

Attachments:

- Discord and Fluxer copy attachments into the target message when they can.
- If an attachment cannot be copied, n/sync sends the attachment link instead.
- Mooted webhooks cannot upload files, so attachments are sent as links.

If the bot cannot create or use a webhook in a channel, n/sync falls back to an embed or a direct message so the message still arrives.

## Setup for self-hosting

If you run your own copy, use the same database file for all services so they share link, pair, webhook, and code state.

### Services and default ports

- n-sync-discord — port 3001
- n-sync-fluxer — port 3002
- n-sync-mooted — port 3003

### Environment variables

#### Shared

- `DB_PATH` — SQLite database path. Default: `/data/n-sync.db`
- `ENABLED_PLATFORMS` — comma-separated list. Default: all three

#### Discord

- `DISCORD_BOT_TOKEN`
- `DISCORD_PORT` — default 3001
- `DISCORD_RELAY_URL` — default `http://discord:3001/relay`

#### Fluxer

- `FLUXER_BOT_TOKEN`
- `FLUXER_PORT` — default 3002
- `FLUXER_RELAY_URL` — default `http://fluxer:3002/relay`
- `FLUXER_API_URL`
- `FLUXER_GATEWAY_URL`
- `FLUXER_INSTANCE_URL` — default `https://fluxer.app`
- `FLUXER_MEDIA_URL` — default `https://fluxerusercontent.com`
- `FLUXER_STATIC_CDN_URL` — default `https://fluxerstatic.com`

#### Mooted

- `MOOTED_BOT_TOKEN`
- `MOOTED_PORT` — default 3003
- `MOOTED_RELAY_URL` — default `http://mooted:3003/relay`
- `MOOTED_API_URL` — default `https://mooted.app/api/v1`

### Build and run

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

### Health checks

Each service exposes a health endpoint:

- `http://localhost:3001/health`
- `http://localhost:3002/health`
- `http://localhost:3003/health`

## Authorize on each platform

n/sync works across platforms. Add the bot to each server or community you want to link.

## Notes

