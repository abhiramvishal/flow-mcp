#!/usr/bin/env node
// flow-mcp            run the MCP server on stdio (what MCP clients launch)
// flow-mcp login      open the connector's Chrome window so you can sign in to Google
// flow-mcp doctor     check Node, Chrome, the DevTools port, and the Flow sign-in
// flow-mcp inspect    print the controls on the current Flow page (for fixing selectors)
// flow-mcp install-skill [dir]   copy the google-flow skill into ~/.claude/skills (or dir)
import { createRequire } from 'node:module';

const { version } = createRequire(import.meta.url)('../package.json');
const cmd = process.argv[2];

if (!cmd || cmd === 'serve') {
  const { serve } = await import('../src/server.js');
  await serve();
} else if (cmd === 'login') {
  const { getPage, disconnect, PROFILE_DIR } = await import('../src/browser.js');
  const page = await getPage();
  await page.bringToFront();
  console.log(`Chrome is open with its own profile at ${PROFILE_DIR}`);
  console.log('Sign in to Google in that window. The sign-in is remembered for next time.');
  await disconnect();
} else if (cmd === 'doctor') {
  const b = await import('../src/browser.js');
  const row = (ok, label, detail = '') => console.log(`${ok ? '  ok ' : ' FAIL'}  ${label}${detail ? `  ${detail}` : ''}`);
  const node = Number(process.versions.node.split('.')[0]);
  row(node >= 20, 'Node 20+', `(found ${process.versions.node})`);
  const chrome = b.findChrome();
  row(!!chrome, 'Google Chrome', chrome || '(not found; set FLOW_MCP_CHROME)');
  console.log(`       data folder  ${b.HOME}`);
  console.log(`       downloads    ${b.DOWNLOAD_DIR}`);
  if (chrome) {
    try {
      const flow = await import('../src/flow.js');
      const s = await flow.status();
      row(true, `Chrome DevTools port ${b.PORT}`);
      row(s.signedIn, 'Signed in to Google Flow', s.signedIn ? '' : '(run: flow-mcp login)');
      if (s.signedIn) {
        const c = await flow.credits().catch(() => null);
        if (c) console.log(`       credits      ${c.credits ?? 'unknown'}${c.resets ? ` (resets ${c.resets})` : ''}`);
      }
    } catch (err) {
      row(false, 'Connect to Chrome', String(err.message).split('\n')[0]);
    }
    await b.disconnect();
  }
} else if (cmd === 'inspect') {
  const { getPage, disconnect } = await import('../src/browser.js');
  const page = await getPage();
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
  flow-mcp doctor    check the setup
  flow-mcp inspect   print the controls on the current Flow page
  flow-mcp install-skill [dir]   copy the google-flow skill into ~/.claude/skills (or dir)`);
  process.exit(cmd === 'help' || cmd === '--help' || cmd === '-h' ? 0 : 1);
}
