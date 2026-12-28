import * as z from 'zod/mini';

/** Rules for pages whose path matches `route` (`*` = one segment, `**` = any depth). */
export const RouteRuleSchema = z.strictObject({
  route: z.string().check(z.startsWith('/')),
  /** Text that may be recorded. Everything else is masked. */
  allow: z.optional(z.array(z.string())),
  /** Text that stays masked even inside an allowed element. */
  mask: z.optional(z.array(z.string())),
  /** Elements replaced by an empty box. Applied on every page, not only this route. */
  block: z.optional(z.array(z.string())),
});
export type RouteRule = z.infer<typeof RouteRuleSchema>;

export const RecorderConfigSchema = z.strictObject({
  rules: z._default(z.array(RouteRuleSchema), []),
  windowMs: z._default(z.number().check(z.gte(5_000), z.lte(120_000)), 30_000),
});
export type RecorderConfig = z.input<typeof RecorderConfigSchema>;
export type ResolvedConfig = z.output<typeof RecorderConfigSchema>;

export const ReportSchema = z.object({
  title: z.string().check(z.minLength(1), z.maxLength(300)),
  description: z.string().check(z.maxLength(10_000)),
  /** Matched route pattern, never the real path. */
  route: z.string().check(z.maxLength(500)),
  capturedAt: z.number(),
  /** Where playback should start; earlier events only rebuild the page. */
  replayFrom: z.number(),
  userAgent: z.string().check(z.maxLength(1_000)),
});
export type Report = z.infer<typeof ReportSchema>;

export { redactPatterns } from './redact';
