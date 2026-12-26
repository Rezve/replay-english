/**
 * Checks that ids and paths arriving over IPC cannot reach outside the
 * recordings folder. Deleting a meeting removes a directory recursively, so a
 * bad id must be refused before it touches the disk.
 */
import { app } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { check, section, finish, makeTempDir } from './harness';

// Nested deeper than any `..` below climbs, so even a broken guard stays in the sandbox.
const tmp = path.join(makeTempDir('replay-paths-'), 'a', 'b', 'c', 'userData');
fs.mkdirSync(tmp, { recursive: true });
app.setPath('userData', tmp);

async function refuses(fn: () => unknown): Promise<boolean> {
  try {
    await fn();
    return false;
  } catch (error) {
    return /^Invalid |outside the recordings/.test((error as Error).message);
  }
}

async function main() {
  const audio = await import('../../src/main/services/audio.service');
  const whisper = await import('../../src/main/services/whisper.service');
  const database = path.join(tmp, 'replay.db');
  fs.writeFileSync(database, 'keep me');
  const saved = await audio.saveAudioChunk('m1', 0, new ArrayBuffer(4), 'mic');

  // Bad ids are only ever tried with deletion recorded instead of performed.
  const realRmSync = fs.rmSync;
  const attemptedDeletes: string[] = [];
  fs.rmSync = ((target: fs.PathLike) => { attemptedDeletes.push(String(target)); }) as typeof fs.rmSync;

  section('bad meeting ids');
  for (const id of ['', '.', '..', '../..', '..\\..', 'a/../..']) {
    check(`refuses to delete ${JSON.stringify(id)}`, await refuses(() => audio.cleanupMeetingAudio(id)), true);
    check(`refuses to save into ${JSON.stringify(id)}`, await refuses(() => audio.saveAudioChunk(id, 0, new ArrayBuffer(4))), true);
    check(`refuses to list ${JSON.stringify(id)}`, await refuses(() => audio.getAudioChunks(id)), true);
  }
  check('refuses a prefix that escapes', await refuses(() => audio.saveAudioChunk('m1', 0, new ArrayBuffer(4), '../../x')), true);
  check('refuses a chunk index that escapes', await refuses(() => audio.saveAudioChunk('m1', '/../../x' as unknown as number, new ArrayBuffer(4))), true);
  check('no delete was attempted', attemptedDeletes, []);
  fs.rmSync = realRmSync;

  section('file paths');
  check('accepts a recording', await refuses(() => audio.assertRecordingPath(saved)), false);
  check('refuses the database', await refuses(() => audio.assertRecordingPath(database)), true);
  check('refuses a traversal', await refuses(() => audio.assertRecordingPath(path.join(tmp, 'recordings') + '/../replay.db')), true);
  check('refuses a sibling folder', await refuses(() => audio.assertRecordingPath(path.join(tmp, 'recordings-x', 'a.webm'))), true);

  section('model names');
  check('accepts a model', await refuses(() => whisper.getModelPath('ggml-base.en.bin')), false);
  check('refuses a traversal', await refuses(() => whisper.getModelPath('../replay.db')), true);

  section('normal use');
  audio.cleanupMeetingAudio('m1');
  check('deleting a meeting removes its audio', fs.existsSync(saved), false);

  finish('paths');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
