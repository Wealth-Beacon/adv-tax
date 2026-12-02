import { z } from "zod";
import { jsonOutput, type Output, type ToolDef } from "./tool-types.ts";

/**
 * A tool that is the extension's own, whose body returns the Output itself (text and error flag). Arguments are
 * checked with zod; a bad argument is named, never echoed.
 */
export function ownOutput<S extends z.ZodRawShape>(
  name: string,
  description: string,
  shape: S,
  fn: (args: z.infer<z.ZodObject<S>>) => Promise<Output>,
): ToolDef {
  const schema = z.object(shape).strict();
  const { $schema: _ignored, ...inputSchema } = z.toJSONSchema(schema, { io: "input" }) as Record<string, unknown>;
  return {
    name,
    description,
    inputSchema,
    run: async (args) => {
      const parsed = schema.safeParse(args);
      if (!parsed.success) {
        const bad = [...new Set(parsed.error.issues.map((i) => i.path.join(".") || "arguments"))].sort().join(", ");
        return { text: `Invalid arguments: ${bad}.`, isError: true };
      }
      return fn(parsed.data);
    },
  };
}

/** A tool that is the extension's own (sign-in and housekeeping): its body returns a value that is shown as JSON. */
export function own<S extends z.ZodRawShape>(
  name: string,
  description: string,
  shape: S,
  fn: (args: z.infer<z.ZodObject<S>>) => Promise<unknown>,
): ToolDef {
  return ownOutput(name, description, shape, async (args) => jsonOutput(await fn(args)));
}
