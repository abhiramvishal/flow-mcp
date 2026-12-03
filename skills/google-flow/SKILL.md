---
name: google-flow
description: Make videos and images in Google Flow (Veo, Omni, Nano Banana) through the flow-mcp tools. Use when the user asks to generate, animate, storyboard or download a video clip, an animation, a product shot or an image "in Flow", "with Veo", "with Nano Banana", or with their Google AI credits, or asks what a Flow generation would cost.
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

## Putting clips together

Flow makes single shots. For a longer piece, generate each shot as its own job, keep a consistent look by reusing one approved still as an ingredient or by using the last frame of one clip as the `start_frame` of the next, then join the downloaded files locally (for example with ffmpeg) if the user wants one file.
