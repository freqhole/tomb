macro_rules! define_policy_shapes {
    ($( $(#[$body_attr:meta])* $field:ident: $ty:ty, )*) => {
        /// persisted user policy record with deterministic defaults.
        #[derive(Debug, Clone, PartialEq)]
        #[non_exhaustive]
        pub struct SocialPolicy {
            pub envelope: Envelope,
            pub ext: Ext,
            pub extra: Extra,
            $(pub $field: $ty,)*
            unknown_fields: Extra,
        }

        /// body-only policy for the shared record envelope.
        #[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
        #[non_exhaustive]
        pub struct SocialPolicyBody {
            $($(#[$body_attr])* pub $field: $ty,)*
            #[serde(default, flatten)]
            unknown_fields: Extra,
        }

        impl zod_gen::ZodSchema for SocialPolicyBody {
            fn zod_schema() -> String {
                format!(
                    "{}.passthrough()",
                    zod_gen::zod_object(&[
                        $((stringify!($field), &format!("{}.optional()", <$ty as zod_gen::ZodSchema>::zod_schema())),)*
                    ])
                )
            }
        }
    };
}
