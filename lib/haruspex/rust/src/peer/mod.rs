//! runtime ports for peer orchestration. they do not depend on a transport adapter or a host.
//! remove this module with its peer consumers; the protocol and stores do not need it.

mod ports;

pub use ports::{
    Cancel, Clock, DialError, DialErrorKind, IdSource, Stream, StreamHandler, Transport,
};
