// Unofficial MCP server for Google Flow. Talks MCP over stdio; never write to stdout here.
import { createRequire } from 'node:module';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import * as realFlow from './flow.js';
import * as realMusic from './music.js';
import { FlowError } from './errors.js';
import * as queue from './queue.js';
import * as films from './film.js';
import * as produce from './produce.js';
import * as studio from './studio.js';
import { renderFilm, findFfmpeg, probe, audioMap } from './render.js';
import { DOWNLOAD_DIR } from './browser.js';

const { version } = createRequire(import.meta.url)('../package.json');

const INSTRUCTIONS = `Drives Google Flow (flow.google.com) in a dedicated Chrome window the user signed in to, using the Flow credits on their Google account.

Rules for the calling agent:
- Use these tools for Flow. Do not operate the Flow website with generic browser or computer-use tools; that bypasses the credit guard.
- Video costs credits; images are usually free. Before a paid generation, get the price with dry_run=true (or flow_list_models) and make sure the user wants to spend it. A call is refused when Flow's quote is above max_credits (default: FLOW_MCP_MAX_CREDITS, 100).
- A generation has started only when flow_generate returns a job_id. If it is still generating, poll flow_job with that id. Never resubmit the same prompt because a call timed out.
- Models and options change per account and over time. Read them from flow_list_models instead of guessing names.
- If a tool returns NOT_SIGNED_IN, call flow_login and ask the user to sign in in the Chrome window. Never ask for their password.
- Cheap workflow: iterate on a still image first (free), then animate the approved image with start_frame.

Films (more than one shot):
- A film is one film.json that you and the user both edit: you with the flow_film_* and flow_shot_* tools, the user in the studio page (flow_studio_open). Read it with flow_film_get before changing it; the user may have edited it since your last call.
- Say the film in two sentences first (what happens, and what is different at the end) and store that as the logline. Add the shots, generate their stills (free), pin the stills that define the look, and render a workprint (flow_film_render with workprint=true) so the whole film can be watched before any video credits are spent.
- flow_film_quote prices everything still to generate without spending. Get the user's yes on that total before any paid flow_shot_generate.
- When the user says "this shot", call flow_studio_selection. Read a shot's note: it is what the user wants changed.
- After flow_film_render, open the review sheet image it returns and look at both sides of every join, and report its checks. You cannot hear the sound; say so.

Music (Google Flow Music, flowmusic.app):
- The flow_music_* tools make songs and scores with Lyria in the same Chrome window. Flow Music has its own sign-in (MUSIC_NOT_SIGNED_IN: call flow_music_login) and its own credits, separate from Flow's video credits; a song costs about 5.
- Do not operate flowmusic.app with generic browser tools. A track has started only when flow_music_generate returns a job_id; if it is still generating, poll flow_music_job. Never generate again because a call timed out.
- Write the sound description as a brief for a producer: genre, instruments, voice, tempo, and how the track develops over time. Do not name real artists or songs; describe the style instead.
- Music for a film: flow_music_generate, flow_music_download (wav), flow_audio_map to find where the beat comes in and where the big hit is, then flow_film_music to place those moments on the cuts that need them, and flow_film_render. The shortest song is a minute, so a short film uses a part of it.`;

// Longest a tool call waits for the Flow tab when another job (for example one started in the studio) holds it.
const MAX_WAIT_MS = Number(process.env.FLOW_MCP_QUEUE_WAIT_SECONDS || 240) * 1000;

export function createServer({ flow = realFlow, music = realMusic } = {}) {
  const server = new McpServer({ name: 'flow-mcp', version }, { instructions: INSTRUCTIONS });

  // One browser tab, so one Flow call at a time: across this process and any standalone studio (see queue.js).
  // Tools registered with browser: false only read or write the film file and do not wait for the tab.
  const tool = (name, { title, description, input = {}, readOnly = false, destructive = false, browser = true, meta, site = flow }, fn) =>
    server.registerTool(
      name,
      { title, description, inputSchema: input, annotations: { title, readOnlyHint: readOnly, destructiveHint: destructive, openWorldHint: browser } },
      (args) => {
        const call = async (report) => {
          try {
            const result = await fn(args, report);
            const content = [];
            if (result && typeof result.jpegBase64 === 'string') {
              const { jpegBase64, ...rest } = result;
              content.push({ type: 'text', text: JSON.stringify(rest, null, 2) }, { type: 'image', data: jpegBase64, mimeType: 'image/jpeg' });
            } else {
              content.push({ type: 'text', text: JSON.stringify(result, null, 2) });
            }
            return { content };
          } catch (err) {
            let text = String(err?.message || err).split('\nCall log:')[0];
            if (!(err instanceof FlowError)) text = `UI_ERROR: ${text}`;
            if (browser && !/^(NOT_SIGNED_IN|BAD_INPUT|JOB_NOT_FOUND|FILE_NOT_FOUND|CHROME_|FILM_|SHOT_|TAKE_|STILL_FIRST|LOOK_|FFMPEG_|NOTHING_|BUSY|CANCELLED|MUSIC_NOT_SIGNED_IN|OVER_BUDGET|NO_CREDITS|NOT_READY|SONG_NOT_FOUND|TRACK_)/.test(text)) {
              const shot = await site.diagnostic(name);
              if (shot) text += `\nScreenshot of the ${site === flow ? 'Flow' : 'Flow Music'} window at failure: ${shot}`;
            }
            return { isError: true, content: [{ type: 'text', text }] };
          }
        };
        if (!browser) return call(() => {});
        return queue.run({ label: name, kind: 'tool', ...(meta ? meta(args) : {}) }, call, { maxWaitMs: MAX_WAIT_MS }).catch((err) => ({ isError: true, content: [{ type: 'text', text: String(err?.message || err) }] }));
      },
    );

  const mediaRef = {
    index: z.number().int().min(0).optional().describe('Position in the project grid from flow_list_media (0 = newest). Shifts when new media arrives; prefer job_id or title.'),
    title: z.string().optional().describe('Media title as shown in Flow'),
    job_id: z.string().optional().describe('A job from flow_generate'),
    output: z.number().int().min(0).max(3).optional().describe('Which output of the job, when it made several (default 0)'),
  };

  tool(
    'flow_status',
    {
      title: 'Flow status',
      description: "Check the connector's Chrome window: whether it is signed in to Google Flow, which project is open, and the current generation settings. Opens the window if it is closed. Free.",
      readOnly: true,
    },
    () => flow.status(),
  );

  tool(
    'flow_login',
    {
      title: 'Open Flow sign-in',
      description: "Bring the connector's Chrome window to the front so the user can sign in to Google themselves. The sign-in is kept in the connector's own Chrome profile. This tool never types credentials.",
    },
    () => flow.login(),
  );

  tool(
    'flow_credits',
    {
      title: 'Flow credit balance',
      description: "Read the account's remaining Flow credits and reset date from Flow's account panel, plus what this connector has spent. Free.",
      readOnly: true,
    },
    () => flow.credits(),
  );

  tool(
    'flow_open_project',
    {
      title: 'Open or create a Flow project',
      description: 'Open a Flow project by its URL, create a new one, or (with no arguments) open the most recent one. Generations land in the open project. Free.',
      input: {
        url: z.string().optional().describe('https://flow.google.com/project/... link'),
        create: z.boolean().optional().describe('Create a new empty project'),
      },
    },
    (a) => flow.openProject(a),
  );

  tool(
    'flow_list_models',
    {
      title: 'List Flow models and options',
      description: 'Read live from Flow which image and video models this account has, with aspect ratios, output counts, resolutions, clip length range, input modes, and the credit cost of the current selection. Free.',
      input: { mode: z.enum(['video', 'image']).optional().describe('Only this mode; omit for both') },
      readOnly: true,
    },
    (a) => flow.listModels(a),
  );

  tool(
    'flow_generate',
    {
      title: 'Generate video or images (spends credits)',
      description:
        "Generate video or images in Google Flow, spending the signed-in account's Flow credits (images are usually 0). Text-to-video, text-to-image, image-to-video from a start frame (optionally to an end frame), or guided by ingredient images. Returns a job_id, the credit cost Flow quoted, and the outputs. Use dry_run to get the cost without generating. Omitted settings keep whatever Flow has selected. An option Flow does not offer is an error; nothing is substituted.",
      input: {
        prompt: z.string().min(1),
        mode: z.enum(['video', 'image']).default('video'),
        model: z.string().optional().describe('Model name as shown in Flow, e.g. "Veo 3.1 - Lite"; see flow_list_models'),
        aspect_ratio: z.string().optional().describe('e.g. "16:9" or "9:16"'),
        resolution: z.string().optional().describe('Video, on models that offer it, e.g. "720p"'),
        duration_seconds: z.number().int().min(1).max(60).optional().describe('Video clip length, on models with a Length slider; cost scales with it'),
        thinking_level: z.string().optional().describe('Image, on models that offer it: "Low", "Medium", "High"'),
        count: z.number().int().min(1).max(4).default(1).describe('How many outputs; cost scales with this'),
        start_frame: z.string().optional().describe('Video: first frame. Absolute path of a local image (uploaded for you) or the title of an image in the project'),
        end_frame: z.string().optional().describe('Video: last frame, same forms as start_frame; needs start_frame'),
        ingredients: z.array(z.string()).max(8).optional().describe('Reference images (subject, product, style): absolute local paths or titles of project media. Not combinable with start_frame'),
        max_credits: z.number().min(0).optional().describe('Refuse if Flow quotes more than this. Defaults to FLOW_MCP_MAX_CREDITS (100)'),
        dry_run: z.boolean().default(false).describe('Apply settings and report the credit cost, but do not generate or upload'),
        wait: z.boolean().default(true).describe('Wait for the result. With false, returns the job_id at once; poll flow_job'),
        timeout_seconds: z.number().int().min(10).max(900).default(300).describe('How long to wait before returning status "generating"'),
        download: z.boolean().default(false).describe('Save the finished outputs to disk as soon as they are ready'),
        download_variant: z.enum(['original', '1080p', '4k', 'gif']).default('original'),
        output_dir: z.string().optional().describe('Folder for download=true; defaults to ~/.flow-mcp/downloads'),
      },
    },
    (a) =>
      flow.generate({
        prompt: a.prompt,
        mode: a.mode,
        model: a.model,
        aspectRatio: a.aspect_ratio,
        resolution: a.resolution,
        durationSeconds: a.duration_seconds,
        thinkingLevel: a.thinking_level,
        count: a.count,
        startFrame: a.start_frame,
        endFrame: a.end_frame,
        ingredients: a.ingredients || [],
        maxCredits: a.max_credits,
        dryRun: a.dry_run,
        wait: a.wait,
        timeoutSeconds: a.timeout_seconds,
        download: a.download,
        downloadVariant: a.download_variant,
        outputDir: a.output_dir,
      }),
  );

  tool(
    'flow_job',
    {
      title: 'Check a generation job',
      description: 'Status of a generation started by flow_generate: generating (with progress), done, or failed, with each output\'s title, Flow link and any downloaded files. Omit job_id for the latest job. Free; call it again instead of regenerating.',
      input: {
        job_id: z.string().optional(),
        wait_seconds: z.number().int().min(0).max(900).default(0).describe('Keep waiting up to this long for the job to finish'),
      },
      readOnly: true,
    },
    (a) => flow.jobStatus({ jobId: a.job_id, waitSeconds: a.wait_seconds }),
  );

  tool(
    'flow_list_media',
    {
      title: 'List project media',
      description: 'List the media in the open Flow project, newest first, with each item\'s index, title, type and status, plus recent jobs. Free.',
      input: { limit: z.number().int().min(1).max(100).default(20) },
      readOnly: true,
    },
    (a) => flow.listMedia(a),
  );

  tool(
    'flow_download',
    {
      title: 'Download media',
      description: "Save a finished item to a local folder using Flow's own Download menu and return the file path. Pick the item by job_id, title or index (default: newest). \"1080p\" is Flow's upscaled export for video and can take a minute; \"4k\" depends on the plan.",
      input: {
        ...mediaRef,
        variant: z.enum(['original', '1080p', '4k', 'gif']).default('original'),
        output_dir: z.string().optional().describe('Folder to save into; defaults to ~/.flow-mcp/downloads'),
      },
    },
    (a) => flow.download({ index: a.index, title: a.title, jobId: a.job_id, output: a.output, variant: a.variant, outputDir: a.output_dir }),
  );

  tool(
    'flow_upload',
    {
      title: 'Upload images to the project',
      description: 'Upload local image files into the open Flow project so they can be used as start_frame, end_frame or ingredients. Free. (flow_generate uploads local paths by itself; use this to upload once and reuse.)',
      input: { files: z.array(z.string()).min(1).max(10).describe('Absolute paths of local image files') },
    },
    (a) => flow.upload(a),
  );

  tool(
    'flow_trash',
    {
      title: 'Move media to trash',
      description: "Move one item of the open project to Flow's Trash (restorable in Flow). Only when the user asked to remove it.",
      input: mediaRef,
      destructive: true,
    },
    (a) => flow.trash({ index: a.index, title: a.title, jobId: a.job_id, output: a.output }),
  );

  tool(
    'flow_screenshot',
    {
      title: 'Screenshot the Flow window',
      description: "Return a screenshot of the connector's Flow tab, to see what Flow is showing when something is unclear or failed. Free.",
      readOnly: true,
    },
    () => flow.screenshot(),
  );

  // ------------------------------------------------------------------ films

  const filmRef = { film: z.string().optional().describe('Film name, id, or absolute path of its folder. Omit for the film opened last') };
  const shotRef = { shot_id: z.string().describe('Shot id (sh_...) or its number on the board, e.g. "2"') };
  const settingsInput = {
    still_model: z.string().nullable().optional().describe('Image model for stills, as named by flow_list_models. null clears it'),
    clip_model: z.string().nullable().optional().describe('Video model for clips, e.g. "Veo 3.1 - Lite". null clears it'),
    resolution: z.string().nullable().optional().describe('Clip resolution on models that offer it, e.g. "720p"'),
    duration_seconds: z.number().int().min(1).max(60).nullable().optional().describe('Clip length on models with a Length slider; also how long the still is held in a workprint'),
    thinking_level: z.string().nullable().optional().describe('Still thinking level on models that offer it'),
    download_variant: z.enum(['original', '1080p', '4k']).nullable().optional().describe('Which download of a finished clip is saved as the take (default original)'),
  };
  const settingsOf = (a) => ({ stillModel: a.still_model, clipModel: a.clip_model, resolution: a.resolution, durationSeconds: a.duration_seconds, thinkingLevel: a.thinking_level, downloadVariant: a.download_variant });
  const hasSettings = (a) => Object.values(settingsOf(a)).some((v) => v !== undefined);
  const shotOut = (dir, film, shot) => ({ film: film.title, shot: films.describeShot(dir, shot, film.shots.findIndex((s) => s.id === shot.id)), summary: films.summary(film) });

  tool(
    'flow_film_open',
    {
      title: 'Create or open a film',
      description:
        'Create a film (a folder with film.json and its media, by default under FLOW_MCP_HOME/films/<name>) or open an existing one, and make it the current film for the other film and shot tools. Any fields given are saved. The logline is the film in two sentences: what happens, and what is different at the end. Free.',
      input: {
        name: z.string().optional().describe('Film name; also names the folder. Omit to reopen the current film'),
        path: z.string().optional().describe('Absolute path of a folder to keep the film in, instead of the default place'),
        title: z.string().optional(),
        logline: z.string().optional().describe('Two sentences: what happens, and what is different at the end'),
        aspect_ratio: z.string().optional().describe('Of the film and every shot, e.g. "16:9" (default) or "9:16"'),
        ...settingsInput,
      },
      browser: false,
    },
    (a) => {
      const fields = { title: a.title, logline: a.logline, aspectRatio: a.aspect_ratio, defaults: hasSettings(a) ? settingsOf(a) : undefined };
      const { film, dir, created } = a.name || a.path ? films.openFilm({ name: a.name, dir: a.path, ...fields }) : films.openFilm({ dir: films.resolveDir(), ...fields });
      return { created, ...films.describe(dir, film), otherFilms: films.listFilms().filter((f) => f.dir !== dir).map((f) => f.id) };
    },
  );

  tool(
    'flow_film_get',
    {
      title: 'Read the film',
      description: "The film as it is on disk right now: logline, look bible, every shot with its prompts, status, still, takes, chosen take, trim, quoted credits and the user's note, plus totals. Paths are absolute so you can open the stills. Free.",
      input: filmRef,
      readOnly: true,
      browser: false,
    },
    (a) => {
      const dir = films.resolveDir(a.film);
      return films.describe(dir, films.loadFilm(dir));
    },
  );

  tool(
    'flow_film_look',
    {
      title: 'Pin or unpin a look-bible still',
      description: "The look bible is up to 8 pinned stills that define the film's characters, place and light. They are attached as ingredients to every still that is generated afterwards. Pin a shot's still or any local image; unpin by pin id or shot id. Free.",
      input: {
        ...filmRef,
        pin_shot: z.string().optional().describe('Shot whose current still to pin'),
        pin_file: z.string().optional().describe('Absolute path of a reference image to copy into the film and pin'),
        label: z.string().optional(),
        unpin: z.string().optional().describe('Pin id (lk_...) or shot id to unpin'),
      },
      browser: false,
    },
    (a) => {
      const dir = films.resolveDir(a.film);
      if (a.unpin) films.unpinLook(dir, a.unpin);
      if (a.pin_shot) films.pinLook(dir, { shotId: a.pin_shot, label: a.label });
      if (a.pin_file) films.pinLook(dir, { file: films.importMedia(dir, a.pin_file, `look-${films.slugify(a.label || 'reference')}`), label: a.label });
      if (!a.unpin && !a.pin_shot && !a.pin_file) throw new FlowError('BAD_INPUT', 'Give pin_shot, pin_file or unpin.');
      return { lookBible: films.describe(dir, films.loadFilm(dir)).lookBible };
    },
  );

  tool(
    'flow_shot_add',
    {
      title: 'Add a shot',
      description: 'Add a shot to the storyboard, at the end unless a position is given. The still prompt describes the opening frame; the motion prompt describes only what moves, the camera and the sound. Free.',
      input: {
        ...filmRef,
        title: z.string().optional().describe('Short name of the beat, e.g. "She flips the coin"'),
        still_prompt: z.string().optional(),
        motion_prompt: z.string().optional(),
        after: z.string().optional().describe('Insert after this shot id or number'),
        index: z.number().int().min(0).optional().describe('Or insert at this 0-based position'),
        ...settingsInput,
      },
      browser: false,
    },
    (a) => {
      const dir = films.resolveDir(a.film);
      const { film, shot } = films.addShot(dir, { title: a.title, stillPrompt: a.still_prompt, motionPrompt: a.motion_prompt, settings: hasSettings(a) ? settingsOf(a) : undefined }, { after: a.after, index: a.index });
      return shotOut(dir, film, shot);
    },
  );

  tool(
    'flow_shot_update',
    {
      title: 'Edit a shot',
      description:
        "Change a shot: title, prompts, note, settings, which take is chosen, trim points. Can also bring in files made elsewhere: still_file sets the shot's still and take_file adds a take, both copied into the film folder. Only the fields given change. Free.",
      input: {
        ...filmRef,
        ...shotRef,
        title: z.string().optional(),
        still_prompt: z.string().optional(),
        motion_prompt: z.string().optional(),
        note: z.string().optional().describe('What should change in this shot; shown on its card'),
        chosen_take: z.string().optional().describe('Take id (tk_...) or its number, to use in the cut'),
        trim_in: z.number().min(0).optional().describe('Seconds into the chosen take where the shot starts'),
        trim_out: z.number().min(0).nullable().optional().describe('Seconds into the chosen take where the shot ends; null for the end of the take'),
        still_file: z.string().optional().describe('Absolute path of an image to use as the still'),
        end_frame_file: z.string().optional().describe("Absolute path of an image the shot's clip must end on (the still is its first frame); empty string to clear. Use it to land a camera move on the next shot's first frame"),
        take_file: z.string().optional().describe('Absolute path of a video to add as a take (becomes the chosen take)'),
        ...settingsInput,
      },
      browser: false,
    },
    async (a) => {
      const dir = films.resolveDir(a.film);
      const id = films.getShot(films.loadFilm(dir), a.shot_id).id;
      if (a.still_file) films.setStill(dir, id, { file: films.importMedia(dir, a.still_file, `${id}-still-imported`) });
      if (a.end_frame_file != null) films.setEndFrame(dir, id, a.end_frame_file ? films.importMedia(dir, a.end_frame_file, `${id}-end-frame`) : null);
      if (a.take_file) {
        const file = films.importMedia(dir, a.take_file, `${id}-take-imported`);
        const info = await probe(films.abs(dir, file));
        films.addTake(dir, id, { file, duration: info?.duration ?? null, width: info?.width, height: info?.height, imported: true });
      }
      const { film, shot } = films.updateShot(dir, id, {
        title: a.title,
        stillPrompt: a.still_prompt,
        motionPrompt: a.motion_prompt,
        note: a.note,
        chosenTake: a.chosen_take,
        trimIn: a.trim_in,
        trimOut: a.trim_out,
        settings: hasSettings(a) ? settingsOf(a) : undefined,
      });
      return shotOut(dir, film, shot);
    },
  );

  tool(
    'flow_shot_remove',
    {
      title: 'Remove a shot',
      description: 'Take a shot off the storyboard. Its still and takes stay in the film folder; nothing is deleted from disk or from Flow. Only when the user asked to remove it.',
      input: { ...filmRef, ...shotRef },
      destructive: true,
      browser: false,
    },
    (a) => {
      const dir = films.resolveDir(a.film);
      const { film, removed } = films.removeShot(dir, a.shot_id);
      return { removed: removed.id, title: removed.title, mediaKept: [removed.still?.file, ...removed.takes.map((t) => t.file)].filter(Boolean).map((f) => films.abs(dir, f)), summary: films.summary(film) };
    },
  );

  tool(
    'flow_shot_reorder',
    {
      title: 'Reorder shots',
      description: 'Move one shot to a new position (shot_id and to_index, 0-based), or give the whole new order as a list of shot ids. Free.',
      input: {
        ...filmRef,
        shot_id: z.string().optional(),
        to_index: z.number().int().min(0).optional(),
        order: z.array(z.string()).optional().describe('Every shot id, in the new order'),
      },
      browser: false,
    },
    (a) => {
      const dir = films.resolveDir(a.film);
      if (!a.order && (a.shot_id == null || a.to_index == null)) throw new FlowError('BAD_INPUT', 'Give shot_id with to_index, or order.');
      const film = films.reorderShots(dir, { id: a.shot_id, to: a.to_index, order: a.order });
      return { order: film.shots.map((s, i) => ({ number: i + 1, id: s.id, title: s.title })) };
    },
  );

  tool(
    'flow_film_quote',
    {
      title: 'Quote the film (spends nothing)',
      description: "Ask Flow what every shot that still needs generating would cost: a dry run per distinct setting, nothing generated, nothing spent. Returns credits per shot and the total, saves them on the shots, and reads the credit balance. Run this and get the user's yes before paid generations.",
      input: filmRef,
      readOnly: true,
      meta: () => ({ label: 'Quote the film', kind: 'quote' }),
    },
    (a, report) => {
      const dir = films.resolveDir(a.film);
      return produce.quoteFilm({ flow, dir, report });
    },
  );

  tool(
    'flow_shot_generate',
    {
      title: "Generate a shot's still or clip (clips spend credits)",
      description:
        "Generate one shot's still (kind \"still\", usually 0 credits) or clip (kind \"clip\", spends credits) through the same path as flow_generate, so the credit guard, max_credits and the ledger apply. Stills get the look-bible stills as ingredients. A clip starts from the shot's still. The result is saved into the film folder and the film file: a still becomes the shot's still, a clip becomes a new take and the chosen one. If the shot already has that generation running, this waits for it instead of submitting again. Use dry_run for the price.",
      input: {
        ...filmRef,
        ...shotRef,
        kind: z.enum(['still', 'clip']),
        max_credits: z.number().min(0).optional().describe('Refuse if Flow quotes more than this. Defaults to FLOW_MCP_MAX_CREDITS (100)'),
        dry_run: z.boolean().default(false).describe('Report the credit cost for this shot without generating'),
        timeout_seconds: z.number().int().min(10).max(900).default(300).describe('How long to wait before returning status "generating"'),
      },
      meta: (a) => ({ label: `${a.dry_run ? 'Quote' : 'Generate'} ${a.kind}, shot ${a.shot_id}`, kind: a.dry_run ? 'quote' : a.kind, shotId: a.shot_id }),
    },
    (a, report) => {
      const dir = films.resolveDir(a.film);
      return produce.generateShot({ flow, dir, shotId: a.shot_id, kind: a.kind, maxCredits: a.max_credits, dryRun: a.dry_run, timeoutSeconds: a.timeout_seconds, report });
    },
  );

  tool(
    'flow_film_render',
    {
      title: 'Render the cut with ffmpeg',
      description:
        "Trim and join the chosen takes in board order into one mp4 with their sound, next to the film (exports/). workprint=true makes a small, fast cut that also holds the still of any shot without a take, so the whole film can be watched before video credits are spent; each workprint is kept. variants adds centre-cropped 9:16 and 1:1 versions. Returns the files, the cut list, checks measured on the delivered file (decodes, length, picture and sound aligned, headroom) and a review sheet image of the frames around every join: open it and look. Needs ffmpeg. Spends nothing.",
      input: {
        ...filmRef,
        workprint: z.boolean().default(false).describe('Small preview cut that uses stills where a shot has no take'),
        variants: z.array(z.enum(['9:16', '1:1', '16:9'])).max(3).default([]).describe("Extra aspect ratios to export besides the film's own"),
        output_dir: z.string().optional().describe('Folder to write into; defaults to the film folder\'s exports/'),
      },
      browser: false,
    },
    (a) => renderFilm({ dir: films.resolveDir(a.film), workprint: a.workprint, variants: a.variants, outputDir: a.output_dir }),
  );

  tool(
    'flow_film_music',
    {
      title: 'Put music on the film',
      description:
        "Add, change, remove or list the film's music tracks. A track is a stretch of an audio file (from..to seconds inside the file) placed on the film's timeline: at seconds after the film starts, or after the first frame of shot_id when given (at may be negative, to start the music before that shot so a moment in the song lands on it). flow_film_render mixes every track with the sound the takes came with. shots_gain sets that sound's level under the music (1 = as generated, 0 = music only). To land a drop or a hit on a cut, read where it is in the file with flow_audio_map first. The file is copied into the film folder. Free.",
      input: {
        ...filmRef,
        action: z.enum(['add', 'update', 'remove', 'list']).default('list'),
        id: z.string().optional().describe('Track id (mu_...) for update and remove'),
        file: z.string().optional().describe('add: absolute path of an audio file (wav, mp3, m4a, flac, ogg) or a video with sound, e.g. the path flow_music_download returned'),
        label: z.string().max(80).optional().describe('What this track is, e.g. "song: build and drop"'),
        shot_id: z.string().nullable().optional().describe('Pin the track to this shot: at then counts from its first frame, and the music follows the shot when trims change. null unpins it'),
        at: z.number().optional().describe('Seconds on the timeline where the track starts (from the film start, or from shot_id)'),
        from: z.number().min(0).optional().describe('Seconds into the file where playing starts'),
        to: z.number().min(0).nullable().optional().describe('Seconds into the file where playing stops; null plays to the end of the file or the film'),
        gain: z.number().min(0).max(4).optional().describe('Level, 1 = as in the file. Generated songs are mastered loud; 0.6 to 0.9 sits under a film'),
        fade_in: z.number().min(0).max(30).optional().describe('Seconds'),
        fade_out: z.number().min(0).max(30).optional().describe('Seconds; also applies where the film ends before the track does'),
        lowpass: z.number().min(80).max(20000).nullable().optional().describe('Cut everything above this many Hz: 400 makes music sound muffled, as if from another room or with time stopped. null turns it off'),
        shots_gain: z.number().min(0).max(4).optional().describe("Level of the takes' own sound in the mix"),
      },
      browser: false,
    },
    (a) => {
      const dir = films.resolveDir(a.film);
      let film = films.loadFilm(dir);
      let changed;
      const fields = { label: a.label, shotId: a.shot_id === null ? null : a.shot_id ? films.getShot(film, a.shot_id).id : undefined, at: a.at, from: a.from, to: a.to, gain: a.gain, fadeIn: a.fade_in, fadeOut: a.fade_out, lowpass: a.lowpass };
      if (a.action === 'add') {
        if (!a.file) throw new FlowError('BAD_INPUT', 'add needs file: the absolute path of the audio.');
        const known = film.music.find((t) => t.source === a.file); // the same file placed twice is stored once
        const file = known ? known.file : films.importMedia(dir, a.file, `music-${films.slugify(a.label || 'track')}`);
        ({ film, track: changed } = films.addMusic(dir, { file, source: a.file, ...fields }));
      } else if (a.action === 'update') {
        if (!a.id) throw new FlowError('BAD_INPUT', 'update needs the track id (mu_...).');
        ({ film, track: changed } = films.updateMusic(dir, a.id, fields));
      } else if (a.action === 'remove') {
        if (!a.id) throw new FlowError('BAD_INPUT', 'remove needs the track id (mu_...).');
        film = films.removeMusic(dir, a.id);
      }
      if (a.shots_gain !== undefined) film = films.setMix(dir, { shots: a.shots_gain });
      return {
        film: film.title,
        changed: changed ? changed.id : undefined,
        shotsGain: film.mix.shots,
        music: films.describeMusic(dir, film),
        note: film.music.length ? 'flow_film_render mixes these tracks into the next export. Nobody has listened to the result: say so when you report it.' : 'No music on this film.',
      };
    },
  );

  tool(
    'flow_audio_map',
    {
      title: 'Read a track without hearing it',
      description:
        'Measure an audio or video file so music can be placed by someone who cannot hear it: level and bass level over time, the moments it suddenly gets louder (a beat coming in, a drop, a hit), quiet stretches, an estimated tempo, and a picture (spectrogram over waveform) to open and look at. Use a small step on a short from-to range to find a moment to the frame. Needs ffmpeg. Free.',
      input: {
        file: z.string().describe('Absolute path of an audio or video file'),
        step: z.number().min(0.02).max(5).default(0.5).describe('Seconds per measurement'),
        from: z.number().min(0).default(0),
        to: z.number().min(0).optional(),
        picture: z.boolean().default(true).describe('Also write the spectrogram and waveform picture'),
      },
      readOnly: true,
      browser: false,
    },
    (a) => audioMap(a.file, { step: a.step, from: a.from, to: a.to ?? null, pictureDir: a.picture ? DOWNLOAD_DIR : null }),
  );

  tool(
    'flow_studio_open',
    {
      title: 'Open the studio',
      description: "Start Flow Studio, a local page (127.0.0.1 only) where the user sees the storyboard live, edits prompts, reorders shots, picks takes, trims and exports. Returns its URL; give it to the user. If a studio is already running, returns that one. The page and these tools edit the same film file.",
      input: { ...filmRef, open_browser: z.boolean().default(true).describe("Also open the URL in the user's default browser") },
      browser: false,
    },
    async (a) => {
      const dir = a.film ? films.resolveDir(a.film) : films.currentDir();
      if (dir) films.setCurrent(dir);
      const s = await studio.open({ flow, filmId: dir ? films.loadFilm(dir).id : undefined, openBrowser: a.open_browser });
      const ff = findFfmpeg();
      return { url: s.url, alreadyRunning: s.reused, film: dir ? films.loadFilm(dir).title : null, ffmpeg: ff.ok ? ff.version : ff.message, note: 'The user edits in this page; call flow_film_get to see their changes and flow_studio_selection for the shot they have selected.' };
    },
  );

  tool(
    'flow_studio_selection',
    {
      title: 'Which shot the user has selected',
      description: 'The shot selected in the studio page right now, with its prompts, note, still and takes. Use it when the user says "this shot" or "the selected one". Free.',
      readOnly: true,
      browser: false,
    },
    () => {
      const sel = studio.selection();
      if (!sel?.running) return { selected: null, note: 'The studio is not running. Start it with flow_studio_open.' };
      if (!sel.shotId) return { selected: null, film: sel.filmId, note: 'No shot is selected in the studio. Ask the user to click one.' };
      const dir = films.resolveDir(sel.filmId);
      const film = films.loadFilm(dir);
      const i = film.shots.findIndex((s) => s.id === sel.shotId);
      if (i < 0) return { selected: null, film: film.title, note: 'The selected shot no longer exists.' };
      return { film: film.title, view: sel.view, selectedAt: sel.at, selected: films.describeShot(dir, film.shots[i], i) };
    },
  );

  // ------------------------------------------------------------ Flow Music

  tool(
    'flow_music_status',
    {
      title: 'Flow Music status',
      description: "Check Google Flow Music (flowmusic.app) in the connector's Chrome window: whether it is signed in (its sign-in is separate from Flow's), the plan, the music credit balance and what a song costs. Music credits are their own balance, not Flow's video credits. Free.",
      readOnly: true,
      site: music,
    },
    () => music.status(),
  );

  tool(
    'flow_music_login',
    {
      title: 'Open Flow Music sign-in',
      description: "Bring Flow Music's sign-in page to the front in the connector's Chrome window so the user can sign in with Google themselves. This tool never types credentials.",
      site: music,
    },
    () => music.login(),
  );

  tool(
    'flow_music_models',
    {
      title: 'Flow Music models and options',
      description: 'Read from Flow Music which Lyria models this account is offered, the options a song takes (lyrics or instrumental, BPM, length, seed) and the download formats. Free.',
      readOnly: true,
      site: music,
    },
    () => music.listModels(),
  );

  tool(
    'flow_music_generate',
    {
      title: 'Generate a song or score (spends music credits)',
      description:
        "Make one track in Google Flow Music with Lyria: a song with lyrics, or an instrumental score. sound describes the genre, instruments, voice, energy and how the track develops over time; lyrics are sung as written (section tags like [Intro], [Build], [Drop], [Chorus], [Outro] shape the structure). Spends the account's Flow Music credits (about 5 a song; the tool reports what the balance actually dropped by). Flow Music shows no price before generating, so dry_run reports the estimate and the balance. Returns a job_id and the song; save the audio with flow_music_download. The shortest length is 60 seconds: for a film, generate the track and place the part you need with flow_film_music.",
      input: {
        sound: z.string().min(1).describe('Genre, instruments, voice, tempo feel, mix, and how it develops, e.g. "starts soft and breathy, builds for 12 seconds, drops into an upbeat club beat, ends on one huge hit"'),
        lyrics: z.string().optional().describe('Words to sing, with optional section tags in square brackets. Leave out to let Flow Music write them, or set instrumental'),
        instrumental: z.boolean().default(false).describe('No vocals'),
        title: z.string().max(100).optional(),
        bpm: z.number().int().min(40).max(240).optional().describe('Tempo; leave out for auto'),
        length_seconds: z.number().int().min(60).max(600).optional().describe('Target length, 60 or more; leave out for auto'),
        seed: z.number().int().min(0).optional(),
        model: z.string().optional().describe('Model name from flow_music_models; default is the one Flow Music has selected'),
        max_credits: z.number().min(0).optional().describe('Refuse if the estimated cost is above this. Defaults to FLOW_MCP_MUSIC_MAX_CREDITS (20)'),
        dry_run: z.boolean().default(false).describe('Fill in the settings and report the estimate and balance, but do not generate'),
        timeout_seconds: z.number().int().min(10).max(600).default(150).describe('How long to wait before returning status "generating"'),
      },
      site: music,
    },
    (a, report) =>
      music.generate({ sound: a.sound, lyrics: a.lyrics, instrumental: a.instrumental, title: a.title, bpm: a.bpm, lengthSeconds: a.length_seconds, seed: a.seed, model: a.model, maxCredits: a.max_credits, dryRun: a.dry_run, waitSeconds: a.timeout_seconds }, report),
  );

  tool(
    'flow_music_job',
    {
      title: 'Check a music job',
      description: 'Status of a track started by flow_music_generate: generating or done, with the song link. Free; call it again instead of generating again.',
      input: {
        job_id: z.string().describe('A job from flow_music_generate'),
        wait_seconds: z.number().int().min(0).max(600).default(0).describe('Keep waiting up to this long for it to finish'),
      },
      readOnly: true,
      site: music,
    },
    (a, report) => music.jobStatus({ jobId: a.job_id, waitSeconds: a.wait_seconds }, report),
  );

  tool(
    'flow_music_list',
    {
      title: 'List my Flow Music songs',
      description: "List the songs in the user's Flow Music library, newest first, with id, title, sound description and length. Free.",
      input: { limit: z.number().int().min(1).max(100).default(20) },
      readOnly: true,
      site: music,
    },
    (a) => music.listSongs(a),
  );

  tool(
    'flow_music_download',
    {
      title: 'Download a song',
      description: "Save a Flow Music song to a local folder with Flow Music's own Download menu and return the file path. Pick it by job_id, song (id or flowmusic.app link) or title; default is the newest. WAV is full quality; MP3 and M4A are smaller. Free.",
      input: {
        job_id: z.string().optional().describe('A job from flow_music_generate'),
        song: z.string().optional().describe('Song id or https://www.flowmusic.app/song/... link'),
        title: z.string().optional().describe('Song title as shown in the library'),
        format: z.enum(['wav', 'mp3', 'm4a']).default('wav'),
        output_dir: z.string().optional().describe('Folder to save into; defaults to ~/.flow-mcp/downloads'),
      },
      site: music,
    },
    (a) => music.download({ jobId: a.job_id, song: a.song, title: a.title, format: a.format, outputDir: a.output_dir }),
  );

  server.registerPrompt(
    'flow_shot',
    {
      title: 'Plan and generate a shot',
      description: 'Turn an idea into a well-formed Flow prompt, test it as a free still, then animate it.',
      argsSchema: { idea: z.string().describe('What the clip should show') },
    },
    ({ idea }) => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: `Make a short video in Google Flow of: ${idea}

Work like this:
1. Call flow_status and flow_list_models. Tell me my options and what a clip costs.
2. Write one prompt covering subject, action, setting, camera (shot size, movement, lens), lighting, style, and sound. One continuous shot, no on-screen text.
3. Generate a still of the opening frame with mode "image" (free) and show me the downloaded file. Revise until I approve.
4. Quote the video cost with dry_run. After I agree, generate the video with the approved image as start_frame.
5. Download it (1080p if offered) and give me the file path.`,
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    'flow_film',
    {
      title: 'Make a short film in the studio',
      description: 'Take an idea to a finished multi-shot film: logline, storyboard, free stills, a workprint, then paid clips and a checked export.',
      argsSchema: { idea: z.string().describe('What the film is about') },
    },
    ({ idea }) => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: `Make a short film in Google Flow about: ${idea}

Work like this, and stop to show me something I can look at after each step:
1. Say the film in two sentences: what happens, and what is different at the end. flow_film_open with that as the logline, then flow_studio_open and give me the link.
2. Add the shots with flow_shot_add, in an order that could not be shuffled: each one causes the next. A still prompt and a motion prompt each.
3. Generate the first still (free), show it to me, and once I like it pin it to the look bible so the other stills match. Then generate the rest of the stills.
4. flow_film_render with workprint=true and open the review sheet. Tell me what you would change before spending anything.
5. flow_film_quote. Tell me the total and my balance, and wait for my yes.
6. Generate the clips one shot at a time. If I say "this shot", use flow_studio_selection.
7. flow_film_render for the final cut. Report the checks, look at the review sheet yourself, and tell me you could not hear the sound.`,
          },
        },
      ],
    }),
  );

  return server;
}

export async function serve() {
  await createServer().connect(new StdioServerTransport());
}
