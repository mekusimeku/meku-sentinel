// LOCAL-ONLY stand-in for `cloudflare:workers` (see register.mjs).
export class DurableObject {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }
}
