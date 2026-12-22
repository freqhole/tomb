// run sheet:
// cd lib/haruspex/ts && npx vite --host localhost --port 4177 --strictPort
// open http://localhost:4177/tools/capture-assertion/index.html
// choose platform or cross-platform, create and get, copy JSON to the identity
// fixture path, and note the PRF result.

import { arrayBufferToBase64, base64ToUint8Array } from "../../src/webauthn/codec";

interface StoredCredential {
  credential_id: string;
  public_key_spki: string;
  creation_attachment?: string;
  creation_uv?: string;
}

interface CaptureOutput {
  rp_id: string;
  origin: string;
  credential_id: string;
  public_key_spki: string;
  authenticator_data: string;
  client_data_json: string;
  signature: string;
  challenge: string;
  prf_first: null;
}

type PrfOutputs = {
  prf?: {
    enabled?: boolean;
    results?: { first?: unknown };
  };
};

const storageKey = "haruspex-capture-credential";
const prfSalt = new TextEncoder().encode("haruspex-capture-prf-salt-v1");
const attachmentInput = document.getElementById("attachment") as HTMLSelectElement;
const uvInput = document.getElementById("uv") as HTMLSelectElement;
const challengeModeInput = document.getElementById("challenge-mode") as HTMLSelectElement;
const createButton = document.getElementById("create") as HTMLButtonElement;
const getButton = document.getElementById("get") as HTMLButtonElement;
const copyButton = document.getElementById("copy") as HTMLButtonElement;
const status = document.getElementById("status") as HTMLPreElement;
const choices = document.getElementById("choices") as HTMLPreElement;
const output = document.getElementById("output") as HTMLTextAreaElement;
let storedCredential: StoredCredential | null = null;

function showChoices(stored: StoredCredential, assertionUv?: string): void {
  const attachment = stored.creation_attachment === ""
    ? "browser decides"
    : stored.creation_attachment ?? "unknown (older credential)";
  choices.textContent = [
    `create authenticator choice: ${attachment}`,
    `create user verification: ${stored.creation_uv ?? "unknown (older credential)"}`,
    ...(assertionUv ? [`get user verification: ${assertionUv}`] : []),
    "authenticator choice applies only to create",
  ].join("\n");
}

function randomBytes(length: number): Uint8Array<ArrayBuffer> {
  return crypto.getRandomValues(new Uint8Array(length));
}

function errorText(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : `error: ${String(error)}`;
}

async function createCredential(
  attachment: string,
  uv: UserVerificationRequirement,
): Promise<{ stored: StoredCredential; notes: string }> {
  const authenticatorSelection: AuthenticatorSelectionCriteria = {
    residentKey: "preferred",
    userVerification: uv,
  };
  if (attachment) {
    authenticatorSelection.authenticatorAttachment = attachment as AuthenticatorAttachment;
  }
  const credential = await navigator.credentials.create({
    publicKey: {
      rp: { id: location.hostname, name: "haruspex capture" },
      user: { id: randomBytes(16), name: "capture", displayName: "capture" },
      challenge: randomBytes(32),
      pubKeyCredParams: [
        { type: "public-key", alg: -7 },
        { type: "public-key", alg: -257 },
        { type: "public-key", alg: -8 },
      ],
      authenticatorSelection,
      attestation: "none",
      timeout: 120000,
      extensions: { prf: {} },
    },
  }) as PublicKeyCredential | null;
  if (!credential) throw new Error("credential creation returned null");
  const response = credential.response as AuthenticatorAttestationResponse;
  const publicKey = response.getPublicKey();
  if (!publicKey) throw new Error("public key is null");
  const extensions = credential.getClientExtensionResults() as PrfOutputs;
  return {
    stored: {
      credential_id: arrayBufferToBase64(credential.rawId),
      public_key_spki: arrayBufferToBase64(publicKey),
      creation_attachment: attachment,
      creation_uv: uv,
    },
    notes: `created credential\nattachment: ${credential.authenticatorAttachment ?? "unknown"}\ntransports: ${response.getTransports().join(", ") || "none reported"}\nPRF enabled: ${String(extensions.prf?.enabled ?? false)}`,
  };
}

async function assertCredential(
  stored: StoredCredential,
  uv: UserVerificationRequirement,
  challengeMode: string,
): Promise<{ captured: CaptureOutput; notes: string }> {
  let challenge: Uint8Array<ArrayBuffer>;
  if (challengeMode === "random") {
    challenge = randomBytes(32);
  } else if (challengeMode === "authorization") {
    challenge = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("{}")));
  } else {
    throw new Error("unknown challenge mode");
  }
  const challengeText = arrayBufferToBase64(challenge.buffer);
  const credential = await navigator.credentials.get({
    publicKey: {
      rpId: location.hostname,
      challenge,
      allowCredentials: [{ type: "public-key", id: base64ToUint8Array(stored.credential_id) }],
      userVerification: uv,
      timeout: 120000,
      extensions: { prf: { eval: { first: prfSalt } } },
    },
  }) as PublicKeyCredential | null;
  if (!credential) throw new Error("credential assertion returned null");
  const response = credential.response as AuthenticatorAssertionResponse;
  const extensions = credential.getClientExtensionResults() as PrfOutputs;
  const prfFirst = extensions.prf?.results?.first;
  const prfPresent = prfFirst instanceof ArrayBuffer || ArrayBuffer.isView(prfFirst);
  const clientData = JSON.parse(new TextDecoder().decode(response.clientDataJSON)) as {
    challenge?: string;
    origin?: string;
    type?: string;
  };
  const captured: CaptureOutput = {
    rp_id: location.hostname,
    origin: location.origin,
    credential_id: arrayBufferToBase64(credential.rawId),
    public_key_spki: stored.public_key_spki,
    authenticator_data: arrayBufferToBase64(response.authenticatorData),
    client_data_json: arrayBufferToBase64(response.clientDataJSON),
    signature: arrayBufferToBase64(response.signature),
    challenge: challengeText,
    prf_first: null,
  };
  const flags = new Uint8Array(response.authenticatorData)[32];
  return {
    captured,
    notes: `assertion captured\nchallenge mode: ${challengeMode}${challengeMode === "authorization" ? " (SHA-256 of UTF-8 {}, not an identity operation)" : ""}\nPRF result present: ${prfPresent} (value not included in JSON)\nUV flag: ${flags !== undefined && (flags & 0x04) !== 0}\nclientDataJSON challenge matches: ${clientData.challenge === challengeText}\nclientDataJSON origin matches: ${clientData.origin === location.origin}\nclientDataJSON type is webauthn.get: ${clientData.type === "webauthn.get"}`,
  };
}

try {
  const saved = localStorage.getItem(storageKey);
  if (saved) {
    const parsed: unknown = JSON.parse(saved);
    if (
      typeof parsed !== "object" || parsed === null ||
      !("credential_id" in parsed) || typeof parsed.credential_id !== "string" ||
      !("public_key_spki" in parsed) || typeof parsed.public_key_spki !== "string"
    ) {
      throw new Error("stored credential is invalid");
    }
    storedCredential = {
      credential_id: parsed.credential_id,
      public_key_spki: parsed.public_key_spki,
      ...("creation_attachment" in parsed && typeof parsed.creation_attachment === "string"
        ? { creation_attachment: parsed.creation_attachment }
        : {}),
      ...("creation_uv" in parsed && typeof parsed.creation_uv === "string"
        ? { creation_uv: parsed.creation_uv }
        : {}),
    };
    getButton.disabled = false;
    status.textContent = "restored credential";
    showChoices(storedCredential);
  } else {
    status.textContent = "create a credential to begin";
  }
} catch (error) {
  status.textContent = errorText(error);
}

createButton.addEventListener("click", async () => {
  try {
    const attachment = attachmentInput.value;
    const uv = uvInput.value as UserVerificationRequirement;
    const result = await createCredential(
      attachment,
      uv,
    );
    localStorage.setItem(storageKey, JSON.stringify(result.stored));
    storedCredential = result.stored;
    getButton.disabled = false;
    output.value = "";
    status.textContent = result.notes;
    showChoices(result.stored);
  } catch (error) {
    status.textContent = errorText(error);
  }
});

getButton.addEventListener("click", async () => {
  try {
    if (!storedCredential) throw new Error("create a credential first");
    const uv = uvInput.value as UserVerificationRequirement;
    output.value = "";
    showChoices(storedCredential, uv);
    const result = await assertCredential(storedCredential, uv, challengeModeInput.value);
    output.value = JSON.stringify(result.captured, null, 2);
    status.textContent = result.notes;
  } catch (error) {
    status.textContent = errorText(error);
  }
});

copyButton.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(output.value);
    status.textContent = "JSON copied";
  } catch (error) {
    output.select();
    status.textContent = `copy failed; text selected: ${errorText(error)}`;
  }
});
