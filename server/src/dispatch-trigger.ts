export interface DispatchTrigger {
  run(): Promise<void>;
}

const METADATA_TOKEN_URL =
  'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';
// The worker keeps polling for 45 s after it starts (see drainSignatureMail),
// so mail queued while a later trigger is skipped is still picked up.
export const MIN_TRIGGER_INTERVAL_MS = 30_000;

// Starts the mail worker Job as soon as the API queues mail. Runs as the
// Cloud Run service identity, which may only start this Job, not send mail.
export class CloudRunJobTrigger implements DispatchTrigger {
  private token: { value: string; expiresAt: number } | undefined;
  private lastRun = -Infinity;

  constructor(
    private readonly job: string,
    private readonly fetcher: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {}

  async run() {
    const started = this.now();
    if (started - this.lastRun < MIN_TRIGGER_INTERVAL_MS) return;
    this.lastRun = started;
    try {
      const response = await this.fetcher(
        `https://run.googleapis.com/v2/${this.job}:run`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${await this.accessToken()}`,
            'content-type': 'application/json',
          },
          body: '{}',
          signal: AbortSignal.timeout(5000),
        },
      );
      await response.body?.cancel();
      if (!response.ok)
        throw new Error(`Job run request failed with HTTP ${response.status}`);
    } catch (error) {
      this.lastRun = -Infinity;
      throw error;
    }
  }

  private async accessToken() {
    if (this.token && this.token.expiresAt - 60_000 > this.now())
      return this.token.value;
    const response = await this.fetcher(METADATA_TOKEN_URL, {
      headers: { 'Metadata-Flavor': 'Google' },
      signal: AbortSignal.timeout(2000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Metadata token request failed with HTTP ${response.status}`);
    }
    const body = (await response.json()) as {
      access_token: string;
      expires_in: number;
    };
    this.token = {
      value: body.access_token,
      expiresAt: this.now() + body.expires_in * 1000,
    };
    return this.token.value;
  }
}
