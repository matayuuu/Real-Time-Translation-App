import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";

import type {
  AppConfiguration,
  ApplicationInfo,
  AuthenticationStatus,
  AudioSource,
  ConversationExportOptions,
  ConversationTranscriptEntry,
  RecordingStopResult,
  WindowAppearance,
} from "@shared/contracts";
import { MAX_WINDOW_TRANSPARENCY_PERCENT } from "@shared/contracts";

import {
  AudioPipeline,
  captureAudio,
  listMicrophones,
  type CapturedAudio,
} from "./audio/audio-capture";
import { RecordedAudioTracks } from "./audio/recorded-audio-tracks";
import { RecordingController } from "./recording/recording-controller";
import {
  TranslationSession,
  type TranslationConnectionState,
} from "./realtime/translation-session";
import {
  EMPTY_TRANSCRIPTS,
  transcriptReducer,
  type TranscriptEntry,
} from "./transcript/reducer";

export type AppPhase =
  | "idle"
  | "starting"
  | "running"
  | "pausing"
  | "paused"
  | "resuming"
  | "stopping"
  | "finished"
  | "error";

const MAX_VISIBLE_TRANSCRIPT_ENTRIES = 200;

export function shouldShowConsentNotice(phase: AppPhase): boolean {
  return phase === "idle" || phase === "error";
}

const INITIAL_CONNECTIONS: Record<
  AudioSource,
  TranslationConnectionState
> = {
  speaker: "idle",
  microphone: "idle",
};

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(
    /^Error invoking remote method '[^']+': (?:AuthenticationError|Error):\s*/,
    "",
  );
}

export function WindowControls(): React.JSX.Element {
  const [appearance, setAppearance] = useState<WindowAppearance | null>(null);
  const [error, setError] = useState<string | null>(null);
  const latestRequest = useRef(0);
  const mounted = useRef(false);

  useEffect(() => {
    mounted.current = true;
    const request = ++latestRequest.current;
    void window.desktop.window.getAppearance().then(
      (value) => {
        if (mounted.current && request === latestRequest.current) {
          setAppearance(value);
        }
      },
      (reason: unknown) => {
        if (mounted.current && request === latestRequest.current) {
          setError(`表示設定を取得できません: ${errorMessage(reason)}`);
        }
      },
    );
    return () => {
      mounted.current = false;
    };
  }, []);

  const update = async (
    apply: () => Promise<WindowAppearance>,
    preview: WindowAppearance,
  ): Promise<void> => {
    const request = ++latestRequest.current;
    setAppearance(preview);
    setError(null);
    try {
      const value = await apply();
      if (mounted.current && request === latestRequest.current) {
        setAppearance(value);
      }
    } catch (reason) {
      if (mounted.current && request === latestRequest.current) {
        setError(`表示設定を変更できません: ${errorMessage(reason)}`);
        try {
          const current = await window.desktop.window.getAppearance();
          if (mounted.current && request === latestRequest.current) {
            setAppearance(current);
          }
        } catch (readError) {
          if (mounted.current && request === latestRequest.current) {
            setAppearance(null);
            setError(
              `表示設定を変更できません: ${errorMessage(reason)}。` +
                `現在の設定も取得できません: ${errorMessage(readError)}`,
            );
          }
        }
      }
    }
  };

  const changeTransparency = (percent: number): void => {
    if (appearance) {
      void update(
        () => window.desktop.window.setTransparency(percent),
        { ...appearance, transparencyPercent: percent },
      );
    }
  };

  return (
    <section className="window-controls" aria-label="ウィンドウの表示設定">
      <div className="window-controls__actions">
        <label className="transparency-control">
          <span>透過率</span>
          <input
            type="range"
            aria-label="透過率"
            min={0}
            max={MAX_WINDOW_TRANSPARENCY_PERCENT}
            step={1}
            value={appearance?.transparencyPercent ?? 0}
            disabled={!appearance}
            aria-describedby="window-transparency-hint"
            aria-valuetext={`${appearance?.transparencyPercent ?? 0}%`}
            onChange={(event) => changeTransparency(Number(event.target.value))}
          />
          <output aria-hidden="true">{appearance?.transparencyPercent ?? 0}%</output>
        </label>
        <button
          className="button button--quiet"
          type="button"
          disabled={!appearance || appearance.transparencyPercent === 0}
          onClick={() => changeTransparency(0)}
        >
          不透明に戻す
        </button>
        <button
          className="button button--pin"
          type="button"
          aria-pressed={appearance?.alwaysOnTop ?? false}
          disabled={!appearance}
          onClick={() => {
            if (appearance) {
              const alwaysOnTop = !appearance.alwaysOnTop;
              void update(
                () => window.desktop.window.setAlwaysOnTop(alwaysOnTop),
                { ...appearance, alwaysOnTop },
              );
            }
          }}
        >
          最前面に固定
        </button>
      </div>
      <p id="window-transparency-hint" className="window-controls__hint">
        0% は不透明。文字・ボタンも含めて最大 {MAX_WINDOW_TRANSPARENCY_PERCENT}% 透過します。
        会議画面に重ねるときは最前面に固定してください。
      </p>
      {error ? (
        <p className="global-message global-message--error" role="alert">
          {error}
        </p>
      ) : null}
    </section>
  );
}

function formatElapsed(totalSeconds: number): string {
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return [hours, minutes, seconds]
    .map((value) => value.toString().padStart(2, "0"))
    .join(":");
}

function formatTime(value: string): string {
  return new Intl.DateTimeFormat("ja-JP", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).format(new Date(value));
}

function formatDateTime(value: string): string {
  return new Intl.DateTimeFormat("ja-JP", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(value));
}

function connectionLabel(state: TranslationConnectionState): string {
  const labels: Record<TranslationConnectionState, string> = {
    idle: "未接続",
    connecting: "接続中",
    connected: "接続済み",
    reconnecting: "再接続中",
    closing: "終了処理中",
    closed: "終了",
    error: "エラー",
  };
  return labels[state];
}

interface LevelMeterProps {
  label: string;
  value: number;
}

function LevelMeter({ label, value }: LevelMeterProps): React.JSX.Element {
  return (
    <div className="level" aria-label={`${label} 音量 ${Math.round(value * 100)}%`}>
      <span>{label}</span>
      <progress
        className="level__track"
        max={1}
        value={Math.max(0.015, value)}
      />
    </div>
  );
}

interface SessionControlsProps {
  phase: AppPhase;
  canStart: boolean;
  busy?: boolean;
  onStart(): void;
  onPause(): void;
  onResume(): void;
  onStop(): void;
}

export function SessionControls({
  phase,
  canStart,
  busy = false,
  onStart,
  onPause,
  onResume,
  onStop,
}: SessionControlsProps): React.JSX.Element {
  if (phase === "running") {
    return (
      <div className="primary-actions">
        <button
          className="button button--pause"
          type="button"
          onClick={onPause}
        >
          STOP
        </button>
        <button
          className="button button--stop"
          type="button"
          onClick={onStop}
        >
          END SESSION
        </button>
      </div>
    );
  }

  if (phase === "paused") {
    return (
      <div className="primary-actions">
        <button
          className="button button--primary"
          type="button"
          disabled={busy}
          onClick={onResume}
        >
          RESUME
        </button>
        <button
          className="button button--stop"
          type="button"
          onClick={onStop}
        >
          END SESSION
        </button>
      </div>
    );
  }

  const transitionLabels: Partial<Record<AppPhase, string>> = {
    starting: "CONNECTING...",
    pausing: "PAUSING...",
    resuming: "RESUMING...",
    stopping: "FINISHING...",
  };

  return (
    <div className="primary-actions">
      <button
        className="button button--primary"
        type="button"
        disabled={!canStart}
        onClick={onStart}
      >
        {transitionLabels[phase] ?? "START CONVERSATION"}
      </button>
    </div>
  );
}

export function AuthenticationNotice({
  status,
  cancelling,
  onCancel,
  onSignIn,
  signInDisabled = false,
}: {
  status: AuthenticationStatus | null;
  cancelling: boolean;
  onCancel(): void;
  onSignIn?(): void;
  signInDisabled?: boolean;
}): React.JSX.Element | null {
  if (!status || status.state === "ready") {
    return null;
  }
  const failed = status.state === "error";
  return (
    <div className="authentication-notice" role="status">
      <div>
        <strong>{failed ? "認証エラー" : status.state === "signing-in" ? "Microsoft サインイン" : "認証確認中"}</strong>
        <p>{status.message}</p>
        {status.tenantId ? <small>接続先テナント: {status.tenantId}</small> : null}
      </div>
      {failed ? (
        onSignIn ? (
          <button
            className="button button--quiet"
            type="button"
            disabled={signInDisabled}
            onClick={onSignIn}
          >
            サインインし直す
          </button>
        ) : null
      ) : (
        <button
          className="button button--quiet"
          type="button"
          disabled={cancelling}
          onClick={onCancel}
        >
          {cancelling ? "キャンセル中..." : "認証をキャンセル"}
        </button>
      )}
    </div>
  );
}

interface TranscriptPaneProps {
  source: AudioSource;
  entries: TranscriptEntry[];
  connection: TranslationConnectionState;
  level: number;
  error: string | null;
}

function TranscriptPane({
  source,
  entries,
  connection,
  level,
  error,
}: TranscriptPaneProps): React.JSX.Element {
  const isSpeaker = source === "speaker";
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const list = listRef.current;
    if (!list) {
      return;
    }
    if (typeof list.scrollTo === "function") {
      list.scrollTo({
        top: list.scrollHeight,
        behavior: "smooth",
      });
    } else {
      list.scrollTop = list.scrollHeight;
    }
  }, [entries]);

  return (
    <section className="transcript-pane" aria-labelledby={`${source}-title`}>
      <header className="transcript-pane__header">
        <div>
          <p className="eyebrow" id={`${source}-title`}>
            {isSpeaker ? "SPEAKER OUTPUT" : "MICROPHONE INPUT"}
          </p>
          <p className="language-pair">
            English → 日本語
          </p>
        </div>
        <span className={`status status--${connection}`}>
          {connectionLabel(connection)}
        </span>
      </header>

      <LevelMeter
        label={isSpeaker ? "スピーカー" : "マイク"}
        value={level}
      />

      {error ? <div className="inline-error">{error}</div> : null}

      <div className="transcript-list" ref={listRef}>
        {entries.length === 0 ? (
          <div className="empty-transcript">
            <span className="empty-transcript__mark">Aa</span>
            <p>会話を開始すると原文と訳文がここに表示されます。</p>
          </div>
        ) : (
          entries.slice(-MAX_VISIBLE_TRANSCRIPT_ENTRIES).map((entry) => (
            <article className="utterance" key={entry.id}>
              <time>{formatTime(entry.startedAt)}</time>
              <div className="utterance__part">
                <span className="utterance__label">
                  EN 原文
                </span>
                <p className={entry.originalFinal ? "" : "is-partial"}>
                  {entry.original || "…"}
                </p>
              </div>
              <div className="utterance__divider" />
              <div className="utterance__part utterance__part--translation">
                <span className="utterance__label">
                  JA 訳文
                </span>
                <p className={entry.translationFinal ? "" : "is-partial"}>
                  {entry.translation || "…"}
                </p>
              </div>
            </article>
          ))
        )}
      </div>
    </section>
  );
}

interface ExportPanelProps {
  result: RecordingStopResult;
  onExport(options: ConversationExportOptions): Promise<void>;
  onDiscard(): Promise<void>;
  exporting: boolean;
  discarding: boolean;
  insightsAvailable: boolean;
  transcriptAvailable: boolean;
  savedOutput: string | null;
  error: string | null;
  recordingFailure?: string | null;
  authenticationStatus?: AuthenticationStatus | null;
  cancellingAuthentication?: boolean;
  onCancelAuthentication?(): void;
  onSignInAuthentication?(): void;
  signingInAuthentication?: boolean;
}

export function ExportPanel({
  result,
  onExport,
  onDiscard,
  exporting,
  discarding,
  insightsAvailable,
  transcriptAvailable,
  savedOutput,
  error,
  recordingFailure = null,
  authenticationStatus = null,
  cancellingAuthentication = false,
  onCancelAuthentication,
  onSignInAuthentication,
  signingInAuthentication = false,
}: ExportPanelProps): React.JSX.Element {
  const [summary, setSummary] = useState(false);
  const [nextActions, setNextActions] = useState(false);
  const documentsAvailable = insightsAvailable && transcriptAvailable;
  const busy = exporting || discarding || signingInAuthentication;

  useEffect(() => {
    if (!documentsAvailable) {
      setSummary(false);
      setNextActions(false);
    }
  }, [documentsAvailable]);

  const options: ConversationExportOptions = { summary, nextActions };
  const bundleRequested = summary || nextActions;

  return (
    <div className="export-backdrop">
      <section
        className="export-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="export-title"
        aria-busy={busy}
      >
        <div className="export-panel__intro">
          <p className="eyebrow">{recordingFailure ? "録音中断" : "SESSION COMPLETE"}</p>
          <h2 id="export-title">音声ファイルを保存しますか？</h2>
          <p>
            {recordingFailure
              ? "中断までに記録できた範囲を MP3 として保存できます。"
              : "相手と自分を収めた MP3 を保存します。必要な Markdown を追加で選択できます。"}
          </p>
        </div>
        <div className="export-controls">
          {onCancelAuthentication ? (
            <AuthenticationNotice
              status={authenticationStatus}
              cancelling={cancellingAuthentication}
              onCancel={onCancelAuthentication}
              {...(onSignInAuthentication ? { onSignIn: onSignInAuthentication } : {})}
              signInDisabled={busy}
            />
          ) : null}
          <fieldset className="export-options">
            <legend>Markdown オプション</legend>
            <label className="export-option">
              <input
                type="checkbox"
                checked={summary}
                disabled={busy || !documentsAvailable}
                onChange={(event) => setSummary(event.target.checked)}
              />
              <span>
                <strong>日本語で会話を要約</strong>
                <small>概要、主な論点、決定事項、未解決事項</small>
              </span>
            </label>
            <label className="export-option">
              <input
                type="checkbox"
                checked={nextActions}
                disabled={busy || !documentsAvailable}
                onChange={(event) => setNextActions(event.target.checked)}
              />
              <span>
                <strong>日本語で Next Actions を作成</strong>
                <small>明示された行動、担当者、期限を整理</small>
              </span>
            </label>
          </fieldset>
          {!insightsAvailable ? (
            <p className="export-hint">
              Markdown を生成するには setup を再実行し、gpt-5.6-luna を追加してください。
            </p>
          ) : !transcriptAvailable ? (
            <p className="export-hint">
              Markdown を生成できる会話ログがありません。MP3 は保存できます。
            </p>
          ) : (
            <p className="export-hint">
              選択時だけ会話ログを Luna へ送信します。音声は追加送信しません。
            </p>
          )}
          {recordingFailure || error ? (
            <div className="global-message global-message--error" role="alert">
              {[recordingFailure, error].filter(Boolean).join(" / ")}
            </div>
          ) : null}
          <div className="export-actions">
            <button
              className="export-button"
              type="button"
              disabled={busy || result.byteLength === 0}
              onClick={() => void onExport(options)}
            >
              <span>{exporting ? "生成・保存中…" : "音声ファイルを保存"}</span>
              <small>
                {bundleRequested
                  ? "一意フォルダーに MP3 と Markdown を保存"
                  : "一意な名前でステレオ MP3 を保存"}
              </small>
            </button>
            <button
              className="button button--discard"
              type="button"
              disabled={busy}
              onClick={() => void onDiscard()}
            >
              {discarding
                ? "CLOSING..."
                : savedOutput
                  ? "DONE"
                  : "DISCARD & CLOSE"}
            </button>
          </div>
          {savedOutput ? (
            <p className="export-success" role="status">
              保存しました: <span>{savedOutput}</span>
            </p>
          ) : (
            <p className="export-hint">
              保存せず閉じる場合、一時録音は端末から削除されます。
            </p>
          )}
        </div>
      </section>
    </div>
  );
}

export function App(): React.JSX.Element {
  const [applicationInfo, setApplicationInfo] =
    useState<ApplicationInfo | null>(null);
  const [applicationInfoError, setApplicationInfoError] = useState<
    string | null
  >(null);
  const [configuration, setConfiguration] =
    useState<AppConfiguration | null>(null);
  const [configurationError, setConfigurationError] = useState<string | null>(
    null,
  );
  const [phase, setPhase] = useState<AppPhase>("idle");
  const [authenticationStatus, setAuthenticationStatus] =
    useState<AuthenticationStatus | null>(null);
  const [cancellingAuthentication, setCancellingAuthentication] = useState(false);
  const [signingInAuthentication, setSigningInAuthentication] = useState(false);
  const [authenticationPaused, setAuthenticationPaused] = useState(false);
  const [consent, setConsent] = useState(false);
  const [microphones, setMicrophones] = useState<MediaDeviceInfo[]>([]);
  const [microphoneDeviceId, setMicrophoneDeviceId] = useState("");
  const [connections, setConnections] = useState(INITIAL_CONNECTIONS);
  const [levels, setLevels] = useState<Record<AudioSource, number>>({
    speaker: 0,
    microphone: 0,
  });
  const [sourceErrors, setSourceErrors] = useState<
    Record<AudioSource, string | null>
  >({ speaker: null, microphone: null });
  const [globalError, setGlobalError] = useState<string | null>(null);
  const [recordingFailure, setRecordingFailure] = useState<string | null>(null);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [recordingResult, setRecordingResult] =
    useState<RecordingStopResult | null>(null);
  const [exportingRecording, setExportingRecording] = useState(false);
  const [discardingRecording, setDiscardingRecording] = useState(false);
  const [savedOutput, setSavedOutput] = useState<string | null>(null);
  const [transcripts, dispatchTranscript] = useReducer(
    transcriptReducer,
    EMPTY_TRANSCRIPTS,
  );

  const capturedRef = useRef<CapturedAudio | null>(null);
  const pipelineRef = useRef<AudioPipeline | null>(null);
  const recordedTracksRef = useRef<RecordedAudioTracks | null>(null);
  const recorderRef = useRef<RecordingController | null>(null);
  const sessionsRef = useRef<
    Partial<Record<AudioSource, TranslationSession>>
  >({});
  const startedAtRef = useRef<number | null>(null);
  const accumulatedElapsedMsRef = useRef(0);
  const startingRef = useRef(false);
  const stoppingRef = useRef(false);
  const recordingFailureRef = useRef<string | null>(null);

  const refreshMicrophones = useCallback(async (): Promise<void> => {
    try {
      const devices = await listMicrophones();
      setMicrophones(devices);
      setMicrophoneDeviceId((current) => {
        if (
          current &&
          devices.some((device) => device.deviceId === current)
        ) {
          return current;
        }
        return devices[0]?.deviceId ?? "";
      });
    } catch (error) {
      setGlobalError(`マイク一覧を取得できません: ${errorMessage(error)}`);
    }
  }, []);

  useEffect(() => {
    void window.desktop.application
      .getInfo()
      .then((info) => {
        setApplicationInfo(info);
        setApplicationInfoError(null);
      })
      .catch((error: unknown) => {
        setApplicationInfoError(errorMessage(error));
      });
    void window.desktop.configuration
      .get()
      .then(setConfiguration)
      .catch((error: unknown) => setConfigurationError(errorMessage(error)));
    void refreshMicrophones();
    return window.desktop.events.subscribe((event) => {
      if (event.type === "configuration-changed") {
        setConfiguration(event.configuration);
        setConfigurationError(null);
      } else if (event.type === "configuration-error") {
        setConfigurationError(event.message);
      } else if (event.type === "authentication-changed") {
        setAuthenticationStatus(event.status);
        if (event.status.state === "error") {
          setGlobalError(event.status.message);
        }
      }
    });
  }, [refreshMicrophones]);

  useEffect(() => {
    if (phase !== "running" || startedAtRef.current === null) {
      return;
    }
    const timer = window.setInterval(() => {
      const startedAt = startedAtRef.current;
      if (startedAt === null) {
        return;
      }
      setElapsedSeconds(
        Math.floor(
          (accumulatedElapsedMsRef.current + Date.now() - startedAt) / 1_000,
        ),
      );
    }, 500);
    return () => window.clearInterval(timer);
  }, [phase]);

  const chooseConfiguration = async (): Promise<void> => {
    try {
      const selected = await window.desktop.configuration.choose();
      if (selected) {
        setConfiguration(selected);
        setConfigurationError(null);
      }
    } catch (error) {
      setConfigurationError(errorMessage(error));
    }
  };

  const stopResources = useCallback(async (): Promise<RecordingStopResult | null> => {
    const failures: string[] = [];
    if (pipelineRef.current) {
      try {
        await pipelineRef.current.stop();
      } catch (error) {
        failures.push(errorMessage(error));
      }
      pipelineRef.current = null;
    }
    capturedRef.current?.stop();
    capturedRef.current = null;

    let result: RecordingStopResult | null = null;
    if (recorderRef.current) {
      try {
        result = await recorderRef.current.stop();
      } catch (error) {
        failures.push(errorMessage(error));
      }
      recorderRef.current = null;
    }
    const sessionResults = await Promise.allSettled(
      Object.values(sessionsRef.current).map((session) => session.close()),
    );
    for (const result of sessionResults) {
      if (result.status === "rejected") {
        failures.push(errorMessage(result.reason));
      }
    }
    sessionsRef.current = {};
    recordedTracksRef.current?.stop();
    recordedTracksRef.current = null;
    setLevels({ speaker: 0, microphone: 0 });
    if (failures.length > 0) {
      setGlobalError(failures.join(" / "));
    }
    return result;
  }, []);

  const start = async (): Promise<void> => {
    if (
      !configuration ||
      !consent ||
      startingRef.current ||
      !["idle", "error"].includes(phase)
    ) {
      return;
    }

    startingRef.current = true;
    setPhase("starting");
    recordingFailureRef.current = null;
    setRecordingFailure(null);
    setGlobalError(null);
    setSourceErrors({ speaker: null, microphone: null });
    setConnections(INITIAL_CONNECTIONS);
    setRecordingResult(null);
    setSavedOutput(null);
    setAuthenticationPaused(false);
    accumulatedElapsedMsRef.current = 0;
    startedAtRef.current = null;
    setElapsedSeconds(0);
    dispatchTranscript({ type: "clear" });

    try {
      await window.desktop.authentication.prepare();
      const [speakerSecret, microphoneSecret] = await Promise.all([
        window.desktop.translation.createSecret({ source: "speaker", targetLanguage: "ja" }),
        window.desktop.translation.createSecret({ source: "microphone", targetLanguage: "ja" }),
      ]);
      const captured = await captureAudio(microphoneDeviceId);
      capturedRef.current = captured;
      await refreshMicrophones();

      const recordedTracks = new RecordedAudioTracks();
      recordedTracksRef.current = recordedTracks;
      const reportRecordingFailure = (message: string): void => {
        if (recordingFailureRef.current) {
          return;
        }
        recordingFailureRef.current = `録音を中断しました。新しい字幕は表示されません。${message}`;
        setRecordingFailure(recordingFailureRef.current);
        recordedTracks.stop();
      };
      const recorder = new RecordingController(
        reportRecordingFailure,
        (batch) => recordedTracks.send(batch),
      );
      await recorder.start();
      recorderRef.current = recorder;

      const createSession = (source: AudioSource): TranslationSession =>
        new TranslationSession(
          source,
          recordedTracks.tracks[source],
          {
            onState(state) {
              setConnections((current) => ({ ...current, [source]: state }));
              if (state === "connected") {
                setSourceErrors((current) => ({ ...current, [source]: null }));
              }
            },
            onTranscript(event) {
              if (!recordingFailureRef.current && recordedTracks.hasSentAudio(source)) {
                dispatchTranscript(event);
              }
            },
            onFinalize() {
              dispatchTranscript({ type: "finalize-source", source });
            },
            onError(message) {
              setSourceErrors((current) => ({
                ...current,
                [source]: errorMessage(message),
              }));
            },
          },
        );
      const speakerSession = createSession("speaker");
      const microphoneSession = createSession("microphone");
      sessionsRef.current = {
        speaker: speakerSession,
        microphone: microphoneSession,
      };
      await Promise.all([
        speakerSession.start(speakerSecret),
        microphoneSession.start(microphoneSecret),
      ]);
      const pipeline = new AudioPipeline();
      pipelineRef.current = pipeline;
      await pipeline.start(captured, {
        onPcm(batch) {
          if (!recordingFailureRef.current) {
            recorder.encode(batch);
          }
        },
        onLevel(source, level) {
          setLevels((current) => ({ ...current, [source]: level }));
        },
        onError: reportRecordingFailure,
      });

      startedAtRef.current = Date.now();
      setElapsedSeconds(0);
      setPhase("running");
    } catch (error) {
      setGlobalError(errorMessage(error));
      const result = await stopResources();
      setRecordingResult(result);
      setPhase(result ? "finished" : "error");
    } finally {
      startingRef.current = false;
    }
  };

  const pause = async (): Promise<void> => {
    if (phase !== "running" || !pipelineRef.current) {
      return;
    }

    setPhase("pausing");
    setGlobalError(null);
    Object.values(sessionsRef.current).forEach((session) => session.pause());
    try {
      await pipelineRef.current.pause();
      if (startedAtRef.current !== null) {
        accumulatedElapsedMsRef.current += Date.now() - startedAtRef.current;
        startedAtRef.current = null;
      }
      setElapsedSeconds(
        Math.floor(accumulatedElapsedMsRef.current / 1_000),
      );
      setLevels({ speaker: 0, microphone: 0 });
      setPhase("paused");
    } catch (error) {
      setGlobalError(`一時停止できませんでした: ${errorMessage(error)}`);
      const result = await stopResources();
      setRecordingResult(result);
      setPhase(result ? "finished" : "error");
    }
  };

  const resume = async (): Promise<void> => {
    if (phase !== "paused" || !pipelineRef.current) {
      return;
    }

    setPhase("resuming");
    setGlobalError(null);
    try {
      await window.desktop.authentication.prepare();
      await Promise.all(
        Object.values(sessionsRef.current).map((session) => session.prepareResume()),
      );
    } catch (error) {
      setGlobalError(`再開できませんでした: ${errorMessage(error)}`);
      setPhase("paused");
      return;
    }
    try {
      await pipelineRef.current.resume();
      Object.values(sessionsRef.current).forEach((session) => session.resume());
      startedAtRef.current = Date.now();
      setAuthenticationPaused(false);
      setPhase("running");
    } catch (error) {
      setGlobalError(`再開できませんでした: ${errorMessage(error)}`);
      const result = await stopResources();
      setRecordingResult(result);
      setPhase(result ? "finished" : "error");
    }
  };

  useEffect(() => {
    if (authenticationStatus?.state === "signing-in" && phase === "running") {
      setAuthenticationPaused(true);
      void pause();
    }
  }, [authenticationStatus?.state, phase]);

  const cancelAuthentication = async (): Promise<void> => {
    setCancellingAuthentication(true);
    try {
      await window.desktop.authentication.cancel();
    } catch (error) {
      setGlobalError(errorMessage(error));
    } finally {
      setCancellingAuthentication(false);
    }
  };

  const signIn = async (): Promise<void> => {
    if (
      !configuration ||
      signingInAuthentication ||
      !["idle", "error", "paused", "finished"].includes(phase)
    ) {
      return;
    }
    setSigningInAuthentication(true);
    setGlobalError(null);
    try {
      await window.desktop.authentication.signIn();
    } catch (error) {
      setGlobalError(errorMessage(error));
    } finally {
      setSigningInAuthentication(false);
    }
  };

  const stop = useCallback(async (): Promise<void> => {
    if (stoppingRef.current || (phase !== "running" && phase !== "paused")) {
      return;
    }
    stoppingRef.current = true;
    if (phase === "running" && startedAtRef.current !== null) {
      accumulatedElapsedMsRef.current += Date.now() - startedAtRef.current;
      startedAtRef.current = null;
      setElapsedSeconds(
        Math.floor(accumulatedElapsedMsRef.current / 1_000),
      );
    }
    setPhase("stopping");
    const result = await stopResources();
    try {
      await window.desktop.authentication.cancel();
    } catch (error) {
      const message = `認証を中止できませんでした: ${errorMessage(error)}`;
      setGlobalError((previous) => previous ? `${previous} / ${message}` : message);
    }
    setRecordingResult(result);
    setPhase(result ? "finished" : "error");
    stoppingRef.current = false;
  }, [phase, stopResources]);

  useEffect(() => {
    if (recordingFailure && (phase === "running" || phase === "paused")) {
      void stop();
    }
  }, [recordingFailure, phase, stop]);

  const exportRecording = async (
    options: ConversationExportOptions,
  ): Promise<void> => {
    if (!recordingResult) {
      return;
    }

    const includeTranscript = options.summary || options.nextActions;
    const transcript: ConversationTranscriptEntry[] = includeTranscript
      ? [
          ...transcripts.speaker.map((entry) => ({
            source: "speaker" as const,
            startedAt: entry.startedAt,
            ...(entry.elapsedMs !== undefined
              ? { elapsedMs: entry.elapsedMs }
              : {}),
            original: entry.original,
            translation: entry.translation,
          })),
          ...transcripts.microphone.map((entry) => ({
            source: "microphone" as const,
            startedAt: entry.startedAt,
            ...(entry.elapsedMs !== undefined
              ? { elapsedMs: entry.elapsedMs }
              : {}),
            original: entry.original,
            translation: entry.translation,
          })),
        ]
      : [];

    setExportingRecording(true);
    setSavedOutput(null);
    setGlobalError(null);
    try {
      if (includeTranscript) {
        await window.desktop.authentication.prepare();
      }
      const result = await window.desktop.recording.export({
        sessionId: recordingResult.sessionId,
        options,
        transcript,
      });
      if (!result.canceled && result.outputPath) {
        setSavedOutput(result.outputPath);
      }
    } catch (error) {
      setGlobalError(errorMessage(error));
    } finally {
      setExportingRecording(false);
    }
  };

  const discardRecording = async (): Promise<void> => {
    if (!recordingResult) {
      return;
    }
    setDiscardingRecording(true);
    setGlobalError(null);
    try {
      await window.desktop.recording.discard(recordingResult.sessionId);
      setRecordingResult(null);
      setRecordingFailure(null);
      setSavedOutput(null);
      accumulatedElapsedMsRef.current = 0;
      startedAtRef.current = null;
      setElapsedSeconds(0);
      setPhase("idle");
    } catch (error) {
      setGlobalError(errorMessage(error));
    } finally {
      setDiscardingRecording(false);
    }
  };

  const sessionIsActive = [
    "starting",
    "running",
    "pausing",
    "paused",
    "resuming",
    "stopping",
  ].includes(phase);
  const authenticationBusy =
    signingInAuthentication ||
    authenticationStatus?.state === "checking" ||
    authenticationStatus?.state === "signing-in";
  const canStart =
    Boolean(configuration) &&
    !authenticationBusy &&
    consent &&
    recordingResult === null &&
    (phase === "idle" || phase === "error");
  const showConsentNotice = shouldShowConsentNotice(phase);
  const sessionStatus =
    phase === "running"
      ? "録音中"
      : phase === "paused"
        ? "一時停止中"
        : phase === "starting" || phase === "resuming"
          ? "接続中"
          : phase === "pausing" || phase === "stopping"
            ? "処理中"
            : "待機中";
  const modelSummary = useMemo(() => {
    if (!configuration) {
      return null;
    }
    const { context } = configuration;
    return `${context.translation.model_name} · ${context.location}`;
  }, [configuration]);
  const transcriptAvailable = useMemo(
    () =>
      [...transcripts.speaker, ...transcripts.microphone].some(
        (entry) =>
          entry.original.trim() !== "" || entry.translation.trim() !== "",
      ),
    [transcripts],
  );

  return (
    <main>
      <header className="app-header">
        <div className="brand">
          <div className="brand__mark" aria-hidden="true">
            <img src="/app-icon.png" alt="" />
          </div>
          <div>
            <h1>Realtime Translator</h1>
            <p>英語と日本語を、話者ごとにリアルタイム表示</p>
          </div>
        </div>
        <div className="session-summary">
          <span
            className={`recording-dot ${
              phase === "running"
                ? "is-live"
                : phase === "paused"
                  ? "is-paused"
                  : ""
            }`}
          />
          <span>{sessionStatus}</span>
          <strong>{formatElapsed(elapsedSeconds)}</strong>
        </div>
      </header>

      <WindowControls />

      <section className="control-strip" aria-label="セッション設定">
        <div className="configuration-summary">
          <span className={configuration ? "config-icon is-ready" : "config-icon"} />
          <div>
            <strong>
              {configuration ? modelSummary : "Foundry 設定が必要です"}
            </strong>
            <small>
              {configuration
                ? `${configuration.context.ai_services_account_name} / ${configuration.context.translation.deployment_name}`
                : ".realtime-translation/context.json を選択してください"}
            </small>
          </div>
          <button
            className="button button--quiet"
            type="button"
            disabled={
              sessionIsActive ||
              authenticationBusy ||
              exportingRecording ||
              discardingRecording
            }
            onClick={() => void chooseConfiguration()}
          >
            SELECT CONFIG
          </button>
        </div>

        <label className="microphone-select">
          <span>マイク</span>
          <select
            value={microphoneDeviceId}
            disabled={sessionIsActive}
            onChange={(event) => setMicrophoneDeviceId(event.target.value)}
          >
            {microphones.length === 0 ? (
              <option value="">既定のマイク</option>
            ) : (
              microphones.map((device, index) => (
                <option key={device.deviceId} value={device.deviceId}>
                  {device.label || `マイク ${index + 1}`}
                </option>
              ))
            )}
          </select>
        </label>

        <SessionControls
          phase={phase}
          canStart={canStart}
          busy={authenticationBusy}
          onStart={() => void start()}
          onPause={() => void pause()}
          onResume={() => void resume()}
          onStop={() => void stop()}
        />
      </section>

      {!recordingResult ? (
        <AuthenticationNotice
          status={authenticationStatus}
          cancelling={cancellingAuthentication}
          onCancel={() => void cancelAuthentication()}
          onSignIn={() => void signIn()}
          signInDisabled={
            !configuration ||
            authenticationBusy ||
            (sessionIsActive && phase !== "paused")
          }
        />
      ) : null}
      {authenticationPaused && phase === "paused" && !authenticationBusy ? (
        <p className="authentication-notice" role="status">
          録音と字幕を保持して一時停止しています。RESUME で認証を確認して再開できます。
        </p>
      ) : null}

      {configurationError ? (
        <div className="global-message global-message--error">
          {configurationError}
        </div>
      ) : null}
      {globalError && globalError !== authenticationStatus?.message ? (
        <div className="global-message global-message--error" role={recordingResult ? undefined : "alert"}>{globalError}</div>
      ) : null}
      {recordingFailure && !recordingResult ? (
        <div className="global-message global-message--error" role="alert">{recordingFailure}</div>
      ) : null}

      {showConsentNotice ? (
        <section className="notice-bar">
          <div>
            <strong>録音と Azure 送信について</strong>
            <p>
              既定スピーカーの全システム音声とマイクを取得し、文字起こし・翻訳のため
              Azure へ送信します。参加者から録音同意を得て、headset を利用してください。
            </p>
          </div>
          <label className="consent">
            <input
              type="checkbox"
              checked={consent}
              onChange={(event) => setConsent(event.target.checked)}
            />
            <span>同意を確認しました</span>
          </label>
        </section>
      ) : null}

      <section className="transcript-grid">
        <TranscriptPane
          source="speaker"
          entries={transcripts.speaker}
          connection={connections.speaker}
          level={levels.speaker}
          error={sourceErrors.speaker}
        />
        <TranscriptPane
          source="microphone"
          entries={transcripts.microphone}
          connection={connections.microphone}
          level={levels.microphone}
          error={sourceErrors.microphone}
        />
      </section>

      {recordingResult ? (
        <ExportPanel
          result={recordingResult}
          onExport={exportRecording}
          onDiscard={discardRecording}
          exporting={exportingRecording}
          discarding={discardingRecording}
          insightsAvailable={Boolean(configuration?.context.insights)}
          transcriptAvailable={transcriptAvailable}
          savedOutput={savedOutput}
          error={globalError}
          recordingFailure={recordingFailure}
          authenticationStatus={authenticationStatus}
          cancellingAuthentication={cancellingAuthentication}
          onCancelAuthentication={() => void cancelAuthentication()}
          onSignInAuthentication={() => void signIn()}
          signingInAuthentication={signingInAuthentication}
        />
      ) : null}

      <footer>
        <div className="footer-notes">
          <span>AI 翻訳音声は再生しません。混合 MP3 は端末内で生成されます。</span>
          <span>
            {configuration
              ? `Realtime モデル提供終了予定: ${configuration.context.model_retirement_date}`
              : "Azure API key は使用しません"}
          </span>
        </div>
        <dl
          className="application-info"
          aria-label="アプリ情報"
          title={
            applicationInfoError
              ? `アプリ情報を取得できません: ${applicationInfoError}`
              : undefined
          }
        >
          <div>
            <dt>現在のバージョン</dt>
            <dd>
              {applicationInfo
                ? `v${applicationInfo.version}`
                : applicationInfoError
                  ? "取得できません"
                  : "確認中..."}
            </dd>
          </div>
          <div>
            <dt>最終更新日時</dt>
            <dd>
              {applicationInfo ? (
                <time dateTime={applicationInfo.lastUpdatedAt}>
                  {formatDateTime(applicationInfo.lastUpdatedAt)}
                </time>
              ) : applicationInfoError ? (
                "取得できません"
              ) : (
                "確認中..."
              )}
            </dd>
          </div>
        </dl>
      </footer>
    </main>
  );
}
