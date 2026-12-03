// Unofficial MCP server for Google Flow. Talks MCP over stdio; never write to stdout here.
import { createRequire } from 'node:module';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import * as flow from './flow.js';

const { version } = createRequire(import.meta.url)('../package.json');

const INSTRUCTIONS = `Drives Google Flow (flow.google.com) in a dedicated Chrome window the user signed in to, using the Flow credits on their Google account.

Rules for the calling agent:
- Use these tools for Flow. Do not operate the Flow website with generic browser or computer-use tools; that bypasses the credit guard.
- Video costs credits; images are usually free. Before a paid generation, get the price with dry_run=true (or flow_list_models) and make sure the user wants to spend it. A call is refused when Flow's quote is above max_credits (default: FLOW_MCP_MAX_CREDITS, 100).
- A generation has started only when flow_generate returns a job_id. If it is still generating, poll flow_job with that id. Never resubmit the same prompt because a call timed out.
- Models and options change per account and over time. Read them from flow_list_models instead of guessing names.
- If a tool returns NOT_SIGNED_IN, call flow_login and ask the user to sign in in the Chrome window. Never ask for their password.
- Cheap workflow: iterate on a still image first (free), then animate the approved image with start_frame.`;

export function createServer() {
  const server = new McpServer({ name: 'flow-mcp', version }, { instructions: INSTRUCTIONS });

  // One browser tab, so one tool call at a time.
  let queue = Promise.resolve();
  const run = (fn) => {
    const next = queue.then(fn, fn);
    queue = next.catch(() => {});
    return next;
  };

  const tool = (name, { title, description, input = {}, readOnly = false, destructive = false }, fn) =>
    server.registerTool(
      name,
      { title, description, inputSchema: input, annotations: { title, readOnlyHint: readOnly, destructiveHint: destructive, openWorldHint: true } },
      (args) =>
        run(async () => {
          try {
            const result = await fn(args);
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
            if (!(err instanceof flow.FlowError)) text = `UI_ERROR: ${text}`;
            if (!/^(NOT_SIGNED_IN|BAD_INPUT|JOB_NOT_FOUND|FILE_NOT_FOUND|CHROME_)/.test(text)) {
              const shot = await flow.diagnostic(name);
              if (shot) text += `\nScreenshot of the Flow window at failure: ${shot}`;
            }
            return { isError: true, content: [{ type: 'text', text }] };
          }
        }),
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

  return server;
}

export async function serve() {
  await createServer().connect(new StdioServerTransport());
}
