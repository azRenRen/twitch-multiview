# Twitch Multiview

Watch up to 9 Twitch, Kick and YouTube streams at once. No build step, no API keys.

## Run

From this folder:

    python3 -m http.server 8080 --bind 127.0.0.1

(On Windows, use `py` in place of `python3`. With Node, `npx serve -l 8080` also works.)

Then open <http://localhost:8080>. Use `localhost`, not `127.0.0.1`, and don't open
`index.html` directly: Twitch embeds need a real host name.

## Use

- **Add** channels by name or link. Separate several with spaces or commas. For a typed name, pick Twitch or Kick by the box. For YouTube, paste the link to the live video.
- **Click** a channel to watch it; click again to close it.
- **Drag** a channel to reorder the list and the grid (or use the arrow keys on its handle).
- **Click a window** to hear it, mute the others and switch chat to it. The speaker icon does the same, and mutes it again.
- **Sound** (`S`) lists every open window with its own volume. Turn on "Hear several at once" to mix them.
- **Drag a window by its title bar** onto another to swap their places. The channel list follows.
- **Expand icon** enlarges one stream and shrinks the rest.

- **Bottom bar:** volume, pause all, data saver, full screen, groups, share and settings.
- **Star** a channel and it opens by itself when it goes live, once per broadcast.
- **Layout** (`G`): equal windows, one big or two big. On a computer, chat can sit on either side and split in two.
- **Resize:** drag the line beside the big windows, the edges of the channel list and chat, or the line between two chats. Double-click a line to go back to automatic.
- **Ended streams** say so on their window and offer a live channel from your list to take its place. They close after a few minutes unless you tap Keep, or turn this off in Settings.
- **Groups** save the open windows under a name, with their order, layout, sound, volume and chats, and bring it all back in one tap.
- **Share** makes a link to what's on screen or to your list. To back up or move everything (channels, stars, groups, settings), copy a link or save a file, and open it on the other device.
- **Lock** the chat with the button above it, or the sound under Sound, so clicking windows doesn't change it.
- **Frozen streams** on Twitch and YouTube reload by themselves. Kick's player doesn't report problems, so use the reload button there.
- **Settings** can also show names under the buttons and fade the controls when idle.
- **Go-live alerts** appear when a listed channel comes online; turn on browser notifications in Settings.
- **Keyboard shortcuts** are listed in Settings (press `?`).

On a phone or an upright tablet, streams stay on top and the tabs below switch between the channel list and chat.
On a phone, the chat gets most of the screen and the bottom bar is under Channels.
Turn a phone sideways, or use full screen, and video fills the screen. Tap a video or the dots at the right edge
to show the controls for a moment; the arrow at the bottom right brings back channels and chat.

Your list and layout are saved in the browser. Streams always start muted.
Several tabs can be open at once: they share the list, groups and settings, and each keeps its own windows.

## How live status works

`https://decapi.me/twitch/uptime/<channel>` returns either an uptime ("3 hours, 12 minutes"),
which means live, or "<channel> is offline". Anything else shows as "Unknown"; hover to see why.
Channels are checked every 2 minutes, and requests are capped at 80 a minute to stay under
DecAPI's limit. Game, title and viewer count are only fetched for live channels.

Kick channels are read from `https://kick.com/api/v2/channels/<channel>`. It works from a web page today, but
Kick doesn't document it, so it may change. Kick's player can't be controlled from outside: switching its
sound or pausing reloads that stream, its volume is set inside the player, and data saver doesn't affect it.

YouTube tells who is live only to apps with an API key, so each YouTube entry is one video, added by link.
Its title and channel come from `https://www.youtube.com/oembed`. Whether it's live, and when it ends, is known
only while its window is open, so YouTube entries can't be starred or announced.

DecAPI also reports misspelled or nonexistent channels as "offline", so the app checks the picture
endpoint too: it answers "User not found", and the channel shows as "Not found".

## Adding another site

Everything specific to Twitch is in `sites.js`; the comment at its top lists what a site must provide.
A Twitch channel is stored as its plain name, any other as `site:name`.
When you change a script or the stylesheet, raise its `?v=` number in `index.html` so browsers
don't mix old and new files.
