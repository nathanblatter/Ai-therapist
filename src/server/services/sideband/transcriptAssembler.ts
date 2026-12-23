// Turning GPT-Live's transcript fragments into whole turns.

/** A transcript fragment as delivered by session.*_transcript.delta. */
export interface TranscriptDelta {
  delta: string;
  start_ms: number;
  end_ms: number;
}

/**
 * Assembles GPT-Live transcript fragments into whole conversational turns.
 *
 * GPT-Live gives us fragments with millisecond intervals on the session
 * timeline and nothing else — no item id, no turn boundary, no completion
 * event. Downstream, though, the crisis pipeline scores one user *turn* at a
 * time, and the messages table stores one row per turn. So a turn boundary has
 * to be inferred, and the inference has to be conservative in one specific
 * direction: flushing LATE is a latency cost, but flushing a partial utterance
 * EARLY means the crisis assessor scores half a sentence. "I've been thinking
 * about" scores very differently from "I've been thinking about killing myself".
 *
 * The rule: close a turn when a gap of `gapMs` passes with no new fragment for
 * that speaker. The docs warn that a missing event does not imply silence and
 * that late fragments can arrive out of order, so:
 *   - fragments are appended in `start_ms` order, not arrival order;
 *   - a fragment that arrives after a flush starts a NEW turn rather than being
 *     dropped or retroactively merged, keeping every word in the record;
 *   - the two speakers are tracked independently, because in a full-duplex
 *     conversation their turns legitimately overlap.
 */
export class TranscriptAssembler {
  private fragments: TranscriptDelta[] = [];
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly gapMs: number,
    private readonly onTurn: (text: string, startMs: number, endMs: number) => void,
  ) {}

  add(fragment: TranscriptDelta): void {
    this.fragments.push(fragment);
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), this.gapMs);
    this.timer.unref?.();
  }

  /** The turn so far, in timeline order, without closing it. */
  pendingText(): string {
    return [...this.fragments]
      .sort((a, b) => a.start_ms - b.start_ms)
      .map((f) => f.delta)
      .join('');
  }

  /**
   * Emit the buffered fragments as one turn. Called by the gap timer, and
   * directly at session close so a final utterance is never lost.
   */
  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.fragments.length === 0) return;

    // Order by the session timeline, not arrival: the docs allow late and
    // out-of-order delivery, and concatenating in arrival order would scramble
    // the sentence. Fragments are concatenated EXACTLY as received, with no
    // trimming or inserted spaces — the guide is explicit that the model's
    // fragments already carry their own leading/trailing whitespace.
    const ordered = [...this.fragments].sort((a, b) => a.start_ms - b.start_ms);
    this.fragments = [];

    const text = ordered.map((f) => f.delta).join('');
    if (!text.trim()) return;

    this.onTurn(text, ordered[0].start_ms, ordered[ordered.length - 1].end_ms);
  }

  dispose(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.fragments = [];
  }
}
