import type { StepUpChallengeRecord, StepUpKeyRecord, StepUpStore } from "../ports/step-up.js";

/** In-memory step-up store (development and tests only; lost on restart). */
export class MemoryStepUpStore implements StepUpStore {
  private readonly keys = new Map<string, StepUpKeyRecord>();
  private readonly challenges = new Map<string, StepUpChallengeRecord>();

  async putKey(key: StepUpKeyRecord): Promise<void> {
    this.keys.set(key.sessionId, { ...key });
  }

  async getKey(sessionId: string): Promise<StepUpKeyRecord | null> {
    const key = this.keys.get(sessionId);
    return key ? { ...key } : null;
  }

  async putChallenge(challenge: StepUpChallengeRecord): Promise<void> {
    this.challenges.set(challenge.id, { ...challenge });
  }

  async takeChallenge(id: string, sessionId: string): Promise<StepUpChallengeRecord | null> {
    const challenge = this.challenges.get(id);
    if (!challenge || challenge.sessionId !== sessionId) return null;
    this.challenges.delete(id);
    return { ...challenge };
  }

  async deleteExpiredChallenges(cutoff: number): Promise<number> {
    let n = 0;
    for (const [id, c] of this.challenges) {
      if (c.expiresAt < cutoff) {
        this.challenges.delete(id);
        n++;
      }
    }
    return n;
  }

  async deleteForSessions(sessionIds: readonly string[]): Promise<void> {
    const gone = new Set(sessionIds);
    for (const id of gone) this.keys.delete(id);
    for (const [id, c] of this.challenges) if (gone.has(c.sessionId)) this.challenges.delete(id);
  }

  /** Test helper. */
  keyCount(): number {
    return this.keys.size;
  }

  /** Test helper. */
  challengeCount(): number {
    return this.challenges.size;
  }
}
