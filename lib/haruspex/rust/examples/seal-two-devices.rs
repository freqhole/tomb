//! two devices of one person and a friend, chatting in one process: the shortest tour of the
//! module. run with `cargo run -p haruspex --features seal --example seal-two-devices`.

use haruspex::seal::suite;
use haruspex::seal::{Device, DeviceRef, Opened, RotationPolicy};

const THREAD: &[u8] = b"thread-example";

fn main() {
    // each device is its own ed25519 key (the iroh key); the credential names it
    let phone = Device::from_seed(&[1; 32], "alice").unwrap();
    let laptop = Device::from_seed(&[2; 32], "alice").unwrap();
    let friend = Device::from_seed(&[3; 32], "bob").unwrap();

    // the device log, in a real app, says who is allowed; here: all three
    let allowed: Vec<DeviceRef> = [&phone, &laptop, &friend]
        .iter()
        .map(|d| d.device_ref().clone())
        .collect();
    let suite = suite::current().id;
    println!("new threads are created on {suite}");

    // alice's phone starts the thread and adds the other two from the tickets they prepared
    phone.create_thread(suite, THREAD, 0).unwrap();
    let added = phone
        .add_devices(
            THREAD,
            &[
                laptop.ticket(suite, 0).unwrap(),
                friend.ticket(suite, 0).unwrap(),
            ],
            &allowed,
            0,
        )
        .unwrap();
    for joiner in [&laptop, &friend] {
        println!("{:?}", joiner.open(&added.welcome, &allowed, 0).unwrap());
    }

    // sealed chat, in an app-defined namespace; a relay would see only opaque bytes
    let envelope = phone
        .seal(THREAD, "haruspex:chat", b"hello, sealed")
        .unwrap();
    println!(
        "envelope on the wire: {} bytes, suite {}",
        envelope.to_bytes().len(),
        envelope.suite
    );
    if let Opened::Message {
        content_type,
        bytes,
        sender,
        ..
    } = friend.open(&envelope, &allowed, 0).unwrap()
    {
        println!(
            "{} sent {content_type}: {}",
            sender.identity,
            String::from_utf8_lossy(&bytes)
        );
    }

    // keys rotate on a schedule; a thread on an older suite is moved to the current one
    let policy = RotationPolicy::new(7 * 86_400_000, true);
    println!(
        "plan today: {:?}",
        phone.plan(THREAD, &policy, 1_000).unwrap()
    );
    println!(
        "plan in eight days: {:?}",
        phone.plan(THREAD, &policy, 8 * 86_400_000).unwrap()
    );
    let commit = phone.rotate(THREAD, 8 * 86_400_000).unwrap();
    println!(
        "after rotating: {:?}",
        friend.open(&commit, &allowed, 0).unwrap()
    );
    laptop.open(&commit, &allowed, 0).unwrap();

    // the laptop is lost: it is removed, and what comes after is unreadable to it
    let removal = phone.remove_device(THREAD, laptop.device_ref()).unwrap();
    friend.open(&removal, &allowed, 0).unwrap();
    println!(
        "laptop learns: {:?}",
        laptop.open(&removal, &allowed, 0).unwrap()
    );
    let later = phone
        .seal(THREAD, "haruspex:chat", b"you are not here")
        .unwrap();
    println!(
        "laptop reading later: {:?}",
        laptop.open(&later, &allowed, 0)
    );
}
