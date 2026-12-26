/* tslint:disable */
/* eslint-disable */

/**
 * the commit goes to the existing members, the welcome to the added devices.
 */
export class AddedDevices {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    get commit(): Uint8Array;
    set commit(value: Uint8Array | number[]);
    get welcome(): Uint8Array;
    set welcome(value: Uint8Array | number[]);
}

/**
 * the result of opening an envelope. `kind` is `message`, `commit`, `joined` or `removed`.
 */
export class OpenedEnvelope {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    get bytes(): Uint8Array;
    set bytes(value: Uint8Array | number[]);
    content_type: string;
    epoch: number;
    kind: string;
    /**
     * `identity|device` of the sender of a message.
     */
    sender: string;
    suite: string;
    get thread(): Uint8Array;
    set thread(value: Uint8Array | number[]);
}

export class SealDevice {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * `tickets` is each ticket as a 4 byte big endian length and its bytes, one after another;
     * `allowed` is `identity|device` lines; the tickets' lifetimes are checked against `now`.
     */
    add_devices(thread: Uint8Array | number[], tickets: Uint8Array | number[], allowed: string, now: number): AddedDevices;
    create_thread(suite: string, thread: Uint8Array | number[], now: number): void;
    /**
     * `identity|device`.
     */
    device(): string;
    export_state(): Uint8Array;
    import_state(state: Uint8Array | number[]): void;
    constructor(seed: Uint8Array | number[], identity: string);
    open(envelope: Uint8Array | number[], allowed: string, now: number): OpenedEnvelope;
    remove_device(thread: Uint8Array | number[], device: string): Uint8Array;
    rotate(thread: Uint8Array | number[], now: number): Uint8Array;
    seal(thread: Uint8Array | number[], content_type: string, bytes: Uint8Array | number[]): Uint8Array;
    /**
     * the suite of a thread this device holds, or nothing.
     */
    thread_suite(thread: Uint8Array | number[]): string | undefined;
    /**
     * a ticket whose lifetime starts at `now` (milliseconds).
     */
    ticket(suite: string, now: number): Uint8Array;
}

/**
 * the sans-io manager behind the json boundary of contracts 7: `new SealManager(json)` with
 * `{ state?, me: { seed, identity }, options?, rng_seed? }`, then `call(method, input_json)`
 * returns json (`Effects`, or the view of `snapshot` / `pending_devices`).
 */
export class SealManager {
    free(): void;
    [Symbol.dispose](): void;
    call(method: string, input: string): string;
    constructor(input: string);
}

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_addeddevices_free: (a: number, b: number) => void;
    readonly __wbg_get_addeddevices_commit: (a: number, b: number) => void;
    readonly __wbg_get_addeddevices_welcome: (a: number, b: number) => void;
    readonly __wbg_get_openedenvelope_bytes: (a: number, b: number) => void;
    readonly __wbg_get_openedenvelope_content_type: (a: number, b: number) => void;
    readonly __wbg_get_openedenvelope_epoch: (a: number) => number;
    readonly __wbg_get_openedenvelope_kind: (a: number, b: number) => void;
    readonly __wbg_get_openedenvelope_sender: (a: number, b: number) => void;
    readonly __wbg_get_openedenvelope_suite: (a: number, b: number) => void;
    readonly __wbg_get_openedenvelope_thread: (a: number, b: number) => void;
    readonly __wbg_openedenvelope_free: (a: number, b: number) => void;
    readonly __wbg_sealdevice_free: (a: number, b: number) => void;
    readonly __wbg_sealmanager_free: (a: number, b: number) => void;
    readonly __wbg_set_addeddevices_commit: (a: number, b: number, c: number) => void;
    readonly __wbg_set_addeddevices_welcome: (a: number, b: number, c: number) => void;
    readonly __wbg_set_openedenvelope_bytes: (a: number, b: number, c: number) => void;
    readonly __wbg_set_openedenvelope_content_type: (a: number, b: number, c: number) => void;
    readonly __wbg_set_openedenvelope_epoch: (a: number, b: number) => void;
    readonly __wbg_set_openedenvelope_kind: (a: number, b: number, c: number) => void;
    readonly __wbg_set_openedenvelope_sender: (a: number, b: number, c: number) => void;
    readonly __wbg_set_openedenvelope_suite: (a: number, b: number, c: number) => void;
    readonly __wbg_set_openedenvelope_thread: (a: number, b: number, c: number) => void;
    readonly sealdevice_add_devices: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => void;
    readonly sealdevice_create_thread: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => void;
    readonly sealdevice_device: (a: number, b: number) => void;
    readonly sealdevice_export_state: (a: number, b: number) => void;
    readonly sealdevice_import_state: (a: number, b: number, c: number, d: number) => void;
    readonly sealdevice_new: (a: number, b: number, c: number, d: number, e: number) => void;
    readonly sealdevice_open: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => void;
    readonly sealdevice_remove_device: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
    readonly sealdevice_rotate: (a: number, b: number, c: number, d: number, e: number) => void;
    readonly sealdevice_seal: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => void;
    readonly sealdevice_thread_suite: (a: number, b: number, c: number, d: number) => void;
    readonly sealdevice_ticket: (a: number, b: number, c: number, d: number, e: number) => void;
    readonly sealmanager_call: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
    readonly sealmanager_new: (a: number, b: number, c: number) => void;
    readonly __wbindgen_export: (a: number) => void;
    readonly __wbindgen_export2: () => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_add_to_stack_pointer: (a: number) => number;
    readonly __wbindgen_export3: (a: number, b: number, c: number) => void;
    readonly __wbindgen_export4: (a: number, b: number) => number;
    readonly __wbindgen_export5: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_export6: (a: number) => void;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
