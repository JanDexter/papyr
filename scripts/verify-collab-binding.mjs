// Verifies the live yCollab <-> CodeMirror binding inside the running Tauri
// app (the gap tracked by issue #26).
//
// Connects an independent Yjs client to the same room the app is bound to and
// checks two things:
//   1. the app pushed its editor content into the shared room (app -> room)
//   2. text inserted from here shows up in the app's editor (room -> app)
//
// (2) has to be confirmed by looking at the app window; this script prints the
// marker it injected so it can be checked via UI Automation or by eye.
//
// Usage:
//   node scripts/verify-collab-binding.mjs <workspaceId> <projectId> [file]
import * as Y from 'yjs';

const SERVER = process.env.PAPYR_SYNC_URL || 'http://127.0.0.1:8787';
const [workspaceId, projectId, file = 'main.tex'] = process.argv.slice(2);
if (!workspaceId || !projectId) {
  console.error('usage: node scripts/verify-collab-binding.mjs <workspaceId> <projectId> [file]');
  process.exit(2);
}

const roomId = `${workspaceId}::tex::${encodeURIComponent(projectId)}::${encodeURIComponent(file)}`;

const { token } = await (await fetch(`${SERVER}/workspaces/${workspaceId}/join`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ displayName: 'CollabVerifier' }),
})).json();

const doc = new Y.Doc();
const text = doc.getText('content');
const ws = new WebSocket(
  `${SERVER.replace(/^http/, 'ws')}/rooms/${encodeURIComponent(roomId)}/connect?token=${encodeURIComponent(token)}`
);
ws.binaryType = 'arraybuffer';

doc.on('update', (update, origin) => {
  if (origin === 'remote') return;
  if (ws.readyState === WebSocket.OPEN) ws.send(update);
});
ws.addEventListener('message', (ev) => {
  const d = ev.data instanceof ArrayBuffer ? new Uint8Array(ev.data) : null;
  if (d?.length) Y.applyUpdate(doc, d, 'remote');
});

const opened = await new Promise((res) => {
  ws.addEventListener('open', () => res(true));
  ws.addEventListener('error', () => res(false));
  setTimeout(() => res(false), 5000);
});
if (!opened) { console.error('FAIL: could not connect to room'); process.exit(1); }
console.log(`connected to ${roomId}`);

await new Promise((r) => setTimeout(r, 1500));
const fromApp = text.toString();
console.log(`\n[1] app -> room: ${fromApp.length} chars received`);
if (fromApp.includes('\\documentclass')) {
  console.log('    PASS: app pushed its LaTeX document into the shared room');
  console.log('    ' + JSON.stringify(fromApp.slice(0, 90)) + '…');
} else {
  console.log('    FAIL: room has no LaTeX content from the app');
  console.log('    got: ' + JSON.stringify(fromApp.slice(0, 120)));
  process.exit(1);
}

const marker = `PAPYR_COLLAB_OK_${Date.now()}`;
text.insert(0, `% ${marker}\n`);
console.log(`\n[2] room -> app: inserted marker ${marker}`);
console.log('    Check the app editor for this line to confirm the reverse direction.');
await new Promise((r) => setTimeout(r, 1500));
console.log(`    round-trip doc now ${text.toString().length} chars`);
console.log(`\nMARKER=${marker}`);
process.exit(0);
