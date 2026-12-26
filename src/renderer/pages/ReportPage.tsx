import React, { useEffect, useState, useRef, useCallback } from 'react';
import { useParams, useNavigate, useSearchParams } from 'react-router-dom';
import {
  ArrowLeft,
  Clock,
  AlertTriangle,
  ChevronLeft,
  ChevronRight,
  Loader2,
  RefreshCw,
  X,
  Play,
  Pause,
  Volume2,
  Square,
  Download,
  Copy,
} from 'lucide-react';
import { api } from '../lib/api';
import { buildTranscriptParagraphs } from '../../shared/transcript';
import { formatCleanRate, encouragementFor } from '../../shared/metrics';
import { MODE_ANALYSES, GRAMMAR_RULES } from '../../shared/constants';
import { CorrectedConversation } from '../components/report/CorrectedConversation';
import { SentenceLine } from '../components/report/SentenceLine';
import { RetranscribeDialog, whisperModelLabel } from '../components/report/RetranscribeDialog';

/**
 * Measures a recorded chunk's real length. MediaRecorder WebM blobs often
 * report Infinity until the element seeks, so nudge it to the end first.
 */
function measureBlobDuration(url: string): Promise<number | null> {
  return new Promise(resolve => {
    const audio = new Audio();
    let settled = false;
    const finish = (value: number | null) => {
      if (settled) return;
      settled = true;
      audio.src = '';
      resolve(value);
    };

    audio.preload = 'metadata';
    audio.onloadedmetadata = () => {
      if (Number.isFinite(audio.duration)) return finish(audio.duration);
      // Forces the browser to resolve the real duration.
      audio.currentTime = Number.MAX_SAFE_INTEGER;
    };
    audio.ontimeupdate = () => {
      if (Number.isFinite(audio.duration)) finish(audio.duration);
    };
    audio.onerror = () => finish(null);
    // Don't let an undecodable chunk stall the whole table.
    setTimeout(() => finish(Number.isFinite(audio.duration) ? audio.duration : null), 5000);
    audio.src = url;
  });
}

/** Index of the chunk containing an absolute transcript time. */
function chunkIndexForTime(chunkStartTimes: number[], timeSeconds: number): number {
  let index = 0;
  for (let i = 0; i < chunkStartTimes.length; i++) {
    if (chunkStartTimes[i] <= timeSeconds) index = i;
    else break;
  }
  return index;
}
import type {
  MeetingWithAnalysis,
  Mistake,
  MistakeSeverity,
  ProgressEvent,
  AnalysisBatchEvent,
  ContextAnalysisType,
  GrammarFullResult,
  SummaryResult,
  ActionItemsResult,
  VocabularyResult,
  FluencyResult,
  AudioChunkInfo,
  AppSettings,
  ProcessMeetingOptions,
  TranscriptChunkEvent,
} from '../../shared/types';

type ReportTab = 'transcript' | 'line-by-line' | ContextAnalysisType;

const TAB_LABELS: Record<ReportTab, string> = {
  transcript: 'Transcript',
  'line-by-line': 'Line-by-Line',
  grammar_full: 'Grammar (Full)',
  summary: 'Summary',
  action_items: 'Action Items',
  vocabulary: 'Vocabulary',
  fluency: 'Fluency',
};

async function getMissingWhisperPart(): Promise<string | null> {
  const prereqs = await api.checkPrerequisites();
  if (!prereqs.whisperBinary) return 'The Whisper transcription engine is not installed.';
  if (!prereqs.whisperModel) return 'The Whisper speech model is not downloaded.';
  return null;
}

function formatTime(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

function formatDuration(seconds: number | null): string {
  if (!seconds) return '--';
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${mins}m ${secs}s`;
}

const severityColors = {
  minor: 'border-yellow-500/30 bg-yellow-500/5',
  moderate: 'border-orange-500/30 bg-orange-500/5',
  major: 'border-red-500/30 bg-red-500/5',
};

const severityBadge = {
  minor: 'bg-yellow-500/20 text-yellow-400',
  moderate: 'bg-orange-500/20 text-orange-400',
  major: 'bg-red-500/20 text-red-400',
};

const ruleByKey = new Map(GRAMMAR_RULES.map(r => [r.key, r]));

const SEVERITY_ORDER: Record<MistakeSeverity, number> = { major: 0, moderate: 1, minor: 2 };

export function ReportPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const [meeting, setMeeting] = useState<MeetingWithAnalysis | null>(null);
  const [loading, setLoading] = useState(true);
  const [selectedMistake, setSelectedMistake] = useState<Mistake | null>(null);
  const [mistakeIndex, setMistakeIndex] = useState(0);
  const [progress, setProgress] = useState<ProgressEvent | null>(null);
  const [reanalyzing, setReanalyzing] = useState(false);
  const [retryingFailed, setRetryingFailed] = useState(false);
  const [searchParams] = useSearchParams();
  const [groupBy, setGroupBy] = useState<'order' | 'pattern' | 'severity'>('order');
  const [severityFilter, setSeverityFilter] = useState<MistakeSeverity[]>(['minor', 'moderate', 'major']);
  // Default on: seeing what you said correctly is half of knowing where you stand.
  const [showCorrect, setShowCorrect] = useState(true);
  const [rejectingMistake, setRejectingMistake] = useState(false);
  // Set once the ?t= deep link from the review queue has been honoured, so it
  // does not re-seek every time the audio table changes.
  const deepLinkPlayedRef = useRef(false);
  // Clean rate of the previous completed recording in the same mode, for the
  // one comparison the header is allowed to make.
  const [previousCleanRate, setPreviousCleanRate] = useState<number | null>(null);
  const [processingError, setProcessingError] = useState<string | null>(null);
  const [needsSetup, setNeedsSetup] = useState(false);
  const [activeTab, setActiveTab] = useState<ReportTab>('transcript');
  const processingStartedRef = React.useRef(false);
  // Which retranscribe dialog is open, if any.
  const [retranscribeMode, setRetranscribeMode] = useState<'all' | 'resume' | null>(null);
  const [defaultWhisperModel, setDefaultWhisperModel] = useState('');

  // Audio player state
  const [audioChunks, setAudioChunks] = useState<AudioChunkInfo[]>([]);
  const [audioBlobUrls, setAudioBlobUrls] = useState<string[]>([]);
  const [currentChunkIdx, setCurrentChunkIdx] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [audioCurrentTime, setAudioCurrentTime] = useState(0);
  const [audioDuration, setAudioDuration] = useState(0);
  const [audioExpanded, setAudioExpanded] = useState(false);
  const audioRef = useRef<HTMLAudioElement>(null);
  // Absolute transcript time each chunk starts at, measured from the chunks
  // themselves — the configured chunk duration is only a target.
  const [chunkStartTimes, setChunkStartTimes] = useState<number[]>([]);
  const [chunkDurationSeconds, setChunkDurationSeconds] = useState(300);

  const handleReAnalyze = async () => {
    if (!meeting || !id) return;
    setReanalyzing(true);
    setSelectedMistake(null);
    setMistakeIndex(0);
    setMeeting(prev => prev ? { ...prev, mistakes: [], totalMistakes: 0, cleanSentenceRate: null, analysisState: 'running', status: 'analyzing' } : prev);
    try {
      await api.reAnalyzeMeeting(id);
      const data = await api.getMeeting(id);
      setMeeting(data);
    } catch (err: any) {
      console.error('Re-analysis failed:', err);
      alert(`Re-analysis failed: ${err?.message || 'Unknown error'}`);
      const data = await api.getMeeting(id);
      setMeeting(data);
    } finally {
      setReanalyzing(false);
    }
  };

  /**
   * Dismisses a false positive. The sentence may become clean again, so the
   * meeting is reloaded to pick up its recalculated rate.
   */
  const handleRejectMistake = async (mistakeId: string) => {
    if (!id) return;
    setRejectingMistake(true);
    try {
      await api.updateOccurrenceState(mistakeId, 'rejected');
      setSelectedMistake(null);
      setMeeting(await api.getMeeting(id));
    } catch (err) {
      console.error('Could not dismiss that mistake:', err);
    } finally {
      setRejectingMistake(false);
    }
  };

  /** Re-check only the sentences that were never successfully analysed. */
  const handleRetryFailed = async () => {
    if (!id) return;
    setRetryingFailed(true);
    try {
      await api.retryFailedSentences(id);
      setMeeting(await api.getMeeting(id));
    } catch (err: any) {
      console.error('Retry failed:', err);
      alert(`Could not re-check those sentences: ${err?.message || 'Unknown error'}`);
    } finally {
      setRetryingFailed(false);
    }
  };

  /**
   * Transcribes again. `resume` keeps the parts already transcribed and redoes
   * the rest; otherwise everything is replaced. The model, when given, applies
   * to this run only.
   */
  const handleTranscribe = async (options: ProcessMeetingOptions) => {
    if (!id) return;
    setRetranscribeMode(null);
    setProcessingError(null);
    setReanalyzing(true);
    setSelectedMistake(null);
    setMistakeIndex(0);
    setMeeting(prev => prev ? {
      ...prev,
      status: 'transcribing',
      // Cleared so the transcript tab builds from the segments as they arrive.
      transcript: null,
      ...(options.resume ? {} : { segments: [], transcriptChunks: [] }),
      sentences: [],
      mistakes: [],
      analyses: [],
      totalMistakes: 0,
      cleanSentenceRate: null,
      analysisState: 'none',
    } : prev);
    try {
      // The model itself is checked by the dialog and again by the backend.
      const prereqs = await api.checkPrerequisites();
      if (!prereqs.whisperBinary) {
        setNeedsSetup(true);
        throw new Error('The Whisper transcription engine is not installed.');
      }
      setNeedsSetup(false);
      await api.processMeeting(id, options);
    } catch (err: any) {
      console.error('Retranscription failed:', err);
      setProcessingError(err?.message || 'Unknown error');
    } finally {
      setReanalyzing(false);
      const data = await api.getMeeting(id);
      setMeeting(data);
    }
  };

  const handleExportTranscript = () => {
    if (!meeting || meeting.segments.length === 0) return;
    const date = new Date(meeting.startedAt).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
    const lines = [
      meeting.title,
      date,
      '',
      ...meeting.segments.map(s =>
        s.translatedText
          ? `[${formatTime(s.startTime)}] ${s.text}\n                     → ${s.translatedText}`
          : `[${formatTime(s.startTime)}] ${s.text}`
      ),
    ];
    const blob = new Blob([lines.join('\n')], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${meeting.title.replace(/[^a-z0-9]/gi, '_')}_transcript.txt`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const [stoppingTranscription, setStoppingTranscription] = useState(false);

  /**
   * Kills the running whisper. The parts already transcribed are kept, so the
   * user can resume — with this model or another — instead of starting over.
   */
  const handleStopTranscription = async () => {
    if (!id) return;
    setStoppingTranscription(true);
    try {
      await api.stopTranscription(id);
      // The running processMeeting call reloads the meeting once whisper dies;
      // this covers a stale run left by a crash, which has nothing to resolve.
      setMeeting(await api.getMeeting(id));
      setProgress(null);
    } catch (err) {
      console.error('Failed to stop transcription:', err);
    } finally {
      setStoppingTranscription(false);
    }
  };

  const handleStopAnalysis = async () => {
    if (!id) return;
    try {
      await api.stopAnalysis(id);
      const data = await api.getMeeting(id);
      setMeeting(data);
      setProgress(null);
    } catch (err: any) {
      console.error('Failed to stop analysis:', err);
    }
  };

  const handleStartAnalysis = async () => {
    if (!id) return;
    setReanalyzing(true);
    setSelectedMistake(null);
    setMistakeIndex(0);
    setMeeting(prev => prev ? { ...prev, mistakes: [], totalMistakes: 0, cleanSentenceRate: null, analysisState: 'running', status: 'analyzing' } : prev);
    try {
      await api.startAnalysis(id);
      const data = await api.getMeeting(id);
      setMeeting(data);
    } catch (err: any) {
      console.error('Analysis failed:', err);
      alert(`Analysis failed: ${err?.message || 'Unknown error'}`);
      const data = await api.getMeeting(id);
      setMeeting(data);
    } finally {
      setReanalyzing(false);
    }
  };

  const [runningTab, setRunningTab] = useState<ContextAnalysisType | null>(null);

  const handleRunSingleAnalysis = async (type: ContextAnalysisType) => {
    if (!id) return;
    setRunningTab(type);
    try {
      await api.runSingleContextAnalysis(id, type);
      const data = await api.getMeeting(id);
      setMeeting(data);
    } catch (err: any) {
      console.error(`Analysis '${type}' failed:`, err);
      alert(`Analysis failed: ${err?.message || 'Unknown error'}`);
    } finally {
      setRunningTab(null);
    }
  };

  // Load audio chunks when meeting is available
  useEffect(() => {
    if (!id) return;
    let cancelled = false;

    const loadAudio = async () => {
      const chunks = await api.getAudioChunks(id);
      if (cancelled || chunks.length === 0) return;
      setAudioChunks(chunks);

      // Load all chunks as blob URLs
      const urls: string[] = [];
      for (const chunk of chunks) {
        const buffer = await api.readAudioChunk(id, chunk.filename);
        if (cancelled) {
          urls.forEach(u => URL.revokeObjectURL(u));
          return;
        }
        if (buffer) {
          const blob = new Blob([buffer], { type: 'audio/webm' });
          urls.push(URL.createObjectURL(blob));
        }
      }
      setAudioBlobUrls(urls);

      // Build the cumulative start-time table the segment seek relies on.
      const starts: number[] = [];
      let elapsed = 0;
      for (const url of urls) {
        starts.push(elapsed);
        const measured = await measureBlobDuration(url);
        if (cancelled) return;
        elapsed += measured ?? chunkDurationSeconds;
      }
      setChunkStartTimes(starts);
    };

    loadAudio();
    return () => {
      cancelled = true;
    };
  }, [id]);

  // Revoke blob URLs on unmount
  useEffect(() => {
    return () => {
      audioBlobUrls.forEach(u => URL.revokeObjectURL(u));
    };
  }, [audioBlobUrls]);

  // Audio playback handlers
  const handlePlayPause = useCallback(() => {
    const audio = audioRef.current;
    if (!audio) return;
    if (isPlaying) {
      audio.pause();
    } else {
      audio.play();
    }
  }, [isPlaying]);

  const handleAudioTimeUpdate = useCallback(() => {
    const audio = audioRef.current;
    if (!audio) return;
    setAudioCurrentTime(audio.currentTime);
  }, []);

  const handleAudioLoadedMetadata = useCallback(() => {
    const audio = audioRef.current;
    if (!audio) return;
    setAudioDuration(audio.duration);
  }, []);

  const handleAudioEnded = useCallback(() => {
    // Auto-advance to next chunk
    if (currentChunkIdx < audioBlobUrls.length - 1) {
      setCurrentChunkIdx(prev => prev + 1);
      setTimeout(() => audioRef.current?.play(), 50);
    } else {
      setIsPlaying(false);
    }
  }, [currentChunkIdx, audioBlobUrls.length]);

  const handleSeek = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    const audio = audioRef.current;
    if (!audio || !audioDuration) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const ratio = (e.clientX - rect.left) / rect.width;
    audio.currentTime = ratio * audioDuration;
  }, [audioDuration]);

  const handlePlayFromTime = useCallback((timeSeconds: number) => {
    if (audioBlobUrls.length === 0) return;
    // Fall back to the configured duration only until the table is measured.
    const chunkIdx = chunkStartTimes.length === audioBlobUrls.length
      ? chunkIndexForTime(chunkStartTimes, timeSeconds)
      : Math.min(Math.floor(timeSeconds / chunkDurationSeconds), audioBlobUrls.length - 1);
    const chunkStart = chunkStartTimes[chunkIdx] ?? chunkIdx * chunkDurationSeconds;
    const offset = Math.max(0, timeSeconds - chunkStart);

    setAudioExpanded(true);

    if (chunkIdx === currentChunkIdx) {
      // Same chunk — just seek and play
      const audio = audioRef.current;
      if (audio) {
        audio.currentTime = offset;
        audio.play();
      }
    } else {
      // Different chunk — switch, then seek after load
      setCurrentChunkIdx(chunkIdx);
      setTimeout(() => {
        const audio = audioRef.current;
        if (audio) {
          audio.currentTime = offset;
          audio.play();
        }
      }, 100);
    }
  }, [audioBlobUrls.length, currentChunkIdx, chunkStartTimes, chunkDurationSeconds]);

  useEffect(() => {
    if (!id) return;

    // Load chunk duration from settings for audio playback
    api.getSettings().then((s: AppSettings) => {
      setChunkDurationSeconds(s.chunkDurationSeconds);
      setDefaultWhisperModel(s.whisperModel);
    }).catch(console.error);

    // Reset the processing flag when the effect runs
    processingStartedRef.current = false;

    const loadMeeting = async () => {
      const data = await api.getMeeting(id);
      setMeeting(data);
      setLoading(false);

      // The most recent earlier recording in the same mode, so "up from X%"
      // compares like with like rather than solo practice against a meeting.
      if (data) {
        api.listMeetings({ status: 'completed' })
          .then(all => {
            const previous = all
              .filter(m =>
                m.id !== data.id &&
                m.startedAt < data.startedAt &&
                m.recordingMode === data.recordingMode &&
                m.cleanSentenceRate !== null
              )
              .sort((a, b) => b.startedAt - a.startedAt)[0];
            setPreviousCleanRate(previous?.cleanSentenceRate ?? null);
          })
          .catch(console.error);
      }

      // Auto-start processing if meeting is in transcribing status
      if (data && data.status === 'transcribing' && !processingStartedRef.current) {
        processingStartedRef.current = true;
        startProcessing(data.id);
      }
    };

    const startProcessing = async (meetingId: string) => {
      try {
        // Check prerequisites before processing
        const missing = await getMissingWhisperPart();
        if (missing) {
          await api.updateMeetingStatus(meetingId, 'failed');
          setProcessingError(missing);
          setNeedsSetup(true);
          loadMeeting();
          return;
        }

        // The backend finds the audio chunks itself. Resuming is the same as a
        // fresh run for a new recording, and after a crash or restart it
        // keeps the parts already transcribed instead of starting over.
        await api.processMeeting(meetingId, { resume: true });

        // Reload meeting after processing
        loadMeeting();
      } catch (err: any) {
        console.error('Processing failed:', err);
        const errorMsg = err?.message || 'Unknown error';
        setProcessingError(errorMsg);
        // The backend marks the meeting failed itself; only do it here if it died before that
        const current = await api.getMeeting(meetingId);
        if (current && current.status === 'transcribing') {
          await api.updateMeetingStatus(meetingId, 'failed');
        }
        loadMeeting();
      }
    };

    loadMeeting();

    // Listen for progress events
    let prevStage: string | null = null;
    const unsubProgress = api.onProgress((event: ProgressEvent) => {
      setProgress(event);
      // Reload transcript when transcription finishes and analysis begins
      if (prevStage === 'transcribing' && event.stage === 'analyzing') {
        loadMeeting();
      }
      // Reload full meeting data when analysis completes (for score/stats)
      if (event.current === event.total && event.stage === 'analyzing') {
        setTimeout(loadMeeting, 1000);
      }
      // Reload when context analyses complete
      if (event.stage === 'context-analyzing' && event.current === 1) {
        setTimeout(loadMeeting, 500);
      }
      prevStage = event.stage;
    });

    // Listen for batch results — show mistakes as they arrive
    const unsubBatch = api.onAnalysisBatch((event: AnalysisBatchEvent) => {
      if (event.meetingId !== id) return;
      setMeeting(prev => {
        if (!prev) return prev;
        const existingIds = new Set(prev.mistakes.map(m => m.id));
        const newMistakes = event.mistakes.filter(m => !existingIds.has(m.id));
        if (newMistakes.length === 0) return prev;
        return {
          ...prev,
          mistakes: [...prev.mistakes, ...newMistakes],
          totalMistakes: prev.totalMistakes + newMistakes.length,
        };
      });
    });

    // Each part's text is committed as soon as it is transcribed; pull it in so
    // a long recording can be read while the rest is still being transcribed.
    const unsubChunk = api.onTranscriptChunk((event: TranscriptChunkEvent) => {
      if (event.meetingId !== id) return;
      api.getMeeting(id)
        .then(data => {
          if (!data) return;
          setMeeting(prev => prev
            ? { ...prev, segments: data.segments, transcriptChunks: data.transcriptChunks }
            : data);
        })
        .catch(console.error);
    });

    return () => {
      unsubProgress();
      unsubBatch();
      unsubChunk();
    };
  }, [id]);

  const navigateMistake = (direction: 'prev' | 'next') => {
    if (!meeting) return;
    // Dismissed occurrences are skipped — they are no longer mistakes.
    const mistakes = meeting.mistakes.filter(m => m.occurrenceState !== 'rejected');
    if (mistakes.length === 0) return;
    const newIndex = direction === 'next'
      ? Math.min(mistakeIndex + 1, mistakes.length - 1)
      : Math.max(mistakeIndex - 1, 0);
    setMistakeIndex(newIndex);
    setSelectedMistake(mistakes[newIndex]);
  };

  // Built from the same constant the analyses are capped by, so a tab that can
  // never be filled for this mode is not offered at all.
  const allTabs: ReportTab[] = [
    'transcript',
    ...MODE_ANALYSES[meeting?.recordingMode ?? 'meeting'].map(kind =>
      kind === 'line_by_line' ? ('line-by-line' as const) : kind
    ),
  ];

  // Opening a solo report while Action Items was selected would otherwise leave
  // the panel area blank.
  useEffect(() => {
    if (!allTabs.includes(activeTab)) setActiveTab('transcript');
  }, [allTabs, activeTab]);

  // "Hear it" in the review queue arrives as ?t=<seconds>&tab=line-by-line.
  // Wait for the measured chunk table, or the seek would use the fallback math.
  useEffect(() => {
    if (deepLinkPlayedRef.current) return;
    const rawTime = searchParams.get('t');
    if (!rawTime) return;

    const requestedTab = searchParams.get('tab') as ReportTab | null;
    if (requestedTab && allTabs.includes(requestedTab)) setActiveTab(requestedTab);

    const seconds = parseFloat(rawTime);
    if (!Number.isFinite(seconds)) return;
    if (audioBlobUrls.length === 0 || chunkStartTimes.length !== audioBlobUrls.length) return;

    deepLinkPlayedRef.current = true;
    handlePlayFromTime(seconds);
  }, [searchParams, allTabs, audioBlobUrls.length, chunkStartTimes, handlePlayFromTime]);

  if (loading) {
    return (
      <div className="flex items-center justify-center h-full">
        <Loader2 size={32} className="text-blue-500 animate-spin" />
      </div>
    );
  }

  if (!meeting) {
    return (
      <div className="flex flex-col items-center justify-center h-full">
        <p className="text-slate-400">Meeting not found</p>
        <button onClick={() => navigate('/meetings')} className="text-blue-400 hover:text-blue-300 mt-2">
          Back to meetings
        </button>
      </div>
    );
  }

  const isProcessing = meeting.status === 'transcribing' || meeting.status === 'analyzing' || reanalyzing;
  const isRunningContext = runningTab !== null || (progress?.stage === 'context-analyzing' && progress?.current === 0);

  const transcriptChunks = meeting.transcriptChunks ?? [];
  const failedChunks = transcriptChunks.filter(c => c.status === 'failed');
  const okChunks = transcriptChunks.filter(c => c.status === 'ok');
  const usedWhisperModels = [...new Set(okChunks.map(c => c.whisperModel))];
  // Parked mid-run (Stop, or the app closing) rather than broken: nothing
  // failed, some parts are done, the rest were simply never reached. (All
  // parts done with no speech found is a real failure, hence the count.)
  const transcriptionStopped = meeting.status === 'failed' && failedChunks.length === 0 &&
    okChunks.length > 0 && okChunks.length < audioChunks.length;

  const liveMistakes = meeting.mistakes.filter(m => m.occurrenceState !== 'rejected');

  const sentenceById = new Map(meeting.sentences.map(s => [s.id, s]));

  const mistakesBySentence = new Map<string, typeof liveMistakes>();
  for (const m of liveMistakes) {
    if (!severityFilter.includes(m.severity)) continue;
    const list = mistakesBySentence.get(m.sentenceId) ?? [];
    list.push(m);
    mistakesBySentence.set(m.sentenceId, list);
  }

  // Filler-only utterances are kept out of the reading view the same way they
  // are kept out of the denominator.
  const visibleSentences = meeting.sentences.filter(s => {
    if (!s.countsTowardRate && (mistakesBySentence.get(s.id) ?? []).length === 0) return false;
    if ((mistakesBySentence.get(s.id) ?? []).length > 0) return true;
    return showCorrect;
  });

  const filteredMistakes = liveMistakes.filter(m => severityFilter.includes(m.severity));

  const groupedMistakes = (() => {
    if (groupBy === 'order') return [];

    const groups = new Map<string, { key: string; label: string; hint?: string; mistakes: typeof liveMistakes }>();

    for (const m of filteredMistakes) {
      const key = groupBy === 'severity' ? m.severity : m.ruleKey ?? 'unclassified';
      const existing = groups.get(key);
      if (existing) {
        existing.mistakes.push(m);
        continue;
      }
      const rule = groupBy === 'pattern' && m.ruleKey ? ruleByKey.get(m.ruleKey) : null;
      groups.set(key, {
        key,
        label: groupBy === 'severity'
          ? `${m.severity[0].toUpperCase()}${m.severity.slice(1)}`
          : rule?.label ?? 'Not classified',
        hint: rule?.hint,
        mistakes: [m],
      });
    }

    return Array.from(groups.values()).sort((a, b) =>
      groupBy === 'severity'
        ? (SEVERITY_ORDER[a.key as MistakeSeverity] ?? 9) - (SEVERITY_ORDER[b.key as MistakeSeverity] ?? 9)
        : b.mistakes.length - a.mistakes.length
    );
  })();

  const selectMistake = (mistake: typeof liveMistakes[number]) => {
    setSelectedMistake(mistake);
    const idx = liveMistakes.findIndex(m => m.id === mistake.id);
    if (idx >= 0) setMistakeIndex(idx);
  };

  const cleanRate = formatCleanRate(meeting);
  const majorCount = meeting.mistakes.filter(m => m.severity === 'major').length;
  const encouragement = encouragementFor(meeting, majorCount, previousCleanRate);

  const getAnalysisContent = <T,>(type: ContextAnalysisType): T | null => {
    const analysis = meeting.analyses?.find(a => a.type === type);
    // A failed run is stored with status 'failed' so it is not mistaken for
    // "nothing found"; callers check analysisFailure separately.
    if (!analysis || analysis.status === 'failed') return null;
    try {
      return JSON.parse(analysis.content) as T;
    } catch {
      return null;
    }
  };

  /** The message to show on a context tab whose last run failed. */
  const analysisFailure = (type: ContextAnalysisType): string | null => {
    const analysis = meeting.analyses?.find(a => a.type === type);
    return analysis?.status === 'failed'
      ? analysis.errorMessage ?? 'This analysis could not be completed.'
      : null;
  };

  return (
    <div className="h-full flex flex-col">
      {/* Header */}
      <div className="flex-shrink-0 mb-6">
        <button
          onClick={() => navigate('/meetings')}
          className="flex items-center gap-1 text-slate-400 hover:text-white text-sm mb-3 transition-colors"
        >
          <ArrowLeft size={16} />
          Back to meetings
        </button>
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-2xl font-bold text-white">{meeting.title}</h2>
            <div className="flex items-center gap-4 mt-1 text-sm text-slate-400">
              <span>{new Date(meeting.startedAt).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' })}</span>
              <span className="flex items-center gap-1"><Clock size={14} />{formatDuration(meeting.durationSeconds)}</span>
              {meeting.profile && (
                <span className="px-2 py-0.5 bg-navy-700 rounded text-xs">{meeting.profile.name}</span>
              )}
              <span className="px-2 py-0.5 bg-navy-700 rounded text-xs capitalize">
                {meeting.recordingMode === 'solo' ? 'Solo' : 'Meeting'} · {meeting.grammarMode} standard
              </span>
              {usedWhisperModels.length > 0 && (
                <span className="px-2 py-0.5 bg-navy-700 rounded text-xs" title="Whisper model used for this transcript">
                  Whisper {usedWhisperModels.map(whisperModelLabel).join(' + ')}
                </span>
              )}
            </div>
            {meeting.topic && (
              <p className="text-slate-400 text-sm mt-1.5 italic">{meeting.topic}</p>
            )}
          </div>
          <div className="flex items-center gap-4">
            {(meeting.status === 'completed' || liveMistakes.length > 0) && (
              <>
                {meeting.status === 'completed' && (
                  <div className="text-right">
                    <p
                      className={`text-3xl font-bold ${
                        cleanRate.tone === 'good'
                          ? 'text-emerald-400'
                          : cleanRate.tone === 'warning'
                            ? 'text-amber-400'
                            : 'text-white'
                      }`}
                    >
                      {cleanRate.percent === null ? '--' : `${cleanRate.percent}%`}
                    </p>
                    <p className="text-xs text-slate-400">{cleanRate.headline}</p>
                    {encouragement && (
                      <p className="text-xs text-emerald-400 mt-0.5">{encouragement}</p>
                    )}
                  </div>
                )}
                <div className="text-center">
                  <p className="text-3xl font-bold text-orange-400">{liveMistakes.length}</p>
                  <p className="text-xs text-slate-400">Mistakes{meeting.status === 'analyzing' ? ' so far' : ''}</p>
                </div>
              </>
            )}
            {meeting.status === 'transcribed' && meeting.segments.length > 0 && (
              <button
                onClick={handleStartAnalysis}
                disabled={reanalyzing}
                className="flex items-center gap-1.5 px-3 py-1.5 text-sm bg-blue-600 hover:bg-blue-500 text-white rounded-lg transition-colors disabled:opacity-50"
              >
                <Play size={14} />
                Start Analysis
              </button>
            )}
          </div>
        </div>

        {/* Summary stats */}
        {liveMistakes.length > 0 && (
          <div className="flex gap-3 mt-4">
            {(['minor', 'moderate', 'major'] as const).map(sev => {
              const count = liveMistakes.filter(m => m.severity === sev).length;
              if (count === 0) return null;
              return (
                <span key={sev} className={`text-xs px-2 py-1 rounded ${severityBadge[sev]}`}>
                  {count} {sev}
                </span>
              );
            })}
          </div>
        )}
      </div>

      {/* Audio player */}
      {audioBlobUrls.length > 0 && (
        <div className="flex-shrink-0 mb-4">
          <button
            onClick={() => setAudioExpanded(prev => !prev)}
            className="flex items-center gap-2 text-sm text-slate-400 hover:text-white transition-colors mb-2"
          >
            <Volume2 size={16} />
            <span>Recording ({audioChunks.length} chunk{audioChunks.length !== 1 ? 's' : ''})</span>
            <ChevronRight size={14} className={`transition-transform ${audioExpanded ? 'rotate-90' : ''}`} />
          </button>
          {audioExpanded && (
            <div className="bg-navy-800 rounded-lg p-3">
              <audio
                ref={audioRef}
                src={audioBlobUrls[currentChunkIdx]}
                onTimeUpdate={handleAudioTimeUpdate}
                onLoadedMetadata={handleAudioLoadedMetadata}
                onEnded={handleAudioEnded}
                onPlay={() => setIsPlaying(true)}
                onPause={() => setIsPlaying(false)}
              />
              <div className="flex items-center gap-3">
                <button
                  onClick={handlePlayPause}
                  className="p-1.5 rounded-full bg-blue-500 hover:bg-blue-400 text-white transition-colors"
                >
                  {isPlaying ? <Pause size={16} /> : <Play size={16} />}
                </button>
                <span className="text-xs text-slate-400 font-mono w-10">{formatTime(audioCurrentTime)}</span>
                <div
                  className="flex-1 h-1.5 bg-navy-700 rounded-full cursor-pointer relative"
                  onClick={handleSeek}
                >
                  <div
                    className="h-full bg-blue-500 rounded-full"
                    style={{ width: audioDuration ? `${(audioCurrentTime / audioDuration) * 100}%` : '0%' }}
                  />
                </div>
                <span className="text-xs text-slate-400 font-mono w-10">{formatTime(audioDuration)}</span>
                {audioBlobUrls.length > 1 && (
                  <span className="text-xs text-slate-500">
                    Part {currentChunkIdx + 1}/{audioBlobUrls.length}
                  </span>
                )}
              </div>
              {audioBlobUrls.length > 1 && (
                <div className="flex gap-1 mt-2">
                  {audioBlobUrls.map((_, i) => (
                    <button
                      key={i}
                      onClick={() => {
                        setCurrentChunkIdx(i);
                        setAudioCurrentTime(0);
                        setTimeout(() => {
                          const audio = audioRef.current;
                          if (audio) {
                            audio.currentTime = 0;
                            if (isPlaying) audio.play();
                          }
                        }, 50);
                      }}
                      className={`px-2 py-0.5 text-xs rounded transition-colors ${
                        i === currentChunkIdx
                          ? 'bg-blue-500 text-white'
                          : 'bg-navy-700 text-slate-400 hover:bg-navy-600'
                      }`}
                    >
                      {i + 1}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Processing indicator */}
      {(isProcessing || isRunningContext) && (
        <div className="flex-shrink-0 mb-4 bg-blue-500/10 border border-blue-500/20 rounded-lg p-4 flex items-center gap-3">
          <Loader2 size={20} className="text-blue-400 animate-spin" />
          <div className="flex-1">
            <p className="text-blue-300 font-medium">
              {meeting.status === 'transcribing' ? 'Transcribing...'
                : isRunningContext ? 'Running additional insights...'
                : 'Analyzing grammar...'}
            </p>
            {progress && (
              <p className="text-blue-400/60 text-sm">{progress.message}</p>
            )}
            {meeting.status === 'analyzing' && liveMistakes.length > 0 && (
              <p className="text-blue-400/60 text-sm mt-1">
                {liveMistakes.length} mistake{liveMistakes.length !== 1 ? 's' : ''} found so far — you can start reviewing below
              </p>
            )}
          </div>
          {meeting.status === 'transcribing' && (
            <button
              onClick={handleStopTranscription}
              disabled={stoppingTranscription}
              title="Stop and keep the parts transcribed so far"
              className="flex items-center gap-1.5 px-3 py-1.5 text-sm bg-red-500/20 hover:bg-red-500/30 text-red-400 hover:text-red-300 border border-red-500/30 rounded-lg transition-colors flex-shrink-0 disabled:opacity-50"
            >
              {stoppingTranscription ? <Loader2 size={12} className="animate-spin" /> : <Square size={12} fill="currentColor" />}
              {stoppingTranscription ? 'Stopping...' : 'Stop'}
            </button>
          )}
          {(meeting.status === 'analyzing' || isRunningContext) && (
            <button
              onClick={handleStopAnalysis}
              className="flex items-center gap-1.5 px-3 py-1.5 text-sm bg-red-500/20 hover:bg-red-500/30 text-red-400 hover:text-red-300 border border-red-500/30 rounded-lg transition-colors flex-shrink-0"
            >
              <Square size={12} fill="currentColor" />
              Stop
            </button>
          )}
        </div>
      )}

      {/* Failed banner */}
      {meeting.status === 'failed' && !isProcessing && (
        <div className="flex-shrink-0 mb-4 bg-red-500/10 border border-red-500/20 rounded-lg p-4 flex items-center gap-3">
          <AlertTriangle size={20} className="text-red-400 flex-shrink-0" />
          <div className="flex-1 min-w-0">
            <p className="text-red-300 font-medium">
              {transcriptionStopped ? 'Transcription stopped' : 'Transcription failed'}
            </p>
            <p className="text-red-400/60 text-sm break-words">
              {transcriptionStopped
                ? `${okChunks.length} part${okChunks.length === 1 ? ' is' : 's are'} transcribed and kept. Resume to finish the rest, or try another model.`
                : processingError || 'Processing did not finish. The recording is still saved — you can try again.'}
              {needsSetup && ' Download it on the Setup page, then press Retry — your recording is safe.'}
            </p>
          </div>
          {/* Resume keeps any parts that did transcribe; with none it is a full run. */}
          <button
            onClick={() => handleTranscribe({ resume: true })}
            className="flex items-center gap-1.5 px-3 py-1.5 text-sm bg-blue-600 hover:bg-blue-500 text-white rounded-lg transition-colors flex-shrink-0"
          >
            <RefreshCw size={14} />
            {transcriptionStopped ? 'Resume' : 'Retry'}
          </button>
          <button
            onClick={() => setRetranscribeMode(okChunks.length > 0 ? 'resume' : 'all')}
            className="px-3 py-1.5 text-sm bg-navy-700 hover:bg-navy-600 text-white rounded-lg transition-colors flex-shrink-0"
          >
            Try another model
          </button>
          {needsSetup && (
            <button
              onClick={() => navigate('/setup')}
              className="px-3 py-1.5 text-sm bg-navy-700 hover:bg-navy-600 text-white rounded-lg transition-colors flex-shrink-0"
            >
              Open Setup
            </button>
          )}
        </div>
      )}

      {/* Parts of the recording whose speech is missing from the transcript */}
      {failedChunks.length > 0 && meeting.status !== 'failed' && !isProcessing && (
        <div className="flex-shrink-0 mb-4 bg-amber-500/10 border border-amber-500/20 rounded-lg p-4 flex items-center gap-3">
          <AlertTriangle size={20} className="text-amber-400 flex-shrink-0" />
          <div className="flex-1 min-w-0">
            <p className="text-amber-300 font-medium">
              {failedChunks.length} of {transcriptChunks.length} part{transcriptChunks.length === 1 ? '' : 's'} couldn't be transcribed
            </p>
            <p className="text-amber-400/60 text-sm truncate" title={failedChunks[0].errorMessage ?? undefined}>
              Parts {failedChunks.map(c => c.chunkIndex + 1).join(', ')} are missing from the transcript and the analysis.
              {failedChunks[0].errorMessage && ` ${failedChunks[0].errorMessage}`}
            </p>
          </div>
          <button
            onClick={() => setRetranscribeMode('resume')}
            disabled={reanalyzing || runningTab !== null}
            className="flex items-center gap-1.5 px-3 py-1.5 text-sm bg-amber-600 hover:bg-amber-500 text-white rounded-lg transition-colors disabled:opacity-50 flex-shrink-0"
          >
            <RefreshCw size={14} />
            Retry these parts
          </button>
        </div>
      )}

      {/* Sentences that were never checked — the gap the clean rate excludes */}
      {meeting.sentencesFailed > 0 && !isProcessing && (
        <div className="flex-shrink-0 mb-4 bg-amber-500/10 border border-amber-500/20 rounded-lg p-4 flex items-center gap-3">
          <AlertTriangle size={20} className="text-amber-400 flex-shrink-0" />
          <div className="flex-1">
            <p className="text-amber-300 font-medium">
              {meeting.sentencesFailed} sentence{meeting.sentencesFailed === 1 ? '' : 's'} couldn't be checked
            </p>
            <p className="text-amber-400/60 text-sm">
              {cleanRate.caveat ?? 'They are left out of the percentage above.'}
            </p>
          </div>
          <button
            onClick={handleRetryFailed}
            disabled={retryingFailed || reanalyzing}
            className="flex items-center gap-1.5 px-3 py-1.5 text-sm bg-amber-600 hover:bg-amber-500 text-white rounded-lg transition-colors disabled:opacity-50 flex-shrink-0"
          >
            {retryingFailed ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
            {retryingFailed ? 'Checking...' : 'Check these'}
          </button>
        </div>
      )}

      {/* Transcribed but not analyzed banner */}
      {meeting.status === 'transcribed' && !isProcessing && (
        <div className="flex-shrink-0 mb-4 bg-yellow-500/10 border border-yellow-500/20 rounded-lg p-4 flex items-center gap-3">
          <AlertTriangle size={20} className="text-yellow-400 flex-shrink-0" />
          <div className="flex-1">
            <p className="text-yellow-300 font-medium">Analysis incomplete</p>
            <p className="text-yellow-400/60 text-sm">
              Transcription is complete but grammar analysis was stopped. You can start it anytime.
            </p>
          </div>
          <button
            onClick={handleStartAnalysis}
            disabled={reanalyzing}
            className="flex items-center gap-1.5 px-3 py-1.5 text-sm bg-blue-600 hover:bg-blue-500 text-white rounded-lg transition-colors disabled:opacity-50 flex-shrink-0"
          >
            <Play size={14} />
            Start Analysis
          </button>
        </div>
      )}

      {/* Tab bar */}
      <div className="flex-shrink-0 flex gap-1 mb-4 border-b border-slate-700 pb-0">
        {allTabs.map(tab => (
          <button
            key={tab}
            onClick={() => setActiveTab(tab)}
            className={`px-3 py-2 text-sm font-medium rounded-t-lg transition-colors ${
              activeTab === tab
                ? 'bg-navy-800 text-white border-b-2 border-blue-500'
                : 'text-slate-400 hover:text-slate-200 hover:bg-navy-800/50'
            }`}
          >
            {TAB_LABELS[tab]}
          </button>
        ))}
      </div>

      {/* Main content */}
      <div className="flex-1 flex gap-4 min-h-0">
        {activeTab === 'transcript' && (() => {
          // Meetings transcribed before this tab existed have no stored transcript
          // and mid-transcription it is not written yet: both build from segments.
          const text = meeting.transcript ?? buildTranscriptParagraphs(meeting.segments);
          const transcribing = meeting.status === 'transcribing';
          const canTranscribeAgain = !isProcessing &&
            (meeting.status === 'completed' || meeting.status === 'failed' || meeting.status === 'transcribed');
          if (!text) return (
            <div className="flex-1 flex flex-col items-center justify-center py-12">
              <p className="text-slate-400 mb-4">
                {transcribing
                  ? 'Transcribing… the text will appear here as each part finishes.'
                  : 'No transcript available'}
              </p>
              {/* Nothing to read, so the way to get a transcript has to be here. */}
              {canTranscribeAgain && (
                <div className="flex gap-2">
                  <button
                    onClick={() => handleTranscribe({ resume: true })}
                    disabled={reanalyzing || runningTab !== null}
                    className="flex items-center gap-1.5 px-4 py-2 text-sm bg-blue-600 hover:bg-blue-500 text-white rounded-lg transition-colors disabled:opacity-50"
                  >
                    <RefreshCw size={14} />
                    {meeting.status === 'failed' ? 'Retry transcription' : 'Transcribe'}
                  </button>
                  <button
                    onClick={() => setRetranscribeMode(okChunks.length > 0 ? 'resume' : 'all')}
                    disabled={reanalyzing || runningTab !== null}
                    className="px-4 py-2 text-sm bg-navy-700 hover:bg-navy-600 text-white rounded-lg transition-colors disabled:opacity-50"
                  >
                    Choose model…
                  </button>
                </div>
              )}
            </div>
          );
          return (
            <div className="flex-1 overflow-y-auto pr-2">
              <div className="flex justify-end gap-2 mb-2">
                {(meeting.status === 'completed' || meeting.status === 'failed' || meeting.status === 'transcribed') && (
                  <button
                    onClick={() => setRetranscribeMode('all')}
                    disabled={reanalyzing || runningTab !== null}
                    title="Transcribe the recording again, optionally with another Whisper model"
                    className="flex items-center gap-1.5 px-3 py-1.5 text-xs bg-navy-700 hover:bg-navy-600 text-slate-300 hover:text-white rounded-lg transition-colors disabled:opacity-50"
                  >
                    <RefreshCw size={12} />
                    Retranscribe
                  </button>
                )}
                <button
                  onClick={() => navigator.clipboard.writeText(text)}
                  className="flex items-center gap-1.5 px-3 py-1.5 text-xs bg-navy-700 hover:bg-navy-600 text-slate-300 hover:text-white rounded-lg transition-colors"
                >
                  <Copy size={12} />
                  Copy
                </button>
              </div>
              <div className="bg-navy-800 rounded-lg p-5 space-y-4">
                {text.split('\n\n').map((para, i) => (
                  <p key={i} className="text-slate-200 text-sm leading-relaxed">{para}</p>
                ))}
                {transcribing && (
                  <p className="flex items-center gap-2 text-blue-400/70 text-xs">
                    <Loader2 size={12} className="animate-spin" />
                    {progress?.stage === 'transcribing'
                      ? `${progress.message} More text will appear as each part finishes.`
                      : 'Still transcribing — more text will appear as each part finishes.'}
                  </p>
                )}
              </div>
            </div>
          );
        })()}

        {activeTab === 'line-by-line' && (
          <>
            {/* Transcript panel */}
            <div className="flex-1 overflow-y-auto pr-2">
              {meeting.segments.length > 0 && (
                <div className="flex justify-end gap-2 mb-2">
                  <button
                    onClick={handleExportTranscript}
                    className="flex items-center gap-1.5 px-3 py-1.5 text-xs bg-navy-700 hover:bg-navy-600 text-slate-300 hover:text-white rounded-lg transition-colors"
                  >
                    <Download size={12} />
                    Export Transcript
                  </button>
                  {(meeting.status === 'completed' || meeting.status === 'failed' || meeting.status === 'transcribed') && (
                    <button
                      onClick={() => setRetranscribeMode('all')}
                      disabled={reanalyzing || runningTab !== null}
                      title="Transcribe the recording again, optionally with another Whisper model"
                      className="flex items-center gap-1.5 px-3 py-1.5 text-xs bg-navy-700 hover:bg-navy-600 text-slate-300 hover:text-white rounded-lg transition-colors disabled:opacity-50"
                    >
                      <RefreshCw size={12} />
                      Retranscribe
                    </button>
                  )}
                  {(meeting.status === 'completed' || meeting.status === 'failed') && (
                    <button
                      onClick={handleReAnalyze}
                      disabled={reanalyzing || runningTab !== null}
                      className="flex items-center gap-1.5 px-3 py-1.5 text-xs bg-navy-700 hover:bg-navy-600 text-slate-300 hover:text-white rounded-lg transition-colors disabled:opacity-50"
                    >
                      {reanalyzing ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />}
                      Re-analyze
                    </button>
                  )}
                </div>
              )}
              {meeting.segments.length === 0 && !isProcessing && (
                <div className="text-center py-12">
                  <p className="text-slate-400">No transcript available</p>
                </div>
              )}

              {/* View controls */}
              {visibleSentences.length > 0 && (
                <div className="flex items-center gap-4 flex-wrap mb-3 pb-3 border-b border-navy-800">
                  <div className="flex items-center gap-1.5">
                    <span className="text-slate-500 text-xs">Group by</span>
                    <div className="flex bg-navy-800 rounded-lg p-0.5">
                      {([
                        ['order', 'Order'],
                        ['pattern', 'Pattern'],
                        ['severity', 'Severity'],
                      ] as const).map(([value, label]) => (
                        <button
                          key={value}
                          onClick={() => setGroupBy(value)}
                          className={`px-2.5 py-1 rounded text-xs transition-colors ${
                            groupBy === value ? 'bg-blue-600 text-white' : 'text-slate-400 hover:text-white'
                          }`}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5">
                    {(['minor', 'moderate', 'major'] as const).map(sev => {
                      const on = severityFilter.includes(sev);
                      return (
                        <button
                          key={sev}
                          onClick={() => setSeverityFilter(prev =>
                            prev.includes(sev) ? prev.filter(s => s !== sev) : [...prev, sev]
                          )}
                          className={`px-2 py-1 rounded text-xs transition-colors ${
                            on ? severityBadge[sev] : 'bg-navy-800 text-slate-500 hover:text-slate-300'
                          }`}
                        >
                          {sev}
                        </button>
                      );
                    })}
                  </div>

                  {/* Seeing what you got right is half the point */}
                  <label className="flex items-center gap-2 cursor-pointer ml-auto">
                    <input
                      type="checkbox"
                      checked={showCorrect}
                      onChange={e => setShowCorrect(e.target.checked)}
                      className="accent-blue-500"
                    />
                    <span className="text-slate-400 text-xs">Show correct sentences</span>
                  </label>
                </div>
              )}

              {groupBy === 'order' ? (
                <div className="space-y-0.5">
                  {visibleSentences.map(sentence => (
                    <SentenceLine
                      key={sentence.id}
                      sentence={sentence}
                      mistakes={mistakesBySentence.get(sentence.id) ?? []}
                      selectedMistakeId={selectedMistake?.id ?? null}
                      canPlay={audioBlobUrls.length > 0}
                      onPlay={handlePlayFromTime}
                      onSelectMistake={selectMistake}
                    />
                  ))}
                  {visibleSentences.length === 0 && meeting.segments.length > 0 && (
                    <p className="text-slate-500 text-sm text-center py-8">
                      Nothing matches those filters.
                    </p>
                  )}
                </div>
              ) : (
                <div className="space-y-4">
                  {groupedMistakes.map(group => (
                    <div key={group.key}>
                      <div className="flex items-baseline gap-2 mb-1.5">
                        <h4 className="text-white text-sm font-medium">{group.label}</h4>
                        <span className="text-slate-500 text-xs">
                          {group.mistakes.length}&times;
                        </span>
                      </div>
                      {group.hint && <p className="text-slate-400 text-xs mb-2">{group.hint}</p>}
                      <div className="space-y-0.5">
                        {group.mistakes.map(m => {
                          const sentence = sentenceById.get(m.sentenceId);
                          if (!sentence) return null;
                          return (
                            <SentenceLine
                              key={m.id}
                              sentence={sentence}
                              mistakes={[m]}
                              selectedMistakeId={selectedMistake?.id ?? null}
                              canPlay={audioBlobUrls.length > 0}
                              onPlay={handlePlayFromTime}
                              onSelectMistake={selectMistake}
                            />
                          );
                        })}
                      </div>
                    </div>
                  ))}
                  {groupedMistakes.length === 0 && (
                    <p className="text-slate-500 text-sm text-center py-8">
                      Nothing matches those filters.
                    </p>
                  )}
                </div>
              )}
            </div>

            {/* Mistake detail panel */}
            {selectedMistake && (
              <div className="w-96 flex-shrink-0 overflow-y-auto">
                <div className={`rounded-lg border p-4 ${severityColors[selectedMistake.severity]}`}>
                  <div className="flex items-center justify-between mb-3">
                    <span className={`text-xs px-2 py-0.5 rounded ${severityBadge[selectedMistake.severity]}`}>
                      {selectedMistake.severity}
                    </span>
                    <div className="flex items-center gap-1">
                      <button
                        onClick={() => navigateMistake('prev')}
                        disabled={mistakeIndex === 0}
                        className="p-1 text-slate-400 hover:text-white disabled:opacity-30"
                      >
                        <ChevronLeft size={16} />
                      </button>
                      <span className="text-xs text-slate-400">
                        {mistakeIndex + 1} / {liveMistakes.length}
                      </span>
                      <button
                        onClick={() => navigateMistake('next')}
                        disabled={mistakeIndex >= liveMistakes.length - 1}
                        className="p-1 text-slate-400 hover:text-white disabled:opacity-30"
                      >
                        <ChevronRight size={16} />
                      </button>
                      <button
                        onClick={() => setSelectedMistake(null)}
                        className="p-1 text-slate-400 hover:text-white ml-1"
                      >
                        <X size={16} />
                      </button>
                    </div>
                  </div>

                  {/* The habit behind this one instance */}
                  {selectedMistake.ruleKey && ruleByKey.get(selectedMistake.ruleKey) && (
                    <button
                      onClick={() => navigate('/review')}
                      className="w-full text-left mb-3 pb-3 border-b border-navy-700/60 group"
                    >
                      <p className="text-xs text-slate-400 mb-0.5 flex items-center gap-1">
                        Pattern
                        <ChevronRight size={10} className="opacity-0 group-hover:opacity-100 transition-opacity" />
                      </p>
                      <p className="text-sm text-white group-hover:text-blue-300 transition-colors">
                        {ruleByKey.get(selectedMistake.ruleKey)!.label}
                      </p>
                      <p className="text-xs text-slate-400 mt-0.5">
                        {ruleByKey.get(selectedMistake.ruleKey)!.hint}
                      </p>
                    </button>
                  )}

                  {/* Original */}
                  <div className="mb-3">
                    <p className="text-xs text-slate-400 mb-1">Original</p>
                    <p className="text-red-300 line-through text-sm">{selectedMistake.originalText}</p>
                  </div>

                  {/* Corrected */}
                  <div className="mb-3">
                    <p className="text-xs text-slate-400 mb-1">Corrected</p>
                    <p className="text-green-300 text-sm font-medium">{selectedMistake.correctedText}</p>
                  </div>

                  {/* Explanation */}
                  <div className="mb-3">
                    <p className="text-xs text-slate-400 mb-1">Why</p>
                    <p className="text-slate-200 text-sm">{selectedMistake.explanation}</p>
                  </div>

                  {/* Alternatives */}
                  {selectedMistake.alternatives.length > 0 && (
                    <div>
                      <p className="text-xs text-slate-400 mb-1">Alternative ways to say it</p>
                      <ul className="space-y-1">
                        {selectedMistake.alternatives.map((alt, i) => (
                          <li key={i} className="text-blue-300 text-sm flex items-start gap-1.5">
                            <span className="text-blue-500 mt-0.5">-</span>
                            {alt}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  <div className="mt-4 pt-3 border-t border-navy-700/60">
                    <button
                      onClick={() => handleRejectMistake(selectedMistake.id)}
                      disabled={rejectingMistake}
                      className="text-xs text-slate-400 hover:text-slate-200 transition-colors disabled:opacity-50"
                    >
                      {rejectingMistake ? 'Removing...' : "This wasn't a mistake"}
                    </button>
                    <p className="text-xs text-slate-600 mt-1">
                      Removes it from your patterns and recounts this recording.
                    </p>
                  </div>
                </div>
              </div>
            )}
          </>
        )}

        {/* Grammar Full tab */}
        {activeTab === 'grammar_full' && (() => {
          const data = getAnalysisContent<GrammarFullResult>('grammar_full');
          const hasSegments = meeting.segments.length > 0;
          if (!data) return (
            <div className="flex-1 flex flex-col items-center justify-center py-12">
              {analysisFailure('grammar_full') ? (
                <div className="flex items-center gap-2 mb-4 max-w-md text-center">
                  <AlertTriangle size={16} className="text-amber-400 flex-shrink-0" />
                  <p className="text-amber-300 text-sm">{analysisFailure('grammar_full')}</p>
                </div>
              ) : (
                <p className="text-slate-400 mb-4">No full grammar analysis available</p>
              )}
              {hasSegments && (
                <button
                  onClick={() => handleRunSingleAnalysis('grammar_full')}
                  disabled={runningTab !== null}
                  className="flex items-center gap-1.5 px-4 py-2 text-sm bg-blue-600 hover:bg-blue-500 text-white rounded-lg transition-colors disabled:opacity-50"
                >
                  {runningTab === 'grammar_full' ? <Loader2 size={14} className="animate-spin" /> : <Play size={14} />}
                  Run Grammar Analysis
                </button>
              )}
            </div>
          );
          return (
            <div className="flex-1 overflow-y-auto pr-2 space-y-3">
              <div className="flex justify-end mb-2">
                <button
                  onClick={() => handleRunSingleAnalysis('grammar_full')}
                  disabled={runningTab !== null}
                  className="flex items-center gap-1.5 px-3 py-1.5 text-xs bg-navy-700 hover:bg-navy-600 text-slate-300 hover:text-white rounded-lg transition-colors disabled:opacity-50"
                >
                  {runningTab === 'grammar_full' ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />}
                  Re-run
                </button>
              </div>
              {data.issues.length === 0 ? (
                <div className="text-center py-12 text-green-400">No grammar issues found with full context analysis</div>
              ) : (
                <>
                {data.issues.map((issue, i) => (
                  <div key={i} className={`rounded-lg border p-4 ${severityColors[issue.severity]}`}>
                    <span className={`text-xs px-2 py-0.5 rounded ${severityBadge[issue.severity]}`}>{issue.severity}</span>
                    <div className="mt-2 mb-2">
                      <p className="text-red-300 line-through text-sm">{issue.original}</p>
                    </div>
                    <div className="mb-2">
                      <p className="text-green-300 text-sm font-medium">{issue.corrected}</p>
                    </div>
                    <p className="text-slate-300 text-sm">{issue.explanation}</p>
                  </div>
                ))}
                {/* The text the analysis read, so its quotes can be found */}
                <CorrectedConversation
                  text={meeting.transcript ?? buildTranscriptParagraphs(meeting.segments)}
                  issues={data.issues}
                />
                </>
              )}
            </div>
          );
        })()}

        {/* Summary tab */}
        {activeTab === 'summary' && (() => {
          const data = getAnalysisContent<SummaryResult>('summary');
          const hasSegments = meeting.segments.length > 0;
          if (!data) return (
            <div className="flex-1 flex flex-col items-center justify-center py-12">
              {analysisFailure('summary') ? (
                <div className="flex items-center gap-2 mb-4 max-w-md text-center">
                  <AlertTriangle size={16} className="text-amber-400 flex-shrink-0" />
                  <p className="text-amber-300 text-sm">{analysisFailure('summary')}</p>
                </div>
              ) : (
                <p className="text-slate-400 mb-4">No summary available</p>
              )}
              {hasSegments && (
                <button
                  onClick={() => handleRunSingleAnalysis('summary')}
                  disabled={runningTab !== null}
                  className="flex items-center gap-1.5 px-4 py-2 text-sm bg-blue-600 hover:bg-blue-500 text-white rounded-lg transition-colors disabled:opacity-50"
                >
                  {runningTab === 'summary' ? <Loader2 size={14} className="animate-spin" /> : <Play size={14} />}
                  Run Summary
                </button>
              )}
            </div>
          );
          return (
            <div className="flex-1 overflow-y-auto pr-2">
              <div className="flex justify-end mb-2">
                <button
                  onClick={() => handleRunSingleAnalysis('summary')}
                  disabled={runningTab !== null}
                  className="flex items-center gap-1.5 px-3 py-1.5 text-xs bg-navy-700 hover:bg-navy-600 text-slate-300 hover:text-white rounded-lg transition-colors disabled:opacity-50"
                >
                  {runningTab === 'summary' ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />}
                  Re-run
                </button>
              </div>
              <div className="bg-navy-800 rounded-lg p-5">
                <h3 className="text-white font-medium mb-3">Summary</h3>
                <p className="text-slate-200 text-sm leading-relaxed mb-5">{data.summary}</p>
                {data.keyPoints.length > 0 && (
                  <>
                    <h4 className="text-white font-medium mb-2">Key Points</h4>
                    <ul className="space-y-2">
                      {data.keyPoints.map((point, i) => (
                        <li key={i} className="text-slate-300 text-sm flex items-start gap-2">
                          <span className="text-blue-400 mt-0.5 flex-shrink-0">&#8226;</span>
                          {point}
                        </li>
                      ))}
                    </ul>
                  </>
                )}
              </div>
            </div>
          );
        })()}

        {/* Action Items tab */}
        {activeTab === 'action_items' && (() => {
          const data = getAnalysisContent<ActionItemsResult>('action_items');
          const hasSegments = meeting.segments.length > 0;
          if (!data) return (
            <div className="flex-1 flex flex-col items-center justify-center py-12">
              {analysisFailure('action_items') ? (
                <div className="flex items-center gap-2 mb-4 max-w-md text-center">
                  <AlertTriangle size={16} className="text-amber-400 flex-shrink-0" />
                  <p className="text-amber-300 text-sm">{analysisFailure('action_items')}</p>
                </div>
              ) : (
                <p className="text-slate-400 mb-4">No action items available</p>
              )}
              {hasSegments && (
                <button
                  onClick={() => handleRunSingleAnalysis('action_items')}
                  disabled={runningTab !== null}
                  className="flex items-center gap-1.5 px-4 py-2 text-sm bg-blue-600 hover:bg-blue-500 text-white rounded-lg transition-colors disabled:opacity-50"
                >
                  {runningTab === 'action_items' ? <Loader2 size={14} className="animate-spin" /> : <Play size={14} />}
                  Run Action Items
                </button>
              )}
            </div>
          );
          return (
            <div className="flex-1 overflow-y-auto pr-2">
              <div className="flex justify-end mb-2">
                <button
                  onClick={() => handleRunSingleAnalysis('action_items')}
                  disabled={runningTab !== null}
                  className="flex items-center gap-1.5 px-3 py-1.5 text-xs bg-navy-700 hover:bg-navy-600 text-slate-300 hover:text-white rounded-lg transition-colors disabled:opacity-50"
                >
                  {runningTab === 'action_items' ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />}
                  Re-run
                </button>
              </div>
              {data.items.length === 0 ? (
                <div className="text-center py-12 text-slate-400">No action items found in this conversation</div>
              ) : (
                <div className="space-y-3">
                  {data.items.map((item, i) => (
                    <div key={i} className="bg-navy-800 rounded-lg p-4 flex items-start gap-3">
                      <div className="w-5 h-5 rounded border-2 border-slate-600 flex-shrink-0 mt-0.5" />
                      <div>
                        <p className="text-white text-sm">{item.task}</p>
                        <div className="flex gap-3 mt-1">
                          {item.owner && (
                            <span className="text-xs text-slate-400">Owner: <span className="text-slate-300">{item.owner}</span></span>
                          )}
                          {item.deadline && (
                            <span className="text-xs text-slate-400">Deadline: <span className="text-slate-300">{item.deadline}</span></span>
                          )}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          );
        })()}

        {/* Vocabulary tab */}
        {activeTab === 'vocabulary' && (() => {
          const data = getAnalysisContent<VocabularyResult>('vocabulary');
          const hasSegments = meeting.segments.length > 0;
          if (!data) return (
            <div className="flex-1 flex flex-col items-center justify-center py-12">
              {analysisFailure('vocabulary') ? (
                <div className="flex items-center gap-2 mb-4 max-w-md text-center">
                  <AlertTriangle size={16} className="text-amber-400 flex-shrink-0" />
                  <p className="text-amber-300 text-sm">{analysisFailure('vocabulary')}</p>
                </div>
              ) : (
                <p className="text-slate-400 mb-4">No vocabulary suggestions available</p>
              )}
              {hasSegments && (
                <button
                  onClick={() => handleRunSingleAnalysis('vocabulary')}
                  disabled={runningTab !== null}
                  className="flex items-center gap-1.5 px-4 py-2 text-sm bg-blue-600 hover:bg-blue-500 text-white rounded-lg transition-colors disabled:opacity-50"
                >
                  {runningTab === 'vocabulary' ? <Loader2 size={14} className="animate-spin" /> : <Play size={14} />}
                  Run Vocabulary Analysis
                </button>
              )}
            </div>
          );
          return (
            <div className="flex-1 overflow-y-auto pr-2">
              <div className="flex justify-end mb-2">
                <button
                  onClick={() => handleRunSingleAnalysis('vocabulary')}
                  disabled={runningTab !== null}
                  className="flex items-center gap-1.5 px-3 py-1.5 text-xs bg-navy-700 hover:bg-navy-600 text-slate-300 hover:text-white rounded-lg transition-colors disabled:opacity-50"
                >
                  {runningTab === 'vocabulary' ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />}
                  Re-run
                </button>
              </div>
              {data.suggestions.length === 0 ? (
                <div className="text-center py-12 text-green-400">No vocabulary improvements suggested</div>
              ) : (
                <div className="space-y-3">
                  {data.suggestions.map((sug, i) => (
                    <div key={i} className="bg-navy-800 rounded-lg p-4">
                      <div className="flex items-center gap-3 mb-2">
                        <span className="text-orange-300 text-sm">{sug.original}</span>
                        <span className="text-slate-500">→</span>
                        <span className="text-green-300 text-sm font-medium">{sug.suggestion}</span>
                      </div>
                      <p className="text-slate-400 text-xs">{sug.reason}</p>
                    </div>
                  ))}
                </div>
              )}
            </div>
          );
        })()}

        {/* Fluency tab */}
        {activeTab === 'fluency' && (() => {
          const data = getAnalysisContent<FluencyResult>('fluency');
          const hasSegments = meeting.segments.length > 0;
          if (!data) return (
            <div className="flex-1 flex flex-col items-center justify-center py-12">
              {analysisFailure('fluency') ? (
                <div className="flex items-center gap-2 mb-4 max-w-md text-center">
                  <AlertTriangle size={16} className="text-amber-400 flex-shrink-0" />
                  <p className="text-amber-300 text-sm">{analysisFailure('fluency')}</p>
                </div>
              ) : (
                <p className="text-slate-400 mb-4">No fluency analysis available</p>
              )}
              {hasSegments && (
                <button
                  onClick={() => handleRunSingleAnalysis('fluency')}
                  disabled={runningTab !== null}
                  className="flex items-center gap-1.5 px-4 py-2 text-sm bg-blue-600 hover:bg-blue-500 text-white rounded-lg transition-colors disabled:opacity-50"
                >
                  {runningTab === 'fluency' ? <Loader2 size={14} className="animate-spin" /> : <Play size={14} />}
                  Run Fluency Analysis
                </button>
              )}
            </div>
          );
          return (
            <div className="flex-1 overflow-y-auto pr-2">
              <div className="flex justify-end mb-2">
                <button
                  onClick={() => handleRunSingleAnalysis('fluency')}
                  disabled={runningTab !== null}
                  className="flex items-center gap-1.5 px-3 py-1.5 text-xs bg-navy-700 hover:bg-navy-600 text-slate-300 hover:text-white rounded-lg transition-colors disabled:opacity-50"
                >
                  {runningTab === 'fluency' ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />}
                  Re-run
                </button>
              </div>
              <div className="bg-navy-800 rounded-lg p-5">
                <div className="flex items-center gap-8 mb-6">
                  <div className="text-center">
                    <p className="text-4xl font-bold text-white">{data.score}</p>
                    <p className="text-xs text-slate-400 mt-1">Fluency Score</p>
                  </div>
                  <div className="text-center">
                    <p className="text-2xl font-bold text-orange-400">{data.fillerWordCount}</p>
                    <p className="text-xs text-slate-400 mt-1">Filler Words</p>
                  </div>
                  <div className="text-center">
                    <p className="text-2xl font-bold text-yellow-400">{data.repetitionCount}</p>
                    <p className="text-xs text-slate-400 mt-1">Repetitions</p>
                  </div>
                </div>
                {data.notes.length > 0 && (
                  <>
                    <h4 className="text-white font-medium mb-2">Observations</h4>
                    <ul className="space-y-2">
                      {data.notes.map((note, i) => (
                        <li key={i} className="text-slate-300 text-sm flex items-start gap-2">
                          <span className="text-blue-400 mt-0.5 flex-shrink-0">&#8226;</span>
                          {note}
                        </li>
                      ))}
                    </ul>
                  </>
                )}
              </div>
            </div>
          );
        })()}
      </div>

      {retranscribeMode && (
        <RetranscribeDialog
          mode={retranscribeMode}
          defaultModel={defaultWhisperModel}
          // A plain retranscribe replaces everything, so there is nothing to keep.
          doneParts={retranscribeMode === 'resume' ? okChunks.length : 0}
          onConfirm={(model, resume) => handleTranscribe({ whisperModel: model, resume })}
          onClose={() => setRetranscribeMode(null)}
          onOpenSetup={() => navigate('/setup')}
        />
      )}
    </div>
  );
}
