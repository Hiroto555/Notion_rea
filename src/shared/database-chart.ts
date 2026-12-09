import { z } from "zod";

const columnId = z.string().min(1).max(500).nullable();

export const databaseChartSchema = z
  .object({
    type: z.enum(["bar", "pie"]),
    categoryPropertyId: columnId,
    aggregation: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("count") }).strict(),
      z.object({ kind: z.literal("sum"), propertyId: columnId }).strict(),
    ]),
  })
  .strict();

export type DatabaseChartSettings = z.infer<typeof databaseChartSchema>;

export const DEFAULT_CHART: DatabaseChartSettings = {
  type: "bar",
  categoryPropertyId: null,
  aggregation: { kind: "count" },
};
