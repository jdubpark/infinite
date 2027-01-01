import { z } from "zod";

export const MAX_SEARCH_ATTEMPTS = 32;

export const teamSearchSchema = z.object({
  mode: z.enum(["off", "measure", "live"]).optional(),
  start: z.enum(["after-fail", "together"]).optional(),
  share: z.number().min(0).max(0.25).optional(),
  attempts: z.number().int().min(2).max(MAX_SEARCH_ATTEMPTS).optional(),
  gateMinutes: z.number().int().min(1).max(60).optional(),
  waitMinutes: z.number().int().min(5).max(120).optional(),
}).strict();
export type TeamSearch = z.infer<typeof teamSearchSchema>;
export type SearchPolicy = Required<TeamSearch>;
