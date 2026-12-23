import { z } from 'zod';

/**
 * Declarative light interaction components (ADR-0080, protocol v1.1).
 *
 * These blocks are emitted only through the existing main-only `present_media` tool and are
 * rendered as plain React text/controls. They never carry HTML, JavaScript, JSX, expressions,
 * external URLs, media or executable styling, and their answers are typed user input rather
 * than approvals/checkpoints or model action receipts.
 */
export const DECLARATIVE_UI_PROTOCOL_VERSION = '1.1' as const;
export const DECLARATIVE_COMPONENT_TYPES = ['comparison_table', 'slider', 'rating'] as const;

const DECLARATIVE_ID_RE = /^[a-z][a-z0-9_-]{0,47}$/;
const RECEIPT_ID_RE = /^drc_[0-9a-f-]{8,64}$/i;
function hasUnsafeControlChars(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (
      code <= 0x08 ||
      code === 0x0b ||
      code === 0x0c ||
      (code >= 0x0e && code <= 0x1f) ||
      code === 0x7f
    ) {
      return true;
    }
  }
  return false;
}

const DeclarativeIdSchema = z.string().regex(DECLARATIVE_ID_RE, 'Invalid declarative id');

function plainTextSchema(max: number, min = 0) {
  return z
    .string()
    .min(min)
    .max(max)
    .refine((value) => !hasUnsafeControlChars(value), 'Text contains unsupported control chars');
}

const DeclarativeTitleSchema = plainTextSchema(120, 1);
const DeclarativeDescriptionSchema = plainTextSchema(400, 1);
const DeclarativeLabelSchema = plainTextSchema(120, 1);

function isOnStep(value: number, min: number, step: number): boolean {
  const ratio = (value - min) / step;
  if (!Number.isFinite(ratio)) return false;
  return Math.abs(ratio - Math.round(ratio)) <= 1e-9 * Math.max(1, Math.abs(ratio));
}

export const ComparisonTableColumnSchema = z
  .object({
    id: DeclarativeIdSchema,
    label: plainTextSchema(80, 1),
    hint: plainTextSchema(160, 1).optional(),
  })
  .strict();
export type ComparisonTableColumn = z.infer<typeof ComparisonTableColumnSchema>;

export const ComparisonTableRowSchema = z
  .object({
    id: DeclarativeIdSchema,
    label: DeclarativeLabelSchema,
    cells: z.array(plainTextSchema(400, 0)).min(1).max(5),
  })
  .strict();
export type ComparisonTableRow = z.infer<typeof ComparisonTableRowSchema>;

const ComparisonTableComponentObjectSchema = z
  .object({
    type: z.literal('comparison_table'),
    schema_version: z.literal(DECLARATIVE_UI_PROTOCOL_VERSION),
    id: DeclarativeIdSchema,
    title: DeclarativeTitleSchema,
    description: DeclarativeDescriptionSchema.optional(),
    columns: z.array(ComparisonTableColumnSchema).min(2).max(5),
    rows: z.array(ComparisonTableRowSchema).min(1).max(20),
    selection_mode: z.enum(['single', 'multi']).default('single'),
    max_selections: z.number().int().min(1).max(5).optional(),
  })
  .strict();

type ComparisonTableComponentValue = z.infer<typeof ComparisonTableComponentObjectSchema>;

function refineComparisonTable(value: ComparisonTableComponentValue, ctx: z.RefinementCtx): void {
  const columnIds = new Set<string>();
  for (const column of value.columns) {
    if (columnIds.has(column.id)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['columns'],
        message: `Duplicate comparison column id "${column.id}"`,
      });
    }
    columnIds.add(column.id);
  }
  const rowIds = new Set<string>();
  for (const [rowIndex, row] of value.rows.entries()) {
    if (rowIds.has(row.id)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['rows', rowIndex, 'id'],
        message: `Duplicate comparison row id "${row.id}"`,
      });
    }
    rowIds.add(row.id);
    if (row.cells.length !== value.columns.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['rows', rowIndex, 'cells'],
        message: `Comparison row "${row.id}" must have exactly ${value.columns.length} cells`,
      });
    }
  }
  if (value.selection_mode === 'single' && value.max_selections !== undefined) {
    if (value.max_selections !== 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['max_selections'],
        message: 'Single-selection comparison tables allow exactly one selection',
      });
    }
  }
  if (
    value.selection_mode === 'multi' &&
    value.max_selections !== undefined &&
    value.max_selections > value.columns.length
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['max_selections'],
      message: 'max_selections cannot exceed the number of columns',
    });
  }
}

export const ComparisonTableComponentSchema =
  ComparisonTableComponentObjectSchema.superRefine(refineComparisonTable);
export type ComparisonTableComponent = z.infer<typeof ComparisonTableComponentSchema>;

const SliderComponentObjectSchema = z
  .object({
    type: z.literal('slider'),
    schema_version: z.literal(DECLARATIVE_UI_PROTOCOL_VERSION),
    id: DeclarativeIdSchema,
    title: DeclarativeTitleSchema,
    description: DeclarativeDescriptionSchema.optional(),
    min: z.number().finite().min(-1_000_000).max(1_000_000),
    max: z.number().finite().min(-1_000_000).max(1_000_000),
    step: z.number().finite().positive().max(1_000_000),
    default_value: z.number().finite().min(-1_000_000).max(1_000_000).optional(),
    unit: plainTextSchema(16, 1).optional(),
  })
  .strict();

type SliderComponentValue = z.infer<typeof SliderComponentObjectSchema>;

function refineSlider(value: SliderComponentValue, ctx: z.RefinementCtx): void {
  if (value.max <= value.min) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['max'],
      message: 'Slider max must be greater than min',
    });
    return;
  }
  const range = value.max - value.min;
  if (range > 1_000_000) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['max'],
      message: 'Slider range cannot exceed 1,000,000',
    });
  }
  if (value.step > range) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['step'],
      message: 'Slider step cannot exceed its range',
    });
  }
  if (!isOnStep(value.max, value.min, value.step)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['max'],
      message: 'Slider max must align to min + n * step',
    });
  }
  if (Math.ceil(range / value.step) > 10_000) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['step'],
      message: 'Slider has too many discrete steps',
    });
  }
  if (value.default_value !== undefined) {
    if (value.default_value < value.min || value.default_value > value.max) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['default_value'],
        message: 'Slider default_value must be within min..max',
      });
    } else if (!isOnStep(value.default_value, value.min, value.step)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['default_value'],
        message: 'Slider default_value must align to min + n * step',
      });
    }
  }
}

export const SliderComponentSchema = SliderComponentObjectSchema.superRefine(refineSlider);
export type SliderComponent = z.infer<typeof SliderComponentSchema>;

const RatingComponentObjectSchema = z
  .object({
    type: z.literal('rating'),
    schema_version: z.literal(DECLARATIVE_UI_PROTOCOL_VERSION),
    id: DeclarativeIdSchema,
    title: DeclarativeTitleSchema,
    description: DeclarativeDescriptionSchema.optional(),
    max: z.number().int().min(2).max(10).default(5),
    default_value: z.number().int().min(1).max(10).optional(),
    min_label: plainTextSchema(60, 1).optional(),
    max_label: plainTextSchema(60, 1).optional(),
  })
  .strict();

type RatingComponentValue = z.infer<typeof RatingComponentObjectSchema>;

function refineRating(value: RatingComponentValue, ctx: z.RefinementCtx): void {
  if (value.default_value !== undefined && value.default_value > value.max) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['default_value'],
      message: 'Rating default_value cannot exceed max',
    });
  }
}

export const RatingComponentSchema = RatingComponentObjectSchema.superRefine(refineRating);
export type RatingComponent = z.infer<typeof RatingComponentSchema>;

export const DeclarativeUiComponentSchema = z
  .discriminatedUnion('type', [
    ComparisonTableComponentObjectSchema,
    SliderComponentObjectSchema,
    RatingComponentObjectSchema,
  ])
  .superRefine((value, ctx) => {
    if (value.type === 'comparison_table') refineComparisonTable(value, ctx);
    else if (value.type === 'slider') refineSlider(value, ctx);
    else refineRating(value, ctx);
  });
export type DeclarativeUiComponent = z.infer<typeof DeclarativeUiComponentSchema>;

const ComparisonTableAnswerPayloadObjectSchema = z
  .object({
    schema_version: z.literal(DECLARATIVE_UI_PROTOCOL_VERSION),
    type: z.literal('comparison_table'),
    selected_column_ids: z.array(DeclarativeIdSchema).min(1).max(5),
  })
  .strict();

type ComparisonTableAnswerPayloadValue = z.infer<typeof ComparisonTableAnswerPayloadObjectSchema>;

function refineUniqueSelection(
  value: ComparisonTableAnswerPayloadValue,
  ctx: z.RefinementCtx,
): void {
  if (new Set(value.selected_column_ids).size !== value.selected_column_ids.length) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['selected_column_ids'],
      message: 'selected_column_ids must be unique',
    });
  }
}

export const ComparisonTableAnswerPayloadSchema =
  ComparisonTableAnswerPayloadObjectSchema.superRefine(refineUniqueSelection);
export type ComparisonTableAnswerPayload = z.infer<typeof ComparisonTableAnswerPayloadSchema>;

const SliderAnswerPayloadObjectSchema = z
  .object({
    schema_version: z.literal(DECLARATIVE_UI_PROTOCOL_VERSION),
    type: z.literal('slider'),
    value: z.number().finite().min(-1_000_000).max(1_000_000),
  })
  .strict();

export const SliderAnswerPayloadSchema = SliderAnswerPayloadObjectSchema;
export type SliderAnswerPayload = z.infer<typeof SliderAnswerPayloadSchema>;

const RatingAnswerPayloadObjectSchema = z
  .object({
    schema_version: z.literal(DECLARATIVE_UI_PROTOCOL_VERSION),
    type: z.literal('rating'),
    value: z.number().int().min(1).max(10),
  })
  .strict();

export const RatingAnswerPayloadSchema = RatingAnswerPayloadObjectSchema;
export type RatingAnswerPayload = z.infer<typeof RatingAnswerPayloadSchema>;

export const DeclarativeAnswerPayloadSchema = z
  .discriminatedUnion('type', [
    ComparisonTableAnswerPayloadObjectSchema,
    SliderAnswerPayloadObjectSchema,
    RatingAnswerPayloadObjectSchema,
  ])
  .superRefine((value, ctx) => {
    if (value.type === 'comparison_table') refineUniqueSelection(value, ctx);
  });
export type DeclarativeAnswerPayload = z.infer<typeof DeclarativeAnswerPayloadSchema>;

const AnswerMetaShape = {
  schema_version: z.literal(DECLARATIVE_UI_PROTOCOL_VERSION),
  block_id: DeclarativeIdSchema,
  submitted_at: z.string().datetime({ offset: true }),
  submitted_by_device_id: z.string().min(1).max(128),
  receipt_id: z.string().regex(RECEIPT_ID_RE, 'Invalid declarative receipt id'),
};

const ComparisonTableAnswerRecordObjectSchema = z
  .object({
    ...AnswerMetaShape,
    type: z.literal('comparison_table'),
    selected_column_ids: z.array(DeclarativeIdSchema).min(1).max(5),
  })
  .strict();

type ComparisonTableAnswerRecordValue = z.infer<typeof ComparisonTableAnswerRecordObjectSchema>;

function refineComparisonTableRecord(
  value: ComparisonTableAnswerRecordValue,
  ctx: z.RefinementCtx,
): void {
  if (new Set(value.selected_column_ids).size !== value.selected_column_ids.length) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['selected_column_ids'],
      message: 'selected_column_ids must be unique',
    });
  }
}

export const ComparisonTableAnswerRecordSchema =
  ComparisonTableAnswerRecordObjectSchema.superRefine(refineComparisonTableRecord);
export type ComparisonTableAnswerRecord = z.infer<typeof ComparisonTableAnswerRecordSchema>;

const SliderAnswerRecordObjectSchema = z
  .object({
    ...AnswerMetaShape,
    type: z.literal('slider'),
    value: z.number().finite().min(-1_000_000).max(1_000_000),
  })
  .strict();
export const SliderAnswerRecordSchema = SliderAnswerRecordObjectSchema;
export type SliderAnswerRecord = z.infer<typeof SliderAnswerRecordSchema>;

const RatingAnswerRecordObjectSchema = z
  .object({
    ...AnswerMetaShape,
    type: z.literal('rating'),
    value: z.number().int().min(1).max(10),
  })
  .strict();
export const RatingAnswerRecordSchema = RatingAnswerRecordObjectSchema;
export type RatingAnswerRecord = z.infer<typeof RatingAnswerRecordSchema>;

export const DeclarativeAnswerRecordSchema = z
  .discriminatedUnion('type', [
    ComparisonTableAnswerRecordObjectSchema,
    SliderAnswerRecordObjectSchema,
    RatingAnswerRecordObjectSchema,
  ])
  .superRefine((value, ctx) => {
    if (value.type === 'comparison_table') refineComparisonTableRecord(value, ctx);
  });
export type DeclarativeAnswerRecord = z.infer<typeof DeclarativeAnswerRecordSchema>;

export type DeclarativeValidationResult =
  { readonly ok: true } | { readonly ok: false; readonly issues: readonly string[] };

/** Re-validates a typed answer against the stored component's concrete bounds. */
export function validateDeclarativeAnswer(
  component: DeclarativeUiComponent,
  payload: DeclarativeAnswerPayload,
): DeclarativeValidationResult {
  const issues: string[] = [];
  if (component.schema_version !== payload.schema_version) {
    issues.push('schema_version_mismatch');
  }
  if (component.type !== payload.type) {
    issues.push('component_type_mismatch');
    return { ok: false, issues };
  }
  switch (component.type) {
    case 'comparison_table': {
      if (payload.type !== 'comparison_table') break;
      const allowed = new Set(component.columns.map((column) => column.id));
      if (new Set(payload.selected_column_ids).size !== payload.selected_column_ids.length) {
        issues.push('duplicate_selected_column');
      }
      if (payload.selected_column_ids.some((id) => !allowed.has(id))) {
        issues.push('unknown_selected_column');
      }
      const maxSelections =
        component.selection_mode === 'single'
          ? 1
          : (component.max_selections ?? component.columns.length);
      if (component.selection_mode === 'single' && payload.selected_column_ids.length !== 1) {
        issues.push('single_selection_required');
      } else if (
        component.selection_mode === 'multi' &&
        (payload.selected_column_ids.length < 1 ||
          payload.selected_column_ids.length > maxSelections)
      ) {
        issues.push('selection_count_out_of_range');
      }
      break;
    }
    case 'slider': {
      if (payload.type !== 'slider') break;
      if (payload.value < component.min || payload.value > component.max) {
        issues.push('slider_value_out_of_range');
      } else if (!isOnStep(payload.value, component.min, component.step)) {
        issues.push('slider_value_off_step');
      }
      break;
    }
    case 'rating': {
      if (payload.type !== 'rating') break;
      if (!Number.isInteger(payload.value) || payload.value < 1 || payload.value > component.max) {
        issues.push('rating_value_out_of_range');
      }
      break;
    }
  }
  return issues.length === 0 ? { ok: true } : { ok: false, issues };
}
