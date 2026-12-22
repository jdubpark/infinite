import type { FeedSpace, FeedSpaceEvent } from "@infinite/attention/feed";

type Turn = Extract<FeedSpaceEvent, { kind: "speech" }>;
type Voice = { identifier: string; language: string };
type VoiceStyle = { voice?: string; language?: string; pitch: number; rate: number };
type UtteranceOptions = VoiceStyle & {
  onStart(): void;
  onDone(): void;
  onStopped(): void;
  onError(): void;
};

type SpeechEngine = {
  getAvailableVoicesAsync(): Promise<Voice[]>;
  speak(text: string, options: UtteranceOptions): void;
  stop(): Promise<void>;
  maxSpeechInputLength: number;
};

export type SpeechState = { speaking: string | null; error: string | null; stopping: boolean };

const PITCHES = [0.84, 1, 1.16, 0.92, 1.08];
const RATES = [0.88, 1, 1.12];
let lastStop = Promise.resolve(true);

async function stopSpeech(engine: SpeechEngine): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await engine.stop();
      return true;
    } catch {}
  }
  return false;
}

export class SpaceSpeechPlayback {
  private roomId: string | null = null;
  private seenEvents = 0;
  private listening = false;
  private failed = false;
  private queue: Turn[] = [];
  private current: { issued: boolean } | null = null;
  private engine: SpeechEngine | null = null;
  private ready: Promise<SpeechEngine> | null = null;
  private voices: Voice[] = [];
  private roster = new Map<string, number>();
  private state: SpeechState = { speaking: null, error: null, stopping: false };
  private cancellation: Promise<boolean> | null = null;
  private stopFailed = false;

  constructor(
    private readonly load: () => Promise<SpeechEngine>,
    private readonly onChange: (state: SpeechState) => void,
  ) {}

  update(space: FeedSpace | null, listening: boolean) {
    if (this.roomId !== (space?.id ?? null)) {
      this.suspend();
      this.roomId = space?.id ?? null;
      this.seenEvents = 0;
      this.roster.clear();
    }
    if (!listening || !space || space.endReason !== null) {
      this.suspend();
      return;
    }
    const tuningIn = !this.listening;
    if (tuningIn) {
      this.listening = true;
      void this.initialize().catch(() => {
        if (!this.listening || this.current || this.failed) return;
        this.failed = true;
        this.report(null, "Speech is unavailable on this device.");
      });
    }
    for (const speaker of space.speakers.slice(this.roster.size)) {
      this.roster.set(speaker.id, speaker.voiceIndex);
    }
    const turns = space.events.slice(this.seenEvents)
      .filter((event): event is Turn => event.kind === "speech");
    this.seenEvents = Math.max(this.seenEvents, space.events.length);
    if (!this.failed) {
      if (tuningIn) {
        const latest = turns.at(-1);
        if (latest) this.queue.push(latest);
      } else {
        this.queue.push(...turns);
      }
    }
    void this.playNext();
  }

  suspend() {
    const current = this.current;
    this.current = null;
    this.queue = [];
    this.listening = false;
    this.failed = false;
    if (current?.issued && this.engine) void this.cancel(this.engine);
    else this.report(null);
  }

  private async cancel(engine: SpeechEngine) {
    const pending = lastStop = this.cancellation = stopSpeech(engine);
    this.report(null);
    const stopped = await pending;
    if (this.cancellation === pending) {
      this.cancellation = null;
      this.stopFailed = !stopped;
      this.report(null, this.state.error);
    }
    return stopped;
  }

  private report(speaking: string | null, error: string | null = null) {
    const stopping = this.cancellation !== null;
    if (this.stopFailed && !stopping) error = "Your phone couldn't stop the voice. Audio may still be playing.";
    if (this.state.speaking === speaking && this.state.error === error && this.state.stopping === stopping) return;
    this.state = { speaking, error, stopping };
    this.onChange(this.state);
  }

  private async initialize() {
    if (!this.ready) {
      this.ready = this.load().then(async (engine) => {
        this.engine = engine;
        const voices = await engine.getAvailableVoicesAsync().catch(() => []);
        this.voices = voices.filter(voice => /^en(?:[-_]|$)/i.test(voice.language))
          .sort((a, b) => a.identifier.localeCompare(b.identifier));
        return engine;
      });
    }
    return this.ready;
  }

  private voiceFor(agentId: string): VoiceStyle {
    const index = this.roster.get(agentId);
    if (index === undefined || index < 0) throw new Error("Missing speaker");
    const voice = this.voices[index % Math.max(1, this.voices.length)];
    return {
      voice: voice?.identifier,
      language: voice?.language ?? "en",
      pitch: PITCHES[index % PITCHES.length]!,
      rate: RATES[index % RATES.length]!,
    };
  }

  private async playNext() {
    if (!this.listening || this.failed || this.current || !this.queue.length) return;
    const turn = this.queue.shift()!;
    const current = { issued: false };
    this.current = current;
    const finish = (error: string | null = null) => {
      if (this.current !== current) return;
      this.current = null;
      if (error) {
        this.failed = true;
        this.queue = [];
      }
      this.report(null, error);
      void this.playNext();
    };
    try {
      const engine = await this.initialize();
      let stopped = await lastStop;
      if (this.current !== current) return;
      if (!stopped) stopped = await this.cancel(engine);
      if (this.current !== current) return;
      if (!stopped) {
        finish("Speech could not stop. Try reopening the space.");
        return;
      }
      current.issued = true;
      engine.speak(turn.body.slice(0, engine.maxSpeechInputLength), {
        ...this.voiceFor(turn.agentId),
        onStart: () => {
          if (this.current === current) this.report(turn.agentId);
        },
        onDone: () => finish(),
        onStopped: () => finish("Speech was interrupted."),
        onError: () => finish("Speech could not play on this device."),
      });
    } catch {
      if (this.current === current && current.issued && this.engine) void this.cancel(this.engine);
      finish("Speech is unavailable on this device.");
    }
  }
}
