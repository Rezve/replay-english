import { isWhisperAvailable, isModelAvailable as isWhisperModelAvailable, canDownloadWhisperBinary } from './whisper.service';
import { isOllamaRunning, isModelAvailable as isOllamaModelAvailable } from './ollama.service';
import { getOpenRouterStatus } from './openrouter.service';
import { getSettings } from './settings.service';
import type { OpenRouterStatus, PrerequisiteStatus, ModelCheckResult } from '../../shared/types';

function isFFmpegAvailable(): boolean {
  try {
    // ffmpeg-static provides the binary path
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const ffmpegPath = require('ffmpeg-static');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const fs = require('node:fs');
    return fs.existsSync(ffmpegPath);
  } catch {
    return false;
  }
}

/** Checks only the engine in use, so OpenRouter users are not told Ollama is missing. */
async function checkEngine(ollamaModel: string): Promise<{
  openrouter: OpenRouterStatus | null;
  ollamaRunning: boolean;
  ollamaModelAvailable: boolean;
}> {
  const { llmProvider, openrouterModel } = await getSettings();
  if (llmProvider === 'openrouter') {
    return {
      openrouter: await getOpenRouterStatus(openrouterModel),
      ollamaRunning: false,
      ollamaModelAvailable: false,
    };
  }
  const ollamaRunning = await isOllamaRunning();
  return {
    openrouter: null,
    ollamaRunning,
    ollamaModelAvailable: ollamaRunning && await isOllamaModelAvailable(ollamaModel),
  };
}

export async function checkPrerequisites(
  whisperModel: string,
  ollamaModel: string,
): Promise<PrerequisiteStatus> {
  const { openrouter, ollamaRunning, ollamaModelAvailable } = await checkEngine(ollamaModel);

  return {
    whisperBinary: isWhisperAvailable(),
    whisperBinaryDownloadable: canDownloadWhisperBinary(),
    whisperModel: isWhisperModelAvailable(whisperModel),
    openrouter,
    ollamaRunning,
    ollamaModel: ollamaModelAvailable,
    ffmpeg: isFFmpegAvailable(),
  };
}

export async function checkModelStatus(
  whisperModel: string,
  ollamaModel: string,
): Promise<ModelCheckResult> {
  const { openrouter, ollamaRunning, ollamaModelAvailable } = await checkEngine(ollamaModel);

  return {
    whisperModel: { name: whisperModel, available: isWhisperModelAvailable(whisperModel) },
    openrouter,
    ollamaModel: { name: ollamaModel, available: ollamaModelAvailable, ollamaRunning },
  };
}
