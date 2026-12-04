#!/usr/bin/env node
// flow-mcp            run the MCP server on stdio (what MCP clients launch)
// flow-mcp login      open the connector's Chrome window so you can sign in to Google
// flow-mcp login music   bring Flow Music's sign-in page to the front (it is separate from Flow's)
// flow-mcp studio [film]   open Flow Studio, the local storyboard and cut editor (127.0.0.1 only)
// flow-mcp doctor     check Node, Chrome, ffmpeg, the DevTools port, and the Flow and Flow Music sign-ins
// flow-mcp inspect    print the controls on the current Flow page (for fixing selectors)
// flow-mcp install-skill [dir]   copy the google-flow skill into ~/.claude/skills (or dir)
import { createRequire } from 'node:module';

const { version } = createRequire(import.meta.url)('../package.json');
const cmd = process.argv[2];

if (!cmd || cmd === 'serve') {
  const { serve } = await import('../src/server.js');
  await serve();
} else if (cmd === 'studio') {
  // flow-mcp studio [film] [--port n] [--no-open] [--no-flow]
  const args = process.argv.slice(3);
  const value = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
  const filmArg = args.find((a, i) => !a.startsWith('--') && args[i - 1] !== '--port');
  const queue = await import('../src/queue.js');
  const films = await import('../src/film.js');
  const studio = await import('../src/studio.js');
  const { findFfmpeg } = await import('../src/render.js');
  queue.setOwner('studio');
  let filmId;
  if (filmArg) {
    try {
      filmId = films.loadFilm(films.resolveDir(filmArg)).id;
    } catch {
      filmId = films.openFilm(filmArg.includes('/') || filmArg.includes('\\') ? { dir: filmArg } : { name: filmArg }).film.id;
      console.log(`Created the film "${filmId}".`);
    }
  }
  const s = await studio.open({ filmId, port: value('--port') ? Number(value('--port')) : undefined, connect: !args.includes('--no-flow'), openBrowser: !args.includes('--no-open') });
  if (s.reused) {
    console.log(`Flow Studio is already running at ${s.url}`);
  } else {
    const ff = findFfmpeg();
    console.log(`Flow Studio is running at ${s.url}`);
    console.log(`Films are kept in ${films.FILMS_DIR}`);
    if (!ff.ok) console.log(`Note: ${ff.message}`);
    console.log('It listens on this computer only. Press Ctrl+C to stop it.');
    const quit = async () => {
      await studio.stop();
      process.exit(0);
    };
    process.on('SIGINT', quit);
    process.on('SIGTERM', quit);
  }
} else if (cmd === 'login') {
  const { getPage, disconnect, PROFILE_DIR } = await import('../src/browser.js');
  const queue = await import('../src/queue.js');
  // Takes the Flow tab's turn like any other job, so it never cuts into a running generation.
  const forMusic = process.argv[3] === 'music';
  let music;
  await queue.run({ label: 'flow-mcp login', kind: 'check' }, async () => {
    if (forMusic) music = await (await import('../src/music.js')).login();
    else await (await getPage()).bringToFront();
  });
  console.log(`Chrome is open with its own profile at ${PROFILE_DIR}`);
  if (forMusic) console.log(music.signedIn ? 'Already signed in to Flow Music.' : 'Sign in to Flow Music in that window (Log in, then your Google account). It is separate from the Flow sign-in and is remembered.');
  else console.log('Sign in to Google in that window. The sign-in is remembered for next time.');
  await disconnect();
} else if (cmd === 'doctor') {
  const b = await import('../src/browser.js');
  const row = (ok, label, detail = '') => console.log(`${ok ? '  ok ' : ' FAIL'}  ${label}${detail ? `  ${detail}` : ''}`);
  const node = Number(process.versions.node.split('.')[0]);
  row(node >= 20, 'Node 20+', `(found ${process.versions.node})`);
  const chrome = b.findChrome();
  row(!!chrome, 'Google Chrome', chrome || '(not found; set FLOW_MCP_CHROME)');
  const { findFfmpeg } = await import('../src/render.js');
  const ff = findFfmpeg();
  row(ff.ok, 'ffmpeg (for the studio cut and flow_film_render)', ff.ok ? ff.version : `(${ff.message})`);
  console.log(`       data folder  ${b.HOME}`);
  console.log(`       downloads    ${b.DOWNLOAD_DIR}`);
  const studio = (await import('../src/studio.js')).selection();
  if (studio.running) console.log(`       studio       running at ${studio.url}`);
  if (chrome) {
    const queue = await import('../src/queue.js');
    try {
      const flow = await import('../src/flow.js');
      // Waits its turn for the Flow tab; gives up quickly if a generation is using it.
      await queue.run(
        { label: 'flow-mcp doctor', kind: 'check' },
        async () => {
          const s = await flow.status();
          row(true, `Chrome DevTools port ${b.PORT}`);
          row(s.signedIn, 'Signed in to Google Flow', s.signedIn ? '' : '(run: flow-mcp login)');
          if (s.signedIn) {
            const c = await flow.credits().catch(() => null);
            if (c) console.log(`       credits      ${c.credits ?? 'unknown'}${c.resets ? ` (resets ${c.resets})` : ''}`);
          }
          // Flow Music is optional and has its own sign-in, so being signed out there is reported, not failed.
          try {
            const m = await (await import('../src/music.js')).status({ quiet: true });
            if (m.signedIn) {
              row(true, 'Signed in to Google Flow Music');
              console.log(`       music credits  ${m.credits ?? 'unknown'} (about ${m.creditsPerSong} a song)`);
            } else console.log('       Flow Music   not signed in (only needed for music; run: flow-mcp login music)');
          } catch (err) {
            console.log(`       Flow Music   could not be checked: ${String(err.message).split('\n')[0]}`);
          }
        },
        { maxWaitMs: 8000 },
      );
    } catch (err) {
      const text = String(err.message).split('\n')[0];
      row(false, /^BUSY/.test(text) ? 'Flow tab is free' : 'Connect to Chrome', text);
    }
    await b.disconnect();
  }
} else if (cmd === 'inspect') {
  const { getPage, disconnect } = await import('../src/browser.js');
  const page = await getPage();
  // Read-only: it looks at the page and does not click, so it does not need the Flow tab's turn.
  const data = await page.evaluate(() => {
    const vis = (el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const sel = 'button, a[href], input, textarea, select, [role], [contenteditable="true"], video';
    return {
      url: location.href,
      title: document.title,
      elements: [...document.querySelectorAll(sel)].filter(vis).map((el) => ({
        tag: el.tagName.toLowerCase(),
        role: el.getAttribute('role') || undefined,
        label: el.getAttribute('aria-label') || undefined,
        text: (el.innerText || '').trim().replace(/\s+/g, ' ').slice(0, 80) || undefined,
        state: el.getAttribute('aria-checked') || el.getAttribute('aria-expanded') || undefined,
      })),
    };
  });
  console.log(JSON.stringify(data, null, 1));
  await disconnect();
} else if (cmd === 'install-skill') {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const from = fileURLToPath(new URL('../skills/google-flow', import.meta.url));
  const to = path.join(path.resolve(process.argv[3] || path.join(os.homedir(), '.claude', 'skills')), 'google-flow');
  fs.mkdirSync(to, { recursive: true });
  fs.cpSync(from, to, { recursive: true });
  console.log(`Installed the google-flow skill to ${to}`);
} else if (cmd === '--version' || cmd === '-v') {
  console.log(version);
} else {
  console.log(`flow-mcp ${version}: unofficial MCP server for Google Flow

Usage:
  flow-mcp           run the MCP server on stdio
  flow-mcp login     open Chrome to sign in to Google once
  flow-mcp login music   open Flow Music's sign-in (separate from Flow's)
  flow-mcp studio [film] [--port n] [--no-open] [--no-flow]
                     open Flow Studio: storyboard, takes, trim and export in your browser
  flow-mcp doctor    check the setup, the Flow sign-in and the Flow Music sign-in
  flow-mcp inspect   print the controls on the current Flow page
  flow-mcp install-skill [dir]   copy the google-flow skill into ~/.claude/skills (or dir)`);
  process.exit(cmd === 'help' || cmd === '--help' || cmd === '-h' ? 0 : 1);
}
