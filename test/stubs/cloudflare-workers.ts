/** Test-only stand-in for the `cloudflare:workers` runtime module. */
export class WorkerEntrypoint<Env = unknown> {
  constructor(
    protected ctx: unknown,
    protected env: Env,
  ) {}
}
