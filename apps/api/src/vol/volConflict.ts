// A volume API refusal with its HTTP status and public code. Its own module
// (re-exported by commits.ts) so code that only raises it, such as the
// shared-volume file client, does not load the database client.
export class VolConflict extends Error {
  constructor(public status: number, public code: string, message: string, public extra: Record<string, unknown> = {}) {
    super(message);
    this.name = 'VolConflict';
  }
}
