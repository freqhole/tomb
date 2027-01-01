//! peer-owned schemas for TypeScript generation: the bridge response bodies.

use zod_gen::ZodGenerator;

pub fn register_types(generator: &mut ZodGenerator) {
    generator.add_schema::<super::InviteInput>("InviteInput");
    generator.add_schema::<super::InviteResult>("InviteResult");
    super::bridge::wire::register_types(generator);
}
