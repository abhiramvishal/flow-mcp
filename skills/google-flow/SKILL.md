---
name: google-flow
description: Make videos and images in Google Flow (Veo, Omni, Nano Banana) and songs and scores in Google Flow Music (Lyria) through the flow-mcp tools. Use when the user asks to generate, animate, storyboard or download a video clip, an animation, a product shot or an image "in Flow", "with Veo", "with Nano Banana", or with their Google AI credits, asks for a song, a soundtrack, background music or a score from Flow Music or Lyria, wants music put on a film, asks what a generation would cost, wants a film of several shots planned, storyboarded, cut or exported, or mentions Flow Studio, a shot, a take or "this shot".
---

# Google Flow

The `flow_*` tools drive Google Flow in a Chrome window the user signed in to. Generations spend the Flow credits on the user's Google account. Images usually cost 0 credits; video does not.

## Before generating

1. `flow_status`. If `signedIn` is false, call `flow_login` and ask the user to sign in in the Chrome window. Never ask for a password.
2. `flow_list_models`. Model names, clip lengths, resolutions and prices change per account and per month. Use the names it returns; do not guess.
3. For any paid call, quote first: `flow_generate` with `dry_run: true` returns the credits Flow will charge. Tell the user the cost and their balance (`flow_credits`) and get a yes before spending, unless they already told you to go ahead with that spend.

## The cheap way to a good clip

Video is where the credits go, so decide the look on stills first.

1. Write the prompt (see below).
2. Generate the opening frame as an image: `mode: "image"`, the same `aspect_ratio` as the video, `count: 2`, `download: true`. Read the downloaded files and show the user.
3. Revise until the user approves a still.
4. Animate it: `mode: "video"`, `start_frame: "<title of the approved image>"`, and a prompt that describes only motion, camera and sound. The look is already in the frame.
5. `flow_download` with `variant: "1080p"` for the upscaled export.

Use `end_frame` as well when the clip must land on a specific image (a transition, a logo reveal, a loop where start and end are the same frame). Use `ingredients` instead of frames when an image is a reference for a subject, product or style rather than a literal frame. Frames and ingredients cannot be combined in one generation.

## Writing prompts

One shot per generation. A prompt that works has these parts, in plain sentences:

- **Subject**: who or what, with the details that matter (material, colour, age, clothing).
- **Action**: what happens over the clip, in order. Keep it to what fits in a few seconds.
- **Setting**: place, time of day, weather.
- **Camera**: shot size (macro, close-up, wide), movement (slow push-in, orbit, locked off, handheld), lens feel (shallow depth of field, tilt-shift, anamorphic).
- **Light and style**: light source and quality, palette, medium (stop-motion, 35mm film, 3D render, watercolour).
- **Sound** (video): music, ambience, effects, or a line of dialogue in quotes with who says it.

Say what you want to see. Add "no text, no logos" unless text is wanted; generated lettering is unreliable. For image-to-video, do not re-describe the picture; describe what moves.

Example, text to image:

> A tiny papercraft robot made of cream and terracotta paper sits at a miniature wooden desk typing on a glowing laptop. A ribbon of luminous film strip spirals up from the screen into a floating paper city with lanterns. Stop-motion diorama, tilt-shift macro, warm rim light on a deep teal background, shallow depth of field, no text.

Example, animating that image:

> The robot types, head bobbing, eyes glowing brighter. The film strip flows out of the laptop and the paper city slowly rotates as its windows light up. Lanterns drift upward. Slow push-in. Audio: a soft music-box melody, paper rustling, quiet key taps.

## Jobs and waiting

- `flow_generate` returns a `job_id`. A generation exists only once you have one.
- With `wait: true` (default) it returns when the outputs are ready or after `timeout_seconds` with `status: "generating"`. Then poll `flow_job` with the `job_id` and `wait_seconds`.
- Never resubmit a prompt because a call timed out or looked slow. That spends the credits twice. Check `flow_job` first.
- Refer to outputs by `job_id` (plus `output` when `count` was above 1) or by title. Grid indexes shift as new media arrives.

## Spending rules

- Calls are refused when Flow's quote is above `max_credits` (default from `FLOW_MCP_MAX_CREDITS`, 100). Raise it only when the user agreed to that amount.
- Cost scales with `count`, clip length and model tier. Start with the cheapest model that fits and one output; offer the better model once the shot works.
- `status: "failed"` usually means Flow's safety filter refused the prompt or frame. Rewrite the prompt; do not retry it unchanged.
- `NOT_STARTED` means nothing was submitted. Take `flow_screenshot` to see what Flow is asking for, and tell the user if it needs them (a verification, a notice, no credits left). Do not try to get around a verification.

## Errors

| Code | Meaning | Do |
| --- | --- | --- |
| `NOT_SIGNED_IN` | The Chrome window is not signed in | `flow_login`, ask the user to sign in |
| `OPTION_UNAVAILABLE` | Model or setting not offered | Pick from the options in the message or `flow_list_models` |
| `REFERENCE_NOT_FOUND` / `REFERENCE_NOT_ATTACHED` | A frame or ingredient could not be attached; nothing was spent | Check the title or path, `flow_upload` it, retry |
| `NOT_READY` | Download asked before the item finished | `flow_job` with `wait_seconds` |
| `UI_NOT_FOUND` / `UI_ERROR` | Flow's page was not as expected | `flow_screenshot`, report to the user; the page may have changed |
| `BUSY` | The Flow tab was in use (often by the studio) for the whole wait; nothing was sent | Try again shortly. `flow_film_get` and the other film-file tools never wait |
| `DOWNLOAD_FAILED` | The item finished in Flow (and was paid for) but the file was not saved | Call the same tool again: `flow_shot_generate` resumes and fetches it, `flow_download` just downloads. Never generate it again |
| `STILL_FIRST` | A clip was asked for a shot that has a still prompt but no still | Generate the still, show it, then the clip |
| `FFMPEG_NOT_FOUND` | ffmpeg is missing, so the cut cannot be rendered | Give the user the install line from the message. Everything else still works |
| `NOTHING_TO_RENDER` | No shot has a finished take (or, for a workprint, a still) | Generate stills and render with `workprint: true`, or generate takes |
| `FILM_NOT_FOUND` / `SHOT_NOT_FOUND` / `TAKE_NOT_FOUND` / `TRACK_NOT_FOUND` | The name, id or number does not exist | `flow_film_get` and use what it lists |
| `MUSIC_NOT_SIGNED_IN` | Flow Music is not signed in (its sign-in is separate from Flow's) | `flow_music_login`, ask the user to sign in (`flow-mcp doctor` shows both sign-ins) |
| `OVER_BUDGET` / `NO_CREDITS` | A song would cost more than `max_credits`, or the music balance is too low; nothing was generated | Tell the user the numbers and ask |
| `SONG_NOT_FOUND` | That song is not in the Flow Music library | `flow_music_list` |

## Films: more than one shot

For anything longer than one clip (a short, an ad, a sequence), work in a **film**. A film is one `film.json` that two people edit: you, with the `flow_film_*` and `flow_shot_*` tools, and the user, in Flow Studio, a local page with the storyboard and the cut. The order of work below follows James Dimachkie's make-the-film method (Apache-2.0), fitted to Flow's prices: prove it cheaply, watch the whole thing early, and report on the file that was actually delivered.

1. **Two sentences.** Before any tool call, say what happens and what is different at the end. If you cannot, ask the user until you can. `flow_film_open` with `name`, that `logline`, and the `aspect_ratio`. Offer `flow_studio_open` so the user can watch and edit.
2. **Shots.** One `flow_shot_add` per beat: a short `title`, a `still_prompt` (the opening frame) and a `motion_prompt` (only what moves, the camera, the sound). Fewer shots that each do something beat more shots.
3. **The biggest doubt first.** Pick the shot you are least sure Flow can make (a face that must hold across shots, a hand doing something exact, a readable prop). `flow_shot_generate` with `kind: "still"` and `max_credits: 0`, then read the image at the `path` it returns. If it cannot be made, change the plan now, while it is free.
4. **Look bible.** `flow_film_look` with `pin_shot` on the still or two that define the people, place and light. Pins ride along as ingredients on every still generated *after* pinning, so pin before making the rest. Then generate the remaining stills, look at each, and redo the ones that drift.
5. **Workprint.** `flow_film_render` with `workprint: true` joins the stills, each held for its shot's length, into a small video. It costs nothing. Open the review sheet it returns, tell the user where the file is, and fix order, missing beats and dead shots now. Keep every workprint; they are numbered.
6. **Quote, then ask.** `flow_film_quote` returns the price per shot, the total and the balance, and spends nothing. Tell the user those numbers and get a yes on the total before any clip.
7. **Clips.** `flow_shot_generate` with `kind: "clip"` and `max_credits` set to that shot's quote, one shot at a time. The shot's still is the start frame. If it returns `status: "generating"`, call it again for the same shot: it picks the running job back up and never submits twice. A new take becomes the chosen take; `flow_shot_update` with `chosen_take` switches back.
8. **Cut.** Set `trim_in` and `trim_out` with `flow_shot_update` where a take starts late or runs long, then `flow_film_render` (add `variants: ["9:16", "1:1"]` if wanted).
9. **Look at what was delivered.** The render returns `checks` (decodes, length, picture and sound in step, headroom) and a `sheet`: one image with the first frame, both sides of every join, and the last frame. Read that image. For each join, name what is wrong in plain words (the kite jumps sides, the light flips from dawn to noon), change it (trim, reorder, another take), and render again. Report the checks as they are, including any that failed. You have not heard the sound: say so, and ask the user to listen.

Working alongside the user:

- Call `flow_film_get` before changing a film. The user may have rewritten a prompt, reordered shots or picked another take since your last call. Do not overwrite their edits without saying so.
- "This shot", "that one", "the selected one": call `flow_studio_selection`. Do not guess.
- A shot's `note` is the user telling you what to change. Act on it, then clear it with `flow_shot_update` and `note: ""`.
- Shots are addressed by id (`sh_...`) or by number as currently ordered. After a reorder, numbers change; ids do not.
- A still or clip made elsewhere joins the film with `flow_shot_update` and `still_file` or `take_file`.
- If Flow is signed out, the film is still editable and the cut still renders from the takes already on disk. Say what is blocked and what is not.

## Music: Google Flow Music

The `flow_music_*` tools make songs and scores with Lyria at flowmusic.app, in the same Chrome window. It is a separate product: its own sign-in, and its own credits that have nothing to do with Flow's video credits.

1. `flow_music_status`. If `signedIn` is false, `flow_music_login` and ask the user to sign in there. It returns the balance and `creditsPerSong` (about 5). Flow Music shows no price before generating; tell the user the estimate and get a yes unless they already asked for the track.
2. `flow_music_generate`. `sound` is a brief for a producer: genre, instruments, the voice, tempo and energy, and how the track develops over time ("starts soft and breathy, builds for 12 seconds, drops into an upbeat club beat, ends on one huge hit"). Give `lyrics` with section tags in square brackets (`[Intro]`, `[Build]`, `[Drop]`, `[Chorus]`, `[Outro]`), or `instrumental: true`. `bpm` and `length_seconds` (60 or more) are optional. Write original lyrics. Do not name real artists or songs: when the user says "like that song", describe the style in your own words.
3. If it returns `status: "generating"`, poll `flow_music_job`. Never generate again because a call timed out.
4. `flow_music_download` with the `job_id` (`wav` unless the user wants a small file).

You cannot hear the result. Say so every time you report on music, and say what you measured instead.

### Putting music on a film

1. `flow_audio_map` on the downloaded file. Read `entries` (moments the level jumps: the beat coming in, a drop, a final hit), `quiet`, the tempo, and open the picture. Call it again with `step: 0.05` on a two-second range to place a moment to the frame.
2. Decide which moment of the song belongs on which cut: usually the beat comes in on the shot where the action starts, and the biggest hit lands on the impact. Find a cut's time with `flow_film_render` (its `cuts` list) or `flow_film_get`. A sound in a take can start a few frames before the picture shows it; line music up with the picture.
3. `flow_film_music` with `action: "add"`: `file`, `shot_id` of the shot the moment lands on, and `at` = (seconds into the shot where it should land) minus (seconds from `from` to that moment in the file), usually negative. `from` and `to` choose the stretch of the file. A song is longer than a short film, so use a part, and place the same file again for another part; where two parts meet, cover the join with a fade, a muffled stretch (`lowpass: 400`) or a moment the song is quiet. `gain` 0.6 to 0.9 keeps a loud master under the film; `shots_gain` sets the takes' own sound.
4. `flow_film_render`, then `flow_audio_map` on the exported file to confirm the moments landed where you meant. Report the times, and ask the user to listen.
