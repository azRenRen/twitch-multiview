# Twitch Multiview

Watch up to 9 Twitch streams at once. No build step, no Twitch API key.

## Run

From this folder:

    python3 -m http.server 8080 --bind 127.0.0.1

(On Windows, use `py` in place of `python3`. With Node, `npx serve -l 8080` also works.)

Then open <http://localhost:8080>. Use `localhost`, not `127.0.0.1`, and don't open
`index.html` directly: Twitch embeds need a real host name.

## Use

- **Add** channels by name or twitch.tv link. Separate several with spaces or commas.
- **Click** a channel to watch it; click again to close it.
- **Drag** a channel to reorder the list and the grid (or use the arrow keys on its handle).
- **Click a window** to hear it, mute the others and switch chat to it. The speaker icon does the same, and mutes it again.
- **Drag a window by its title bar** onto another to swap their places. The channel list follows.
- **Expand icon** enlarges one stream and shrinks the rest.

On a phone, streams stay on top and the tabs below switch between the channel list and chat.

Your list and layout are saved in the browser. Streams always start muted.

## How live status works

`https://decapi.me/twitch/uptime/<channel>` returns either an uptime ("3 hours, 12 minutes"),
which means live, or "<channel> is offline". Anything else shows as "Unknown"; hover to see why.
Channels are checked every 2 minutes, and requests are capped at 80 a minute to stay under
DecAPI's limit. Game and title are only fetched for live channels.

DecAPI also reports misspelled or nonexistent channels as "offline".
