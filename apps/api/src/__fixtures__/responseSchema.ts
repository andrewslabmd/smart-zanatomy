import { z } from "zod";
import { sceneCommandSchema } from "../commands.js";

/** Test-side mirror of the public ChatResponse contract (kept backwards compatible). */
export const chatResponseSchemaForTests = z.object({
  reply: z.string(),
  commands: z.array(sceneCommandSchema),
  matchedRawNames: z.array(z.string()),
  unmatchedNames: z.array(z.string()),
  modelError: z.string().optional(),
});
