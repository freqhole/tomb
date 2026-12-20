import type { RecordBodySpec } from "../../record/types.js";
import { SocialPolicyBodySchema } from "../codegen/schema.js";
import type { PolicyResult, SocialPolicy } from "./types.js";
import { isRecord } from "./json.js";
import { convertPolicyBodyWire } from "./wire.js";

export type SocialPolicyBody = Omit<
  SocialPolicy,
  "id" | "rev" | "updated_at" | "deleted_at" | "v" | "ext" | "extra"
>;

const reserved = ["id", "rev", "updated_at", "deleted_at", "v", "ext", "extra"];

export function createSocialPolicyBodySpec(
  defaults: () => SocialPolicy,
  validatePolicy: (value: unknown) => PolicyResult<void>,
): RecordBodySpec<SocialPolicyBody> {
  const required = Object.keys(defaults()).filter((key) => !reserved.includes(key));
  return {
    kind: "social.policy",
    version: 1,
    validate(body) {
      if (!isRecord(body) || reserved.some((key) => Object.hasOwn(body, key)) ||
          required.some((key) =>
            !Object.hasOwn(body, key) || (body as Record<string, unknown>)[key] === undefined
          )) {
        throw new Error("policy body contains reserved fields or is not an object");
      }
      const wire = convertPolicyBodyWire(body, "encode");
      if (!SocialPolicyBodySchema.safeParse(wire).success) throw new Error("invalid policy body");

      const result = validatePolicy({ ...defaults(), ...body });
      if (!result.ok) throw new Error(`invalid policy body: ${result.error.code}`);
    },
    index: () => [],
  };
}

export function createSocialPolicyBodyCodec(
  spec: RecordBodySpec<SocialPolicyBody>,
  normalize: (value: unknown) => unknown,
) {
  function fromWire(value: unknown): SocialPolicyBody {
    if (!SocialPolicyBodySchema.safeParse(value).success) throw new Error("invalid policy body");
    const converted = convertPolicyBodyWire(value, "decode");
    if (!isRecord(converted) || reserved.some((key) => Object.hasOwn(converted, key))) {
      throw new Error("policy body contains reserved fields or is not an object");
    }
    const normalized = normalize(converted);
    if (!isRecord(normalized)) throw new Error("invalid policy body");
    const body = { ...normalized };
    for (const key of reserved) delete body[key];
    spec.validate(body as unknown as SocialPolicyBody);
    return body as unknown as SocialPolicyBody;
  }

  function toWire(body: SocialPolicyBody): Record<string, unknown> {
    spec.validate(body);
    const result = convertPolicyBodyWire(body, "encode");
    if (!isRecord(result)) throw new Error("invalid policy body");
    return result;
  }

  return { fromWire, toWire };
}
