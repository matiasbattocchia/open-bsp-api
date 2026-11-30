/**
 * One metric in Instagram's insights answer: its total in `values[0].value`
 * or `total_value.value`, and, asked with a breakdown, the total split in
 * `total_value.breakdowns[].results[]`.
 */
export type Insight = {
  name: string;
  values?: { value?: unknown }[];
  total_value?: {
    value?: unknown;
    breakdowns?: {
      dimension_keys?: string[];
      results?: { dimension_values?: string[]; value?: unknown }[];
    }[];
  };
};

export type Value = {
  metric: string;
  breakdown: string | null;
  unit: "count" | "milliseconds";
  value: number;
};

// Reels' watch times are in milliseconds; the rest counts.
const UNITS: Record<string, "milliseconds"> = {
  ig_reels_avg_watch_time: "milliseconds",
  ig_reels_video_view_total_time: "milliseconds",
};

/**
 * The values in Instagram's answer, under its names. A part of a breakdown is
 * named by its dimensions' values (BIO_LINK_CLICKED, AR); a demographic's
 * timeframe, the window it was asked for, is no part of the name.
 */
export function valuesOf(insights: Insight[]): Value[] {
  return insights.flatMap(({ name: metric, values, total_value }): Value[] => {
    const unit = UNITS[metric] ?? "count";
    const total = values?.[0]?.value ?? total_value?.value;

    const parts = (total_value?.breakdowns ?? []).flatMap((
      { dimension_keys = [], results = [] },
    ) =>
      results.flatMap(({ dimension_values = [], value }): Value[] => {
        const by = dimension_values.filter((_, i) =>
          dimension_keys[i] !== "timeframe"
        );

        return typeof value === "number" && by.length
          ? [{ metric, breakdown: by.join(","), unit, value }]
          : [];
      })
    );

    return [
      ...(typeof total === "number"
        ? [{ metric, breakdown: null, unit, value: total }]
        : []),
      ...parts,
    ];
  });
}
