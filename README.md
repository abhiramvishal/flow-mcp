# google-flow-mcp

Unofficial MCP server for [Google Flow](https://flow.google.com) and [Google Flow Music](https://www.flowmusic.app). It lets Claude Code, Claude Desktop, Cursor, Codex, Gemini CLI or any other MCP client generate Veo / Omni video and Nano Banana images in Flow and Lyria songs and scores in Flow Music, check progress, download the results, and cut them into a film with its music, using the credits on your own Google account. No API key.

![Start frame of the sample clip](examples/paper-robot-director-start-frame.jpg)

*Sample: [examples/paper-robot-director.mp4](examples/paper-robot-director.mp4). A free Nano Banana still, animated from that frame with Veo 3.1 Lite for 10 credits, downloaded at 1080p. Made entirely through this server from a Claude Code session.*

It works by operating Flow's web page in a Chrome window that you sign in to yourself. It does not call Flow's private API, read your cookies, or hide automation, and it does not get around bot checks. If Google shows a verification, you solve it in the window.

**Not affiliated with Google.** Automating Flow may be against Google's terms of service, and a UI change on Google's side can break it at any time. Use it with an account you are willing to put at that risk.

## What it does

- **Text to video and text to image** with any model your account offers.
- **Image to video**: `start_frame`, and optionally `end_frame`, from a local file or media already in the project.
- **Ingredients**: reference images for a subject, product or style.
- **Live options, no guessing**: models, aspect ratios, resolutions, clip length range and prices are read from Flow each time. An option Flow does not offer is an error; nothing is substituted.
- **Credit guard**: every generation reads Flow's own quote first. `dry_run` returns the price without spending, `max_credits` refuses anything above it (default cap: 100), and a local ledger records what was spent.
- **Jobs**: each generation gets a `job_id` that survives timeouts and restarts, so an agent polls instead of paying twice.
- **Downloads**: original, 1080p upscaled, 4K (if your plan has it) or GIF, through Flow's own Download menu.
- **Uploads, trash, credit balance, screenshots** for diagnosis.
- **Films, not just clips**: a `film.json` storyboard that the agent edits with tools and you edit in **Flow Studio**, a local page with shot cards, a look bible, a budget bar, a queue and a cut view. See [Flow Studio](#flow-studio).
- **A cut you can check**: ffmpeg trims and joins the chosen takes (plus optional 9:16 and 1:1 versions), then measures the delivered file and writes a review sheet of the frames around every join.
- **Music from Flow Music**: songs with lyrics or instrumental scores from Lyria, with BPM and length, downloaded as WAV, MP3 or M4A. It has its own sign-in, credits and guard. See [Music](#music).
- **Music on the film**: place any part of a track on the timeline, pinned to a shot so a drop or a hit lands on a cut, and the export mixes it with the takes' own sound. `flow_audio_map` shows an agent where the beat comes in, since it cannot listen.
- **A Claude skill** (`skills/google-flow`) that teaches the agent the cheap workflow: iterate on free stills, then animate the approved frame.

## Setup

Needs Node 20+ and Google Chrome. Rendering a cut also needs [ffmpeg](https://ffmpeg.org) (macOS: `brew install ffmpeg`, Windows: `winget install ffmpeg`, Linux: `sudo apt install ffmpeg`); everything else works without it, and `doctor` tells you whether it was found.

```bash
npx -y @abhiramvishal/google-flow-mcp login
```

That opens a Chrome window with its own profile (`~/.flow-mcp/chrome-profile`). Sign in to Google there once. The sign-in is remembered. Then check the setup:

```bash
npx -y @abhiramvishal/google-flow-mcp doctor
```

For music, sign in to Flow Music as well. It is a separate sign-in in the same window, and `doctor` reports it with its own balance:

```bash
npx -y @abhiramvishal/google-flow-mcp login music
```

### Claude Code

```bash
claude mcp add flow -- npx -y @abhiramvishal/google-flow-mcp
```

Install the skill so Claude knows how to direct shots and handle credits:

```bash
npx -y @abhiramvishal/google-flow-mcp install-skill
```

### Claude Desktop, Cursor, and other clients

```json
{
  "mcpServers": {
    "flow": { "command": "npx", "args": ["-y", "@abhiramvishal/google-flow-mcp"] }
  }
}
```

### Codex

```toml
[mcp_servers.flow]
command = "npx"
args = ["-y", "@abhiramvishal/google-flow-mcp"]
tool_timeout_sec = 900
```

### From a clone

```bash
npm install
```

```bash
node bin/flow-mcp.js doctor
```

Point your client at `node /absolute/path/to/bin/flow-mcp.js`.

## Tools

| Tool | Spends credits | What it does |
| --- | --- | --- |
| `flow_status` | no | Whether the window is signed in, which project is open, current settings |
| `flow_login` | no | Brings the Chrome window forward so you can sign in |
| `flow_credits` | no | Credit balance, reset date, and what this connector has spent |
| `flow_open_project` | no | Open a project by URL, create one, or open the most recent |
| `flow_list_models` | no | Image and video models with ratios, resolutions, clip lengths and the current price |
| `flow_generate` | **yes** (images are usually 0) | Text, frames or ingredients to video or images. `dry_run` quotes, `max_credits` caps, `download` saves the result |
| `flow_job` | no | Status of a generation by `job_id`, with optional waiting |
| `flow_list_media` | no | Media in the open project, newest first, and recent jobs |
| `flow_download` | no | Save an item by job, title or index: `original`, `1080p`, `4k`, `gif` |
| `flow_upload` | no | Upload local images to use as frames or ingredients |
| `flow_trash` | no | Move an item to Flow's Trash (restorable in Flow) |
| `flow_screenshot` | no | What the Flow tab is showing right now |

Films and the studio:

| Tool | Spends credits | What it does |
| --- | --- | --- |
| `flow_film_open` | no | Create a film or reopen one: a folder with `film.json` and its media. Sets the logline and aspect ratio |
| `flow_film_get` | no | The whole film: logline, look bible, shots in order with status, quotes, takes and trims |
| `flow_film_look` | no | Pin a shot's still or an image file to the look bible, or unpin one |
| `flow_shot_add` | no | Add a shot: title, still prompt, motion prompt, where it goes |
| `flow_shot_update` | no | Change prompts, the note, model and settings, the chosen take, trim in and out; bring in a still or clip you made elsewhere |
| `flow_shot_remove` | no | Remove a shot from the film (its media files stay in the folder) |
| `flow_shot_reorder` | no | Move one shot, or give the whole order |
| `flow_film_quote` | no | Dry run for every shot still to generate: price per shot, total, and your balance |
| `flow_shot_generate` | **yes** for clips (stills are usually 0) | Generate a shot's still or clip through `flow_generate`, so `max_credits`, `dry_run` and the ledger apply. Look-bible stills ride along as ingredients; the shot's still is the clip's start frame |
| `flow_film_render` | no | Trim and join the chosen takes with ffmpeg, keeping their sound. `workprint` holds stills where a shot has no take; `variants` adds 9:16 and 1:1 |
| `flow_studio_open` | no | Start Flow Studio and return its URL |
| `flow_studio_selection` | no | The shot you have selected in the studio right now |

Music:

| Tool | Spends credits | What it does |
| --- | --- | --- |
| `flow_music_status` | no | Whether Flow Music is signed in, the plan, the music credit balance, what a song costs |
| `flow_music_login` | no | Brings Flow Music's sign-in page forward so you can sign in |
| `flow_music_models` | no | The Lyria models your account is offered, the options a song takes, the download formats |
| `flow_music_generate` | **yes**, music credits (about 5 a song) | A song from a sound description and optional lyrics, or an instrumental. `dry_run` reports the estimate and balance, `max_credits` caps |
| `flow_music_job` | no | Status of a track by `job_id`, with optional waiting |
| `flow_music_list` | no | The songs in your Flow Music library, newest first |
| `flow_music_download` | no | Save a song by job, id, link or title as `wav`, `mp3` or `m4a` |
| `flow_audio_map` | no | Measure any audio or video file: level and bass over time, sudden entries (drops, hits), quiet stretches, estimated tempo, and a spectrogram picture |
| `flow_film_music` | no | Add, change, remove or list a film's music tracks, and set the level of the takes' own sound under them |

There are two MCP prompts: `flow_shot` walks one idea from still to finished clip, and `flow_film` walks a film from two sentences to a checked cut.

## Flow Studio

![Flow Studio storyboard](examples/flow-studio.jpg)

A storyboard and cut editor that runs on your machine and that you and your agent work in at the same time.

```bash
npx -y @abhiramvishal/google-flow-mcp studio
```

or ask the agent to open it (`flow_studio_open`). It serves on `http://127.0.0.1:4517` only, has no build step, and updates live: when the agent adds a shot or a clip finishes, the page changes while you watch.

- **Storyboard**: one card per shot with its still or clip, title, the two prompts, a note for the agent, status, Flow's quote, and a strip of takes. Edit in place, pick a take, drag a card to reorder. Clicking a card selects it, and that is the shot the agent gets from `flow_studio_selection` when you say "this shot".
- **Look bible**: pin up to 8 stills. They are attached as ingredients to every still generated afterwards, so people, place and light hold across shots.
- **Budget**: your balance, the quote for everything still to generate, and what the film has spent. Stills are sent with a cap of 0 credits. A clip first shows Flow's own quote and waits for you to click **Spend N credits**; if the price is higher when it starts, nothing is spent and you are asked again.
- **Queue**: Flow makes one thing at a time. Whatever you or the agent start lines up here, and waiting items can be removed.
- **Cut**: the chosen takes in order. Drag the in and out handles per shot, play it through, tick the versions you want and export. It is the same code as `flow_film_render`.

The film lives in `~/.flow-mcp/films/<name>/`: `film.json`, `media/` and `exports/`. Nothing is uploaded anywhere except the frames Flow needs.

**If Flow is signed out or broken**, the studio still opens. It shows the error at the top, and you can keep editing the film, trimming, and exporting the takes you already have.

**One Chrome tab, one queue.** The MCP server and a studio started from the terminal are separate processes that share one Flow tab. A lock file and queue under `~/.flow-mcp` make sure only one of them touches it at a time; a tool call that waits longer than `FLOW_MCP_QUEUE_WAIT_SECONDS` returns `BUSY` and sends nothing to Flow.

### Music

[Google Flow Music](https://www.flowmusic.app) is a separate site in the same Chrome window: its own sign-in (`flow_music_login`), its own credits, and Lyria instead of Veo. A song costs about 5 music credits, and Flow Music shows no price before generating, so `flow_music_generate` works from that estimate, refuses above `max_credits`, and reports what the balance actually dropped by.

A track goes onto a film in three steps:

1. `flow_music_generate` with a `sound` description (genre, instruments, voice, tempo, how it develops) and `lyrics` or `instrumental`, then `flow_music_download`. The shortest song is one minute.
2. `flow_audio_map` on the file. It returns where the level jumps (a beat coming in, a drop, a final hit), where it goes quiet, an estimated tempo and a picture. This is how an agent that cannot hear finds the moment to line up.
3. `flow_film_music` places a stretch of the file on the timeline. Pin it to a shot with `shot_id` and a negative `at` so a moment inside the song lands on that shot's first frame and stays there when trims change. `lowpass` muffles a stretch; `shots_gain` sets how loud the takes' own sound stays underneath. The same file can be placed several times.

`flow_film_render` then mixes the tracks into the export, and the studio's Cut tab lists them with their levels. The preview player in the studio plays the takes without the music; the exported file has it.

### How a film goes

The working order follows James Dimachkie's [make-the-film](https://github.com/JamesDimachkie/make-the-film) method (Apache-2.0), fitted to Flow's prices:

1. **Two sentences.** What happens, and what is different at the end. That is the film's logline; if it cannot be said, there is no film yet.
2. **Stills for every shot**, free. Pin the ones that define the look.
3. **A workprint.** `flow_film_render` with `workprint: true` (or the Workprint box in the cut view) holds each still for its shot's length, so the whole film can be watched before any credits are spent. Workprints are numbered and kept.
4. **Quote, then spend.** `flow_film_quote` prices the clips. The agent asks before any paid generation.
5. **Cut and check what was delivered.** Every export is measured after it is written: it decodes end to end, its length matches the plan, picture and sound end together, and the sound has headroom. A review sheet image shows the first frame, both sides of every join, and the last frame. The agent looks at that sheet, and says plainly that it has not heard the sound.

## Example

> Make an 8 second 16:9 clip of a papercraft robot typing at a tiny desk while a film strip spirals out of its laptop. Show me a still first.

The agent calls `flow_list_models`, generates two stills with `mode: "image"` (0 credits), shows them, then:

```json
{
  "prompt": "The robot types, head bobbing. The film strip flows out of the laptop and the paper city slowly rotates. Slow push-in. Audio: a soft music-box melody.",
  "mode": "video",
  "model": "Veo 3.1 - Lite",
  "start_frame": "Paper robot typing laptop",
  "max_credits": 30,
  "download": true,
  "download_variant": "1080p",
  "output_dir": "/Users/me/Videos"
}
```

## Settings

| Variable | Default | |
| --- | --- | --- |
| `FLOW_MCP_MAX_CREDITS` | `100` | Refuse any single generation quoted above this. `none` removes the cap |
| `FLOW_MCP_MUSIC_MAX_CREDITS` | `20` | The same cap for Flow Music, in music credits |
| `FLOW_MCP_HOME` | `~/.flow-mcp` | Chrome profile, jobs, ledger, diagnostics |
| `FLOW_MCP_DOWNLOADS` | `~/.flow-mcp/downloads` | Default download folder |
| `FLOW_MCP_PORT` | `9333` | Local DevTools port of the connector's Chrome |
| `FLOW_MCP_CHROME` | auto-detected | Path to the Chrome or Chromium binary |
| `FLOW_MCP_STUDIO_PORT` | `4517` | Port of Flow Studio on 127.0.0.1. If it is taken, the next free one up to 20 higher is used |
| `FLOW_MCP_FFMPEG` | `ffmpeg` on PATH | Path to the ffmpeg binary; ffprobe is expected beside it (or set `FLOW_MCP_FFPROBE`) |
| `FLOW_MCP_QUEUE_WAIT_SECONDS` | `240` | How long a tool call waits for the Flow tab when another job holds it, before returning `BUSY` |

## Limits

- Flow's interface must be in English; controls are found by their English labels.
- One Chrome tab, so calls run one at a time, across the MCP server and the studio.
- A clip made in a film uses either the shot's still as its start frame or, when the shot has no still prompt at all, the look bible as ingredients. Flow does not take both at once.
- Film quotes are read before the start frame is attached. If Flow prices the real submission higher, it is refused and nothing is spent.
- "Spent" on a film counts every generation Flow accepted, including ones Flow then failed. Check `flow_credits` for the real balance.
- If a clip finishes in Flow but cannot be saved into the film (`DOWNLOAD_FAILED`), it is already paid for and still in the Flow project. "Check Flow" on the card, or calling `flow_shot_generate` again, fetches it without generating anything.
- Chrome has one download folder per profile. Each download claims it for a moment, so do not download by hand in the connector's Chrome window while a generation is finishing.
- The cut joins with hard cuts only (a 20 ms audio fade at each join to avoid clicks), and every shot is a whole number of frames. No transitions, titles or colour work; 9:16 and 1:1 versions are centre crops.
- Music tracks are placed and levelled, with fades and an optional low-pass. There is no ducking, no beat-matching and no time-stretching: lining a song up with the picture is done by choosing which part plays where.
- Flow Music: one song per call, from the Compose panel. Not wired up: the chat Producer, remix, extend, cover, stems, uploads of your own audio, music videos, Spaces and publishing. Its price is an estimate from Flow Music's pricing page until the balance is read back afterwards.
- A shot can be given the image its clip must end on (`end_frame_file`), which needs the shot's still as the first frame.
- The delivery checks measure the file. They cannot judge how it sounds or whether a join works; that needs eyes on the review sheet and ears on the export.
- The studio has no login. It listens on 127.0.0.1 only and refuses requests from other sites, but anyone with a shell on your machine can reach it.
- Options differ per model (for example, only some models have a clip length slider). Asking for an unavailable option returns an error listing what is on screen.
- Not wired up: Scenes, Extend, editing an existing clip, Characters, Voices, and the Flow Agent.
- Developed and tested on macOS. Windows and Linux paths are in place but not yet tested.
- Tested against the live site: text to image, ingredients to image, start frame to video, dry-run quotes, clip length, uploads, trash, original and 1080p downloads. A first and last frame clip was run from a film (`end_frame_file`). Not yet run end to end: 4K and GIF downloads, and a generation that Flow fails (detected by wording on the tile).
- Flow Music, tested against the live site: sign-in detection, the balance, models, a dry run, an instrumental and a song with lyrics, BPM and length, WAV download, and the song cut into a film with `flow_film_music`. WAV, MP3 and M4A downloads were run, and so were a call refused by `max_credits` (nothing was typed or generated) and a song that was still generating when the call timed out (it came back as a job, `flow_music_job` followed it to the end and reported the 5 credits the balance dropped by). Not yet run: a generation that Flow Music itself fails.
- Film tools and studio, tested against the live site: free stills from the studio and from `flow_shot_generate`, look-bible ingredients, film quotes, reorder, selection, two processes taking turns on the Flow tab, a stills workprint, and one paid clip from the studio's Spend button (the still went up as its start frame, the take was saved into the film, trimmed, and exported as 16:9 and 9:16 with the checks run on real sound). Downloads were run from three processes attached to the same Chrome. Not yet run on the live site: a paid clip started through `flow_shot_generate` (it shares the studio's code path), a second take on a shot, 1080p or 4K downloads inside a film, and a generation that Flow fails inside a film.

## When it breaks

Every page selector is in `src/flow.js` (Flow) and `src/music.js` (Flow Music). `flow-mcp inspect` prints the controls on the current Flow page so you can see what changed. A failed tool call saves a screenshot under `~/.flow-mcp/diagnostics` and returns its path.

```bash
npm test
```

runs the offline checks (the film file, the film tools against a stand-in Flow, the studio's HTTP surface). `npm run smoke` runs the tools end to end over MCP against your signed-in window; it generates one image, refuses unless Flow quotes 0 credits for it, and spends no video credits.

Two things that look like breakage and are not:

- `sh: flow-mcp: command not found` from `npx -y @abhiramvishal/google-flow-mcp` means the command was run inside a clone of this repository, where npx picks the local folder instead of the published package. Run it from any other folder, or use `node bin/flow-mcp.js` in the clone.
- After an update, tools that are new in that version (for example `flow_music_*` from 1.1) appear only once the MCP client has restarted the server. Restart the client, or reconnect the server in it.

## License

MIT. Google Flow, Veo, Nano Banana and Omni are products of Google; this project is independent of them.

The film workflow (logline, workprint, review sheet, delivery checks) follows [make-the-film](https://github.com/JamesDimachkie/make-the-film) by James Dimachkie, Apache-2.0. The ideas are his; the text and code here are written for this project. Flow Studio's layout takes cues from other generation studios (a gallery of tiles that update live, reusing results as references); no code or styles were copied from any of them.
