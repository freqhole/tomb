//! record-owned schemas for TypeScript generation.

use zod_gen::ZodGenerator;

use super::{Envelope, Ext, Extra, PresentationV1};

pub fn register_types(generator: &mut ZodGenerator) {
    generator.add_schema::<Envelope>("Envelope");
    generator.add_schema::<Ext>("Ext");
    generator.add_schema::<Extra>("Extra");
    generator.add_schema::<PresentationV1>("PresentationV1");
}
