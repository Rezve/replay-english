import { Ollama } from 'ollama';
import { getSettings } from './settings.service';

let client: Ollama | null = null;
let clientHost: string | null = null;

async function getClient(): Promise<Ollama> {
  const { ollamaHost } = await getSettings();
  if (!client || clientHost !== ollamaHost) {
    client = new Ollama({ host: ollamaHost });
    clientHost = ollamaHost;
  }
  return client;
}

// --- discovery ---

export async function isOllamaRunning(): Promise<boolean> {
  try {
    await (await getClient()).list();
    return true;
  } catch {
    return false;
  }
}

export async function isModelAvailable(modelName: string): Promise<boolean> {
  try {
    const models = await (await getClient()).list();
    return models.models.some(m => m.name === modelName || m.name.startsWith(modelName + ':'));
  } catch {
    return false;
  }
}

export async function listInstalledModels(): Promise<string[]> {
  try {
    const models = await (await getClient()).list();
    return models.models.map(m => m.name);
  } catch {
    return [];
  }
}

export async function pullModel(modelName: string): Promise<void> {
  await (await getClient()).pull({ model: modelName });
}

// --- chat ---

/** One JSON-mode call, returning the raw reply. Throws on failure. */
export async function chat(
  systemPrompt: string,
  userPrompt: string,
  modelName: string,
  numPredict: number
): Promise<string> {
  const { llmNumCtx } = await getSettings();
  const response = await (await getClient()).chat({
    model: modelName,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
    format: 'json',
    options: {
      temperature: 0.3,
      // Without an explicit num_ctx the server default (often 2048) silently
      // truncates long prompts, which reads downstream as "no mistakes".
      num_ctx: llmNumCtx,
      num_predict: numPredict,
    },
  });
  return response.message.content;
}
