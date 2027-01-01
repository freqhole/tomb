import type { z } from "zod";
import { EnvelopeSchema, ExtSchema, ExtraSchema } from "./codegen/schema.js";

export type Envelope = z.output<typeof EnvelopeSchema>;
export type Ext = z.output<typeof ExtSchema>;
export type Extra = z.output<typeof ExtraSchema>;

export interface RecordBodySpec<B extends object> {
  readonly kind: string;
  readonly version: number;
  validate(body: B): void;
  index(body: B): readonly (readonly [string, string])[];
}

export type Enveloped<B extends object> = Envelope & {
  ext: Ext;
  extra: Extra;
  unknownFields?: Extra;
} & B;
