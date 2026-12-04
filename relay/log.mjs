// Structured logs for the relay (#112): one JSON object per line on stdout,
// so `docker compose logs`, journald or any log shipper can filter by
// level and event without parsing prose.
//
//   {"time":"…","level":"info","msg":"relay listening","event":"start",…}
//
// What may never reach a log line (#112): the access token, the metrics
// token, keys, frame contents, and full room ids. Room ids are the hash of
// a room's public key, so a full id together with a link fragment is what
// a log reader should never be handed; a short hash of it (roomTag) is
// enough to tell rooms apart. Call sites only pass fields that are safe,
// and as a second line of defence every line is scrubbed: configured
// secrets are replaced, and anything shaped like a room id or a public key
// (43 base64url characters) is replaced by its tag. That catches ids
// inside error messages, such as a file path in an ENOENT.

import { createHash } from 'node:crypto';

export const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

const ID_RE = /[A-Za-z0-9_-]{43}/g;

/** A short, stable tag for a room: 8 hex characters of SHA-256(id). Not
 * reversible to the id, and not useful for joining the room. */
export function roomTag(roomId) {
  return createHash('sha256').update(String(roomId)).digest('hex').slice(0, 8);
}

export function parseLevel(value) {
  const name = String(value || 'info').toLowerCase();
  if (!(name in LEVELS)) throw new Error(`LOG_LEVEL must be one of ${Object.keys(LEVELS).join(', ')}`);
  return name;
}

/** The parts of an error that help an operator, without the stack's
 * argument values (there are none in V8 stacks) or anything else attached. */
function errorFields(e) {
  if (!(e instanceof Error)) return { message: String(e) };
  const out = { name: e.name, message: e.message };
  if (e.code) out.code = e.code;
  if (e.stack) out.stack = e.stack;
  return out;
}

/**
 * @param {{ level?: string, secrets?: string[], write?: (line: string) => void }} [options]
 *   `write` receives each finished line including its newline; tests use
 *   it to capture output.
 */
export function createLogger({ level = 'info', secrets = [], write } = {}) {
  const threshold = LEVELS[parseLevel(level)];
  const sink = write ?? ((line) => process.stdout.write(line));
  // Longest first, so a secret that contains another is replaced whole.
  const hidden = secrets.filter((s) => typeof s === 'string' && s.length > 0).sort((a, b) => b.length - a.length);

  const scrub = (text) => {
    let out = text;
    for (const s of hidden) out = out.split(s).join('[redacted]');
    return out.replace(ID_RE, (id) => `room:${roomTag(id)}`);
  };

  const emit = (lvl, msg, fields = {}) => {
    if (LEVELS[lvl] < threshold) return;
    const record = { time: new Date().toISOString(), level: lvl, msg, ...fields };
    if (record.err !== undefined) record.err = errorFields(record.err);
    let line;
    try {
      line = JSON.stringify(record);
    } catch {
      line = JSON.stringify({ time: record.time, level: lvl, msg, event: fields.event, note: 'fields not serialisable' });
    }
    // JSON.stringify escapes nothing that the scrub patterns could match
    // across, so scrubbing the serialised line covers every field.
    sink(scrub(line) + '\n');
  };

  return {
    level: parseLevel(level),
    debug: (msg, fields) => emit('debug', msg, fields),
    info: (msg, fields) => emit('info', msg, fields),
    warn: (msg, fields) => emit('warn', msg, fields),
    error: (msg, fields) => emit('error', msg, fields),
  };
}
