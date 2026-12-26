/**
 * Runs analyses against a stubbed OpenRouter: the key stays secret, and no
 * failure can be mistaken for a clean recording.
 */
import { app } from 'electron';
import Database from 'better-sqlite3';
import path from 'node:path';
import { check, section, finish, makeTempDir } from './harness';

const tmp = makeTempDir('replay-openrouter-');
app.setPath('userData', tmp);
const dbPath = path.join(tmp, 'replay.db');

const KEY = 'sk-or-v1-secret-abcd';
const MODEL = 'acme/one';

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers });
const reply = (content: unknown) =>
  json(200, { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(content) } }] });

let chatCalls: { auth: string; body: Record<string, unknown> }[] = [];
let respond: (call: number) => Response | Promise<Response> = () => reply({ mistakes: [] });

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  if (url.endsWith('/models')) {
    return json(200, {
      data: [{ id: MODEL, supported_parameters: ['max_tokens', 'response_format'] }],
    });
  }
  if (url === 'https://openrouter.ai/api/v1/chat/completions') {
    chatCalls.push({
      auth: new Headers(init?.headers).get('authorization') ?? '',
      body: JSON.parse(String(init?.body)),
    });
    return respond(chatCalls.length);
  }
  // Anything else would mean the run went to the wrong engine.
  throw new Error(`Unexpected request: ${url}`);
}) as typeof fetch;

async function main() {
  const { applySchema } = await import('../../src/main/db/apply-schema');
  const setup = new Database(dbPath);
  applySchema(setup);
  setup.close();

  const raw = new Database(dbPath);
  const { getSettings, updateSettings, llmTargetFor } = await import('../../src/main/services/settings.service');
  const secrets = await import('../../src/main/services/secrets.service');
  const { runAnalysis, retryFailedSentences } = await import('../../src/main/services/analysis.service');

  /** A meeting of eight sentences: two batches. */
  function seed(id: string) {
    raw.prepare(`INSERT INTO meetings (id,title,recording_mode,grammar_mode,started_at,status) VALUES (?,?,'solo','professional',1,'transcribed')`).run(id, id);
    const text = Array.from({ length: 8 }, (_, i) => `He go to the office number ${i}.`).join(' ');
    raw.prepare(`INSERT INTO transcript_segments (id,meeting_id,chunk_index,segment_index,start_time,end_time,text) VALUES (?,?,0,0,0,60,?)`).run('g' + id, id, text);
    return [{ id: 'g' + id, meetingId: id, chunkIndex: 0, segmentIndex: 0, startTime: 0, endTime: 60, text }] as never;
  }
  const reasons = (id: string) => (raw.prepare(
    'SELECT DISTINCT status, failure_reason FROM sentences WHERE meeting_id=?'
  ).all(id) as { status: string; failure_reason: string | null }[]).map(r => `${r.status}:${r.failure_reason}`);

  async function run(id: string, responder: typeof respond) {
    chatCalls = [];
    respond = responder;
    return runAnalysis(id, seed(id), {
      target: llmTargetFor(await getSettings()),
      mode: 'professional',
      lineByLine: true,
      contextTypes: ['summary', 'fluency'],
    });
  }

  section('the API key');
  await secrets.setOpenRouterKey(`  ${KEY}\n`);
  const stored = (raw.prepare('SELECT value FROM settings').all() as { value: string }[]).map(r => r.value).join();
  check('is not stored as plain text', stored.includes(KEY), false);
  check('reads back trimmed in the main process', await secrets.getOpenRouterKey(), KEY);
  check('never appears in the settings', JSON.stringify(await getSettings()).includes('secret'), false);
  check('shows the renderer only its ending', await secrets.getOpenRouterKeyStatus(), { configured: true, last4: 'abcd' });
  const refused = (promise: Promise<unknown>) => promise.then(() => false, () => true);
  check('cannot be overwritten through settings',
    await refused(updateSettings({ 'secret:openrouterApiKey': 'x' } as never)), true);
  check('rejects text that cannot be a key', await refused(secrets.setOpenRouterKey('two words')), true);

  await updateSettings({ llmProvider: 'openrouter', openrouterModel: MODEL });

  section('failures that every call would repeat');
  for (const [status, reason] of [[401, 'auth'], [402, 'credits']] as const) {
    const id = `m${status}`;
    const result = await run(id, () => json(status, { error: { code: status, message: 'no' } }));
    check(`${status} is asked once, not per batch or analysis`, chatCalls.length, 1);
    check(`${status} marks every sentence unchecked`, reasons(id), [`failed:${reason}`]);
    check(`${status} gives no clean rate`, result.cleanSentenceRate, null);
    check(`${status} fails the run`, result.analysisState, 'failed');
    check(`${status} records each context analysis as failed`, result.failedContextTypes, ['summary', 'fluency']);
  }

  section('a reply that is JSON but not an answer');
  const empty = await run('empty', () => reply({}));
  check('does not count as clean', empty.cleanSentenceRate, null);

  section('a rate limit that clears');
  const limited = await run('limited', call =>
    call === 1 ? json(429, { error: { code: 429 } }, { 'retry-after': '0' }) : reply({ mistakes: [], summary: 's' }));
  check('retries and finishes', limited.analysisState, 'complete');
  check('reports the clean rate', limited.cleanSentenceRate, 100);

  section('a working run');
  const good = await run('good', call => call === 1
    ? reply({ mistakes: [{ sentence_index: 0, original: 'He go', corrected: 'He goes', category: 'Subject-Verb Agreement', rule_key: 'sva.third-person-s', severity: 'major' }] })
    : reply({ mistakes: [], summary: 's' }));
  check('stores the mistake', good.mistakes.map(m => m.correctedText), ['He goes']);
  check('assigns it the pattern for that rule', [good.mistakes[0]?.ruleKey, !!good.mistakes[0]?.patternId], ['sva.third-person-s', true]);
  check('sends the key', chatCalls[0].auth, `Bearer ${KEY}`);
  check('asks for private providers', chatCalls[0].body.provider, { require_parameters: true, data_collection: 'deny' });

  section('changing the engine during a run');
  await run('switch', async () => {
    await updateSettings({ llmProvider: 'ollama' });
    return reply({ mistakes: [], summary: 's' });
  });
  check('leaves the run on its own engine and model',
    [chatCalls.length, chatCalls.every(c => c.body.model === MODEL)], [4, true]);
  await updateSettings({ llmProvider: 'openrouter' });

  section('recovering');
  chatCalls = [];
  respond = () => reply({ mistakes: [] });
  const retried = await retryFailedSentences('m401', {
    target: llmTargetFor(await getSettings()), mode: 'professional', lineByLine: true, contextTypes: [],
  });
  check('re-checks the failed sentences', [retried.cleanSentenceRate, retried.sentencesFailed], [100, 0]);

  section('without a key');
  await secrets.clearOpenRouterKey();
  await run('nokey', () => reply({ mistakes: [] }));
  check('sends nothing', chatCalls.length, 0);
  check('says why', reasons('nokey'), ['failed:auth']);

  raw.close();
  const { closeDb } = await import('../../src/main/db/connection');
  closeDb();
  finish('openrouter');
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
