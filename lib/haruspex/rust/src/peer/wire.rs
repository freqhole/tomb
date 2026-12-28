//! peer-owned schemas for TypeScript generation: the bridge response bodies.

use zod_gen::ZodGenerator;

pub fn register_types(generator: &mut ZodGenerator) {
    super::bridge::wire::register_types(generator);
}
